#if canImport(Security)
import Foundation
import Security
import StradKit
import os

/// The phone's client certificate for Zimmer, in the Keychain, with its key in the Secure
/// Enclave.
///
/// - **The key** is P-256, made by the Secure Enclave (`kSecAttrTokenIDSecureEnclave`), so
///   it cannot be exported and the private half never exists outside the chip. Its access
///   control is `WhenUnlockedThisDeviceOnly` + `privateKeyUsage`: usable only while the phone
///   is unlocked, never in a backup, never on another device.
/// - **The certificate** the CA signs is stored beside it with the same label and the same
///   accessibility. The Keychain pairs the two into a `SecIdentity` by public-key hash; that
///   identity is what `credential()` presents.
/// - **A PKCS#12 bundle** (the testing path) is imported as an identity under its own label,
///   so its key and the Secure Enclave's never mix, and installing one replaces the other.
///
/// Every item carries `ClientCertificateProfile.keychainLabel` (or its `.p12` form), which is
/// how `remove()` finds all of them.
public final class KeychainClientCertificateStore: ClientCertificateStore, @unchecked Sendable {
    private let label: String
    private let pkcs12Label: String
    private let tag: Data
    private let lock = NSLock()
    private static let log = Logger(subsystem: "com.tadasant.strad", category: "client-certificate")

    public init(label: String = ClientCertificateProfile.keychainLabel, keyTag: String = ClientCertificateProfile.keyTag) {
        self.label = label
        self.pkcs12Label = label + ".p12"
        self.tag = Data(keyTag.utf8)
    }

    // MARK: ClientCertificateStore

    public func state() -> ClientCertificateState {
        lock.withLock {
            for (itemLabel, source) in [(label, InstalledClientCertificate.Source.secureEnclave), (pkcs12Label, .pkcs12)] {
                if let der = certificateData(label: itemLabel), identity(for: der) != nil,
                   let certificate = try? X509Certificate(der: [UInt8](der)) {
                    return .installed(InstalledClientCertificate(certificate, source: source))
                }
            }
            return privateKey() == nil ? .none : .awaitingCertificate
        }
    }

