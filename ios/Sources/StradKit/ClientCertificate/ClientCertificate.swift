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
/// Everything the CA's contract decides is here: the key (P-256, the only curve the Secure
/// Enclave has), the subject's common name, the hosts it is presented to, when to warn
/// before it expires, and the Keychain names.
public enum ClientCertificateProfile {
    /// The subject is exactly `CN=strad-ios-<person>-<device>-<yyyymm>` and nothing else: the
    /// CA's signer refuses a request with any other subject attribute.
    public static let commonNamePrefix = "strad-ios-"
    /// What follows the prefix: 1 to 48 of `a-z`, `0-9` and `-`.
    public static let maxSuffixLength = 48

    /// The hosts the certificate is presented to, and the only ones: Zimmer's production and
    /// staging hosts, each with the edge host Access serves it on. Never Zimmer's native-app
    /// hosts, never strad, never a page an app or a link opens, and never whatever address
    /// was typed into Settings, so no other server ever learns which phone this is.
    ///
    /// This is the one place a hostname is written in `ios/` source, on purpose: where a
    /// certificate goes must not follow a setting.
    public static let hosts: Set<String> = [
        "zimmer.tadasant.com",
        "zimmer-edge.tadasant.com",
        "staging.zimmer.tadasant.com",
        "zimmer-staging-edge.tadasant.com",
    ]

    /// The CA signs for 365 days; Settings warns this long before the end.
    public static let renewalWarning: TimeInterval = 30 * 24 * 60 * 60

    /// The Keychain label on every key, certificate and imported identity this feature makes,
    /// which is how "remove" finds all of them.
    public static let keychainLabel = "com.tadasant.strad.zimmer-client-certificate"
    /// Each Secure Enclave key's application tag is this plus `.<id>`: a renewal makes a new
    /// key while the old one still serves.
    public static let keyTagPrefix = "com.tadasant.strad.zimmer-client-key"

    /// `strad-ios-<person>-<device>-<yyyymm>`, each part folded to `a-z0-9-`, the month in
    /// UTC. When the whole would pass 48 characters after the prefix, the device is cut first,
    /// then the person. Nil when the person or the device folds to nothing.
    public static func commonName(person: String, device: String, date: Date) -> String? {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let parts = calendar.dateComponents([.year, .month], from: date)
        let month = String(format: "%04d%02d", parts.year ?? 0, parts.month ?? 0)
        var person = fold(person)
        var device = fold(device)
        guard !person.isEmpty, !device.isEmpty else { return nil }
        // Two joining hyphens and six digits leave 40 for the person and the device.
        let room = maxSuffixLength - month.count - 2
        if person.count + device.count > room {
            device = trimHyphens(String(device.prefix(max(room - person.count, 8))))
        }
        if person.count + device.count > room {
            person = trimHyphens(String(person.prefix(room - device.count)))
        }
        guard !person.isEmpty, !device.isEmpty else { return nil }
        return commonNamePrefix + person + "-" + device + "-" + month
    }

    /// Whether the CA's signer would take this common name.
    public static func isValidCommonName(_ name: String) -> Bool {
        guard name.hasPrefix(commonNamePrefix) else { return false }
        let suffix = name.dropFirst(commonNamePrefix.count)
        return (1...maxSuffixLength).contains(suffix.count)
            && suffix.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
    }

    /// Lower-cased, every run of anything but `a-z0-9` folded to one `-`, no hyphen at
    /// either end. "Tadas's iPhone 16" → `tadas-s-iphone-16`.
    public static func fold(_ text: String) -> String {
        var out = ""
        for scalar in text.lowercased().unicodeScalars {
            if ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) {
                out.unicodeScalars.append(scalar)
            } else if !out.isEmpty, !out.hasSuffix("-") {
                out += "-"
            }
        }
        return trimHyphens(out)
    }

    private static func trimHyphens(_ text: String) -> String {
        text.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }
}

/// Where the certificate may be presented: https, port 443, on one of
/// `ClientCertificateProfile.hosts`, exactly. Never a subdomain, never a suffix match, never
/// another port, never plain http.
public struct ClientCertificateScope: Sendable {
    public let hosts: Set<String>

    public init(hosts: Set<String> = ClientCertificateProfile.hosts) {
        self.hosts = Set(hosts.map { $0.lowercased() })
    }

    public func admits(scheme: String?, host: String, port: Int) -> Bool {
        scheme?.lowercased() == "https" && port == 443 && hosts.contains(host.lowercased())
    }
}

