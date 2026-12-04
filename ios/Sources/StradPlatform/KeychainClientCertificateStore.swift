#if canImport(Security)
import Foundation
import Security
import StradKit
import os

/// The phone's client certificate for Zimmer, in the Keychain, with its key in the Secure
/// Enclave.
///
/// - **Keys** are P-256, made by the Secure Enclave (`kSecAttrTokenIDSecureEnclave`), so the
///   private half never exists outside the chip. Access control is `privateKeyUsage` alone,
///   at `AfterFirstUnlockThisDeviceOnly`: no Face ID or passcode prompt per request, never in
///   a backup, never on another device. Every request makes a NEW key (a renewal included),
///   tagged `keyTagPrefix.<id>`, so the installed certificate's key keeps serving until the
///   new certificate is installed.
/// - **The certificate** the CA signs is added beside its key, in the app's default access
///   group (the app signs no `keychain-access-groups` entitlement, so the key is in the same
///   one). The Keychain pairs the two into a `SecIdentity` by public-key hash; that identity
///   is found again by the certificate's exact bytes and is what `credential()` presents.
/// - **A PKCS#12 bundle** (the testing path) is imported as an identity under its own label.
///   Installing one replaces a Secure Enclave certificate, and the reverse.
/// - **The record** (`ClientCertificateRecord`: key ids, the pending name, the installed
///   certificate's DER) is one generic-password item beside them.
///
/// Every item carries `ClientCertificateProfile.keychainLabel` (or its `.p12` form), which is
/// how `remove()` finds all of them.
public final class KeychainClientCertificateStore: ClientCertificateStore, @unchecked Sendable {
    private let label: String
    private let pkcs12Label: String
    private let service: String
    private let account = "zimmer.client-certificate"
    private let lock = NSLock()
    /// The last identity found, by its certificate's bytes: `credential()` runs on every TLS
    /// handshake, and listing the Keychain's identities each time is wasted work.
    private var cachedIdentity: (der: Data, identity: SecIdentity)?
    private static let log = Logger(subsystem: "com.tadasant.strad", category: "client-certificate")

    public init(label: String = ClientCertificateProfile.keychainLabel, service: String = "com.tadasant.strad") {
        self.label = label
        self.pkcs12Label = label + ".p12"
        self.service = service
    }

    // MARK: ClientCertificateStore

    public func state() -> ClientCertificateState {
        lock.withLock {
            let record = loadRecord()
            var state = ClientCertificateState(pendingCommonName: record.pending?.commonName)
            if let installed = record.installed, identity(for: installed.certificate) != nil,
               let certificate = try? X509Certificate(der: [UInt8](installed.certificate)) {
                state.installed = InstalledClientCertificate(certificate, source: installed.source)
            }
            return state
        }
    }