    public func certificateRequest(commonName: String) throws -> String {
        try lock.withLock {
            let key = try privateKey() ?? makeKey()
            let request = try CertificateSigningRequest(commonName: commonName, publicKey: try publicPoint(of: key))
            return try request.pem { info in
                var error: Unmanaged<CFError>?
                guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data(info) as CFData, &error) else {
                    throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error))
                }
                return [UInt8](signature as Data)
            }
        }
    }

    public func installCertificate(_ data: Data) throws -> InstalledClientCertificate {
        let certificate: X509Certificate
        do { certificate = try X509Certificate.parse(data) } catch { throw ClientCertificateError.unreadable("\(error)") }
        return try lock.withLock {
            guard let key = privateKey() else { throw ClientCertificateError.noKey }
            try ClientCertificateEnrollment.check(certificate, publicKey: try publicPoint(of: key))
            guard let secCertificate = SecCertificateCreateWithData(nil, Data(certificate.der) as CFData) else {
                throw ClientCertificateError.unreadable("Security could not read it")
            }
            deleteCertificates(label: label)
            deleteIdentity(label: pkcs12Label)
            let status = SecItemAdd([
                kSecClass as String: kSecClassCertificate,
                kSecValueRef as String: secCertificate,
                kSecAttrLabel as String: label,
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            ] as CFDictionary, nil)
            guard status == errSecSuccess else { throw ClientCertificateError.keychain(status) }
            guard identity(for: Data(certificate.der)) != nil else {
                deleteCertificates(label: label)
                Self.log.error("certificate stored but the Keychain made no identity from it")
                throw ClientCertificateError.wrongKey
            }
            return InstalledClientCertificate(certificate, source: .secureEnclave)
        }
    }

    public func importPKCS12(_ data: Data, password: String) throws -> InstalledClientCertificate {
        var items: CFArray?
        let status = SecPKCS12Import(data as CFData, [kSecImportExportPassphrase as String: password] as CFDictionary, &items)
        switch status {
        case errSecSuccess: break
        case errSecAuthFailed: throw ClientCertificateError.pkcs12("wrong password")
        case errSecDecode: throw ClientCertificateError.pkcs12("not a PKCS#12 file")
        default: throw ClientCertificateError.pkcs12("status \(status)")
        }
        guard let first = (items as? [[String: Any]])?.first,
              let found = first[kSecImportItemIdentity as String]
        else { throw ClientCertificateError.pkcs12("it holds no identity") }
        let identity = found as! SecIdentity
        var secCertificate: SecCertificate?
        SecIdentityCopyCertificate(identity, &secCertificate)
        guard let secCertificate else { throw ClientCertificateError.pkcs12("its identity has no certificate") }
        let certificate: X509Certificate
        do {
            certificate = try X509Certificate(der: [UInt8](SecCertificateCopyData(secCertificate) as Data))
        } catch {
            throw ClientCertificateError.unreadable("\(error)")
        }
        guard Date() <= certificate.notAfter else { throw ClientCertificateError.expired(certificate.notAfter) }
        return try lock.withLock {
            removeAll()
            let added = SecItemAdd([
                kSecValueRef as String: identity,
                kSecAttrLabel as String: pkcs12Label,
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            ] as CFDictionary, nil)
            guard added == errSecSuccess else { throw ClientCertificateError.keychain(added) }
            return InstalledClientCertificate(certificate, source: .pkcs12)
        }
    }

    public func remove() {
        lock.withLock { removeAll() }
    }

    public func credential() -> URLCredential? {
        lock.withLock {
            for itemLabel in [label, pkcs12Label] {
                if let der = certificateData(label: itemLabel), let identity = identity(for: der) {
                    return URLCredential(identity: identity, certificates: nil, persistence: .forSession)
                }
            }
            return nil
        }
    }

    // MARK: The Secure Enclave key

    private func privateKey() -> SecKey? {
        var item: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
            kSecReturnRef as String: true,
        ] as CFDictionary, &item)
        guard status == errSecSuccess, let item else { return nil }
        return (item as! SecKey)
    }

    private func makeKey() throws -> SecKey {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, &error
        ) else { throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error)) }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag,
                kSecAttrLabel as String: label,
                kSecAttrAccessControl as String: access,
            ] as [String: Any],
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error))
        }
        return key
    }

    /// `04 || X || Y`, the form the CSR and the certificate both carry.
    private func publicPoint(of key: SecKey) throws -> [UInt8] {
        var error: Unmanaged<CFError>?
        guard let publicKey = SecKeyCopyPublicKey(key),
              let data = SecKeyCopyExternalRepresentation(publicKey, &error) as Data?
        else { throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error)) }
        return [UInt8](data)
    }

    // MARK: Certificates and identities

    private func certificateData(label: String) -> Data? {
        var item: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass as String: kSecClassCertificate,
            kSecAttrLabel as String: label,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ] as CFDictionary, &item)
        guard status == errSecSuccess else { return nil }
        return item as? Data
    }

    /// The identity whose certificate is exactly `der`. Matched on the certificate's bytes
    /// rather than on attributes, so an identity some other code put in this app's Keychain
    /// is never the one presented.
    private func identity(for der: Data) -> SecIdentity? {
        var items: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass as String: kSecClassIdentity,
            kSecReturnRef as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ] as CFDictionary, &items)
        guard status == errSecSuccess, let found = items as? [Any] else { return nil }
        for entry in found {
            let identity = entry as! SecIdentity
            var certificate: SecCertificate?
            SecIdentityCopyCertificate(identity, &certificate)
            if let certificate, SecCertificateCopyData(certificate) as Data == der { return identity }
        }
        return nil
    }

    private func deleteCertificates(label: String) {
        SecItemDelete([kSecClass as String: kSecClassCertificate, kSecAttrLabel as String: label] as CFDictionary)
    }

    private func deleteIdentity(label: String) {
        SecItemDelete([kSecClass as String: kSecClassIdentity, kSecAttrLabel as String: label] as CFDictionary)
        SecItemDelete([kSecClass as String: kSecClassCertificate, kSecAttrLabel as String: label] as CFDictionary)
        SecItemDelete([kSecClass as String: kSecClassKey, kSecAttrLabel as String: label] as CFDictionary)
    }

    private func removeAll() {
        deleteCertificates(label: label)
        SecItemDelete([kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: tag] as CFDictionary)
        deleteIdentity(label: pkcs12Label)
    }

    private static func describe(_ error: Unmanaged<CFError>?) -> String {
        error.map { ($0.takeRetainedValue() as Error).localizedDescription } ?? "no detail"
    }
}
#endif
