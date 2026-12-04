import Foundation

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The phone's client certificate for Zimmer: the one place its shape is decided.
///
/// Zimmer's `/mcp` stays behind Cloudflare Access, and Access admits a request that presents
/// a client certificate its CA signed. So a stolen Zimmer token is useless without this
/// phone: the private key is made in the Secure Enclave and cannot leave it.
///
/// Everything a change of contract would move is here: the key (P-256, the only curve the
/// Secure Enclave has), the subject's common name, the Keychain names, and where the
/// certificate is presented (`ClientCertificateScope`, the configured Zimmer origin and
/// nothing else).
public enum ClientCertificateProfile {
    /// The subject is `CN=strad-ios-<device>`.
    public static let commonNamePrefix = "strad-ios-"
    /// X.520's upper bound for a common name.
    public static let maxCommonNameLength = 64
    /// The Keychain label on the key, the certificate and an imported PKCS#12 identity, which
    /// is how the identity is found again and how "remove" finds everything.
    public static let keychainLabel = "com.tadasant.strad.zimmer-client-certificate"
    /// The Secure Enclave key's application tag.
    public static let keyTag = "com.tadasant.strad.zimmer-client-key"

    /// `strad-ios-<device>`: the device's name lower-cased, every run of anything but a-z,
    /// 0-9 and `-` folded to one `-`, and the whole capped at 64 bytes. iOS 16 and later
    /// report a bare "iPhone" as the name without an entitlement this app does not hold, so
    /// the settings screen lets the person edit the result before the request is made.
    public static func commonName(deviceName: String) -> String {
        var slug = ""
        for scalar in deviceName.lowercased().unicodeScalars {
            if ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) {
                slug.unicodeScalars.append(scalar)
            } else if !slug.hasSuffix("-") {
                slug += "-"
            }
        }
        slug = slug.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        if slug.isEmpty { slug = "iphone" }
        let name = commonNamePrefix + slug
        return String(name.prefix(maxCommonNameLength)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }
}

/// Where the certificate may be presented: the configured Zimmer origin, exactly. Never a
/// subdomain, never another port, never plain http, and never strad or any page an app or
/// link opens, so no server but Zimmer ever learns which phone this is.
///
/// A box, because the address is a setting that changes while the transport lives, and the
/// transport's delegate asks on URLSession's own queue.
public final class ClientCertificateScope: @unchecked Sendable {
    private let lock = NSLock()
    private var origin: URL?

    public init(origin: URL?) { self.origin = origin }

    public var current: URL? { lock.withLock { origin } }
    public func set(origin: URL?) { lock.withLock { self.origin = origin } }

    /// Whether a challenge from `scheme://host:port` is the configured Zimmer's.
    public func admits(scheme: String?, host: String, port: Int) -> Bool {
        guard let origin = current, let expected = origin.host?.lowercased() else { return false }
        return scheme?.lowercased() == "https"
            && host.lowercased() == expected
            && port == (origin.port ?? 443)
    }
}

/// How the transport answers an authentication challenge. A client-certificate challenge from
/// the scoped host is answered with the identity, when there is one; every other challenge,
/// and that one without an identity, gets the system's default handling, which for a
/// client-certificate challenge is to go on without one.
public struct ClientCertificatePresenter: Sendable {
    public let scope: ClientCertificateScope
    /// The identity's credential, asked for only once the host is admitted.
    public let credential: @Sendable () -> URLCredential?

    /// `NSURLAuthenticationMethodClientCertificate`'s value. Spelled out because
    /// swift-corelibs-foundation marks the constant unavailable, and this file builds on
    /// Linux; a test on Apple platforms checks the two are the same string.
    public static let clientCertificateMethod = "NSURLAuthenticationMethodClientCertificate"

    public init(scope: ClientCertificateScope, credential: @escaping @Sendable () -> URLCredential?) {
        self.scope = scope
        self.credential = credential
    }

    public func answer(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == Self.clientCertificateMethod,
              scope.admits(scheme: space.protocol, host: space.host, port: space.port),
              let credential = credential()
        else { return (.performDefaultHandling, nil) }
        return (.useCredential, credential)
    }
}

/// An installed client certificate, as the settings row shows it.
public struct InstalledClientCertificate: Equatable, Sendable {
    public enum Source: String, Sendable {
        /// The Secure Enclave key this phone made, and the certificate the CA signed for it.
        case secureEnclave
        /// A PKCS#12 bundle, for testing: its key was made somewhere else.
        case pkcs12
    }