    public func certificateRequest(commonName: String) throws -> String {
        guard ClientCertificateProfile.isValidCommonName(commonName) else {
            throw ClientCertificateError.badCommonName(commonName)
        }
        return try lock.withLock {
            var record = loadRecord()
            let key: SecKey
            if let pending = record.pending, pending.commonName == commonName, let existing = privateKey(pending.keyID) {
                key = existing
            } else {
                if let pending = record.pending { deleteKey(pending.keyID) }
                let keyID = UUID().uuidString.lowercased()
                key = try makeKey(keyID)
                record.pending = ClientCertificateRecord.Request(keyID: keyID, commonName: commonName)
                try saveRecord(record)
            }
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
            var record = loadRecord()
            guard let pending = record.pending, let key = privateKey(pending.keyID) else { throw ClientCertificateError.noRequest }
            try ClientCertificateEnrollment.check(certificate, publicKey: try publicPoint(of: key), commonName: pending.commonName)
            let der = Data(certificate.der)
            guard let secCertificate = SecCertificateCreateWithData(nil, der as CFData) else {
                throw ClientCertificateError.unreadable("Security could not read it")
            }
            let status = SecItemAdd([
                kSecClass as String: kSecClassCertificate,
                kSecValueRef as String: secCertificate,
                kSecAttrLabel as String: label,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ] as CFDictionary, nil)
            guard status == errSecSuccess || status == errSecDuplicateItem else { throw ClientCertificateError.keychain(status) }
            guard identity(for: der) != nil else {
                // Only a certificate this call added is taken back out: a duplicate is one
                // that was already there.
                if status == errSecSuccess { deleteCertificate(der) }
                Self.log.error("certificate stored but the Keychain paired no identity with it")
                throw ClientCertificateError.wrongKey
            }
            // The new identity serves from here; retire the one it replaces.
            if let previous = record.installed, previous.certificate != der {
                retire(previous)
            }
            record.installed = ClientCertificateRecord.Installed(keyID: pending.keyID, source: .secureEnclave, certificate: der)
            record.pending = nil
            try saveRecord(record)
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
        let der = SecCertificateCopyData(secCertificate) as Data
        let certificate: X509Certificate
        do { certificate = try X509Certificate(der: [UInt8](der)) } catch { throw ClientCertificateError.unreadable("\(error)") }
        let now = Date()
        guard now >= certificate.notBefore else { throw ClientCertificateError.notYetValid(certificate.notBefore) }
        guard now <= certificate.notAfter else { throw ClientCertificateError.expired(certificate.notAfter) }
        return try lock.withLock {
            // Add first and check it took, so a failed import leaves what was installed alone.
            let added = SecItemAdd([
                kSecValueRef as String: identity,
                kSecAttrLabel as String: pkcs12Label,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ] as CFDictionary, nil)
            guard added == errSecSuccess || added == errSecDuplicateItem else { throw ClientCertificateError.keychain(added) }
            guard self.identity(for: der) != nil else { throw ClientCertificateError.pkcs12("the Keychain kept no identity from it") }
            var record = loadRecord()
            if let previous = record.installed, previous.certificate != der { retire(previous) }
            if let pending = record.pending { deleteKey(pending.keyID) }
            record = ClientCertificateRecord(installed: .init(keyID: nil, source: .pkcs12, certificate: der))
            try saveRecord(record)
            return InstalledClientCertificate(certificate, source: .pkcs12)
        }
    }

    public func remove() {
        lock.withLock { removeAll() }
    }

    public func credential() -> URLCredential? {
        lock.withLock {
            guard let installed = loadRecord().installed, let identity = self.identity(for: installed.certificate) else { return nil }
            return URLCredential(identity: identity, certificates: nil, persistence: .forSession)
        }
    }

    // MARK: Secure Enclave keys

    private func privateKey(_ keyID: String) -> SecKey? {
        var item: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: Data(ClientCertificateRecord.keyTag(keyID).utf8),
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
            kSecReturnRef as String: true,
        ] as CFDictionary, &item)
        guard status == errSecSuccess, let item else { return nil }
        return (item as! SecKey)
    }

    private func makeKey(_ keyID: String) throws -> SecKey {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error
        ) else { throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error)) }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: Data(ClientCertificateRecord.keyTag(keyID).utf8),
                kSecAttrLabel as String: label,
                kSecAttrAccessControl as String: access,
            ] as [String: Any],
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error))
        }
        return key
    }

    private func deleteKey(_ keyID: String) {
        SecItemDelete([
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: Data(ClientCertificateRecord.keyTag(keyID).utf8),
        ] as CFDictionary)
    }

    /// `04 || X || Y`, the form the request and the certificate both carry.
    private func publicPoint(of key: SecKey) throws -> [UInt8] {
        var error: Unmanaged<CFError>?
        guard let publicKey = SecKeyCopyPublicKey(key),
              let data = SecKeyCopyExternalRepresentation(publicKey, &error) as Data?
        else { throw ClientCertificateError.secureEnclaveUnavailable(Self.describe(error)) }
        return [UInt8](data)
    }

    // MARK: Certificates and identities

    /// The identity whose certificate is exactly `der`. Matched on the certificate's bytes
    /// rather than on attributes, so an identity some other code put in this app's Keychain
    /// is never the one presented.
    private func identity(for der: Data) -> SecIdentity? {
        if let cachedIdentity, cachedIdentity.der == der { return cachedIdentity.identity }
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
            if let certificate, SecCertificateCopyData(certificate) as Data == der {
                cachedIdentity = (der, identity)
                return identity
            }
        }
        return nil
    }

    private func deleteCertificate(_ der: Data) {
        guard let certificate = SecCertificateCreateWithData(nil, der as CFData) else { return }
        SecItemDelete([kSecClass as String: kSecClassCertificate, kSecValueRef as String: certificate] as CFDictionary)
    }

    /// Delete a certificate that is no longer the installed one, and its key: a Secure
    /// Enclave key by its tag, an imported key through its identity (never by label, which
    /// the identity replacing it shares).
    private func retire(_ installed: ClientCertificateRecord.Installed) {
        if installed.source == .pkcs12, let identity = self.identity(for: installed.certificate) {
            var key: SecKey?
            SecIdentityCopyPrivateKey(identity, &key)
            if let key { SecItemDelete([kSecClass as String: kSecClassKey, kSecValueRef as String: key] as CFDictionary) }
        }
        cachedIdentity = nil
        deleteCertificate(installed.certificate)
        if let keyID = installed.keyID { deleteKey(keyID) }
    }

    private func deletePKCS12() {
        for itemClass in [kSecClassIdentity, kSecClassCertificate, kSecClassKey] {
            SecItemDelete([kSecClass as String: itemClass, kSecAttrLabel as String: pkcs12Label] as CFDictionary)
        }
    }

    private func removeAll() {
        cachedIdentity = nil
        // Every key and certificate this feature made carries the label.
        SecItemDelete([kSecClass as String: kSecClassKey, kSecAttrLabel as String: label] as CFDictionary)
        SecItemDelete([kSecClass as String: kSecClassCertificate, kSecAttrLabel as String: label] as CFDictionary)
        let record = loadRecord()
        for keyID in [record.pending?.keyID, record.installed?.keyID].compactMap({ $0 }) { deleteKey(keyID) }
        if let installed = record.installed { deleteCertificate(installed.certificate) }
        deletePKCS12()
        SecItemDelete(recordQuery() as CFDictionary)
    }

    // MARK: The record

    private func recordQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private func loadRecord() -> ClientCertificateRecord {
        var query = recordQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data,
              let record = try? JSONDecoder().decode(ClientCertificateRecord.self, from: data)
        else { return ClientCertificateRecord() }
        return record
    }

    private func saveRecord(_ record: ClientCertificateRecord) throws {
        SecItemDelete(recordQuery() as CFDictionary)
        var item = recordQuery()
        item[kSecValueData as String] = try JSONEncoder().encode(record)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw ClientCertificateError.keychain(status) }
    }

    private static func describe(_ error: Unmanaged<CFError>?) -> String {
        error.map { ($0.takeRetainedValue() as Error).localizedDescription } ?? "no detail"
    }
}
#endif