/// How the transport answers an authentication challenge. A client-certificate challenge from
/// a scoped host is answered with the identity, when there is one; every other challenge,
/// and that one without an identity, gets the system's default handling, which for a
/// client-certificate challenge is to go on without one. With no certificate installed the
/// app therefore behaves exactly as it did before this existed.
public struct ClientCertificatePresenter: Sendable {
    public let scope: ClientCertificateScope
    /// The identity's credential, asked for only once the host is admitted.
    public let credential: @Sendable () -> URLCredential?

    /// `NSURLAuthenticationMethodClientCertificate`'s value. Spelled out because
    /// swift-corelibs-foundation marks the constant unavailable, and this file builds on
    /// Linux; a test on Apple platforms checks the two are the same string.
    public static let clientCertificateMethod = "NSURLAuthenticationMethodClientCertificate"

    public init(scope: ClientCertificateScope = ClientCertificateScope(), credential: @escaping @Sendable () -> URLCredential?) {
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
    public enum Source: String, Codable, Sendable {
        /// A Secure Enclave key this phone made, and the certificate the CA signed for it.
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

    /// Within `ClientCertificateProfile.renewalWarning` of the end, and not past it.
    public func expiresSoon(at date: Date) -> Bool {
        !isExpired(at: date) && notAfter.timeIntervalSince(date) <= ClientCertificateProfile.renewalWarning
    }
}

/// Where the phone stands: the certificate it presents, if any, and the request it is waiting
/// on, if any. Both at once is a renewal in flight: the old certificate serves until the new
/// one is installed.
public struct ClientCertificateState: Equatable, Sendable {
    public var installed: InstalledClientCertificate?
    /// The common name of a request whose certificate has not come back.
    public var pendingCommonName: String?

    public init(installed: InstalledClientCertificate? = nil, pendingCommonName: String? = nil) {
        self.installed = installed
        self.pendingCommonName = pendingCommonName
    }

    public static let none = ClientCertificateState()
    public var isEmpty: Bool { installed == nil && pendingCommonName == nil }
}

public enum ClientCertificateError: Error, Equatable, Sendable, CustomStringConvertible {
    case unreadable(String)
    case badCommonName(String)
    case notP256
    case wrongKey
    case wrongCommonName(expected: String, got: String?)
    case notYetValid(Date)
    case expired(Date)
    case noRequest
    case secureEnclaveUnavailable(String)
    case pkcs12(String)
    case keychain(Int32)

    public var description: String {
        switch self {
        case let .unreadable(why): return "That isn't a certificate the app can read (\(why)). Use the PEM the CA returned."
        case let .badCommonName(name): return "\(name) isn't a name the CA signs: strad-ios- and then 1 to 48 of a-z, 0-9 and -."
        case .notP256: return "That certificate is not for a P-256 key, so it can't be for this phone's key."
        case .wrongKey: return "That certificate was issued for a different key. Install the one the CA signed for this phone's latest request."
        case let .wrongCommonName(expected, got): return "That certificate names \(got ?? "nobody"), and this phone's request was for \(expected)."
        case let .notYetValid(date): return "That certificate isn't valid until \(Self.format(date)). Check the phone's clock."
        case let .expired(date): return "That certificate expired on \(Self.format(date))."
        case .noRequest: return "This phone has no request waiting for a certificate. Generate a request first."
        case let .secureEnclaveUnavailable(why): return "This device's Secure Enclave can't make or use the key (\(why))."
        case let .pkcs12(why): return "The .p12 didn't import: \(why)."
        case let .keychain(status): return "The Keychain refused the write (status \(status))."
        }
    }

    private static func format(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withFullDate]
        return formatter.string(from: date)
    }
}

/// The certificate's whole lifecycle, behind one seam. The app's is the Keychain and the
/// Secure Enclave (`StradPlatform.KeychainClientCertificateStore`); the fixture's is memory.
public protocol ClientCertificateStore: Sendable {
    func state() -> ClientCertificateState
    /// A PEM request for a NEW Secure Enclave key, under `commonName`. A pending request for
    /// the same name is returned again on the same key, so sharing it twice is harmless; a
    /// different name replaces it. An installed certificate keeps serving meanwhile, which is
    /// how a renewal works: a new key, the same name.
    func certificateRequest(commonName: String) throws -> String
    /// Pair the CA's certificate (PEM, or DER) with the pending request's key, and retire
    /// whatever was installed before.
    func installCertificate(_ data: Data) throws -> InstalledClientCertificate
    /// The testing path: an identity from a PKCS#12 bundle.
    func importPKCS12(_ data: Data, password: String) throws -> InstalledClientCertificate
    /// Every key, certificate and imported identity, gone.
    func remove()
    /// The installed identity as a credential, for `ClientCertificatePresenter`.
    func credential() -> URLCredential?
}

public enum ClientCertificateEnrollment {
    /// Whether `certificate` may be paired with the pending request: P-256, for its key,
    /// naming its common name, and in date.
    public static func check(_ certificate: X509Certificate, publicKey: [UInt8], commonName: String, now: Date = Date()) throws {
        guard certificate.isP256 else { throw ClientCertificateError.notP256 }
        guard certificate.publicKey == publicKey else { throw ClientCertificateError.wrongKey }
        guard certificate.subjectCommonName == commonName else {
            throw ClientCertificateError.wrongCommonName(expected: commonName, got: certificate.subjectCommonName)
        }
        guard now >= certificate.notBefore else { throw ClientCertificateError.notYetValid(certificate.notBefore) }
        guard now <= certificate.notAfter else { throw ClientCertificateError.expired(certificate.notAfter) }
    }