    public var commonName: String?
    public var issuer: String?
    public var notBefore: Date
    public var notAfter: Date
    public var source: Source

    public init(commonName: String?, issuer: String?, notBefore: Date, notAfter: Date, source: Source) {
        self.commonName = commonName
        self.issuer = issuer
        self.notBefore = notBefore
        self.notAfter = notAfter
        self.source = source
    }

    public init(_ certificate: X509Certificate, source: Source) {
        self.init(
            commonName: certificate.subjectCommonName,
            issuer: certificate.issuerCommonName,
            notBefore: certificate.notBefore,
            notAfter: certificate.notAfter,
            source: source
        )
    }

    public func isExpired(at date: Date) -> Bool { date > notAfter }
}

public enum ClientCertificateState: Equatable, Sendable {
    /// Nothing: no key, no certificate.
    case none
    /// A Secure Enclave key exists and its request has been made; no certificate yet.
    case awaitingCertificate
    case installed(InstalledClientCertificate)
}

public enum ClientCertificateError: Error, Equatable, Sendable, CustomStringConvertible {
    case unreadable(String)
    case notP256
    case wrongKey
    case expired(Date)
    case noKey
    case secureEnclaveUnavailable(String)
    case pkcs12(String)
    case keychain(Int32)

    public var description: String {
        switch self {
        case let .unreadable(why): return "That isn't a certificate the app can read (\(why)). Use the PEM or DER file the CA issued."
        case .notP256: return "That certificate is not for a P-256 key, so it can't be for this phone's key."
        case .wrongKey: return "That certificate was issued for a different key. Sign this phone's latest request and import what the CA returns."
        case let .expired(date): return "That certificate expired on \(date.formatted(date: .abbreviated, time: .omitted))."
        case .noKey: return "There is no key on this phone for that certificate. Generate a request first."
        case let .secureEnclaveUnavailable(why): return "This device's Secure Enclave can't make the key (\(why))."
        case let .pkcs12(why): return "The .p12 didn't import: \(why)."
        case let .keychain(status): return "The Keychain refused the write (status \(status))."
        }
    }
}

/// The certificate's whole lifecycle, behind one seam. The app's is the Keychain and the
/// Secure Enclave (`StradPlatform.KeychainClientCertificateStore`); the fixture's is memory.
public protocol ClientCertificateStore: Sendable {
    func state() -> ClientCertificateState
    /// Make the Secure Enclave key if there is none, and return a PEM request for it. A
    /// second call keeps the key, so a request already sent to the CA stays good.
    func certificateRequest(commonName: String) throws -> String
    /// Pair the CA's certificate (PEM or DER) with this phone's key.
    func installCertificate(_ data: Data) throws -> InstalledClientCertificate
    /// The testing path: an identity from a PKCS#12 bundle.
    func importPKCS12(_ data: Data, password: String) throws -> InstalledClientCertificate
    /// The key, the certificate and any imported identity, gone.
    func remove()
    /// The identity as a credential, for `ClientCertificatePresenter`. Nil without one.
    func credential() -> URLCredential?
}

public enum ClientCertificateEnrollment {
    /// Whether `certificate` may be paired with the key whose public half is `publicKey`.
    public static func check(_ certificate: X509Certificate, publicKey: [UInt8], now: Date = Date()) throws {
        guard certificate.isP256 else { throw ClientCertificateError.notP256 }
        guard certificate.publicKey == publicKey else { throw ClientCertificateError.wrongKey }
        guard now <= certificate.notAfter else { throw ClientCertificateError.expired(certificate.notAfter) }
    }

    /// What to tell the person when Zimmer's edge turned a call away. Cloudflare Access
    /// answers a request it does not admit with a redirect to its login page (the transport
    /// follows none) or a 403, never with anything Zimmer wrote.
    public static func explainRefusal(status: Int, state: ClientCertificateState, now: Date = Date()) -> String? {
        guard status == 403 || (300..<400).contains(status) else { return nil }
        switch state {
        case .none, .awaitingCertificate:
            return "Zimmer's edge turned the call away (\(status)). It admits this phone by its client certificate, and none is installed: Settings → Zimmer → Client certificate."
        case let .installed(certificate) where certificate.isExpired(at: now):
            return "Zimmer's edge turned the call away (\(status)). This phone's client certificate has expired: request and install a new one in Settings → Zimmer → Client certificate."
        case .installed:
            return "Zimmer's edge turned the call away (\(status)) even with this phone's client certificate. The certificate may not be from the CA Zimmer's edge trusts."
        }
    }
}