    /// Whether `url` is on a host Access fronts (the certificate's own scope), so that a
    /// refusal from it may be Access's. A Zimmer typed into Settings that is not on one has
    /// no Access in front of it, and its redirects and 403s are its own.
    public static func isFrontedByEdge(_ url: URL, scope: ClientCertificateScope = ClientCertificateScope()) -> Bool {
        guard let host = url.host else { return false }
        return scope.admits(scheme: url.scheme, host: host, port: url.port ?? 443)
    }

    /// Whether a response is Cloudflare Access turning the request away, rather than Zimmer.
    /// Zimmer's own 401 always carries `WWW-Authenticate: Bearer … resource_metadata=…`
    /// (RFC 9728), and its own 403 (`insufficient_scope`) a `Bearer` challenge; Access's carry
    /// neither. Access also answers with a redirect to its login page (the transport follows
    /// none).
    public static func isEdgeRefusal(status: Int, wwwAuthenticate: String?) -> Bool {
        let header = (wwwAuthenticate ?? "").lowercased()
        switch status {
        case 401:
            return !(header.contains("bearer") && header.contains("resource_metadata="))
        case 403:
            return !header.contains("bearer")
        case 300..<400:
            return true
        default:
            return false
        }
    }

    /// What to tell the person when Access turned a Zimmer call away: a certificate problem,
    /// not "sign in again".
    public static func explainRefusal(status: Int, state: ClientCertificateState, now: Date = Date()) -> String {
        guard let installed = state.installed else {
            return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer, so connecting again will not help. The edge admits this phone only by a client certificate, and none is installed: Settings → Zimmer client certificate."
        }
        if installed.isExpired(at: now) {
            return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer. This phone's client certificate has expired: renew it in Settings → Zimmer client certificate."
        }
        return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer, even with this phone's client certificate. It may not be from the CA Zimmer's edge trusts, or the edge may not ask for it yet."
    }
}

/// What the Keychain store remembers between launches, beside the keys and certificates
/// themselves: which Secure Enclave key a pending request is for and under what name, and
/// which certificate is the installed one. Public data only — key ids, names, a certificate.
public struct ClientCertificateRecord: Codable, Equatable, Sendable {
    public struct Request: Codable, Equatable, Sendable {
        /// The key's tag is `ClientCertificateProfile.keyTagPrefix + "." + keyID`.
        public var keyID: String
        public var commonName: String
        public init(keyID: String, commonName: String) {
            self.keyID = keyID
            self.commonName = commonName
        }
    }

    public struct Installed: Codable, Equatable, Sendable {
        /// The Secure Enclave key's id; nil for a PKCS#12 identity.
        public var keyID: String?
        public var source: InstalledClientCertificate.Source
        /// The certificate's DER, which is how its identity is found again.
        public var certificate: Data
        public init(keyID: String?, source: InstalledClientCertificate.Source, certificate: Data) {
            self.keyID = keyID
            self.source = source
            self.certificate = certificate
        }
    }

    public var pending: Request?
    public var installed: Installed?

    public init(pending: Request? = nil, installed: Installed? = nil) {
        self.pending = pending
        self.installed = installed
    }

    public static func keyTag(_ keyID: String) -> String { ClientCertificateProfile.keyTagPrefix + "." + keyID }
}
