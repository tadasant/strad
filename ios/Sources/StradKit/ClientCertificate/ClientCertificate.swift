import Foundation

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The phone's client certificate for Zimmer: the one place its shape is decided.
///
/// Zimmer's `/mcp` is reached on its own hostname, `zimmer-mcp.tadasant.com`, where
/// Cloudflare's edge asks every handshake for a client certificate from Cloudflare's managed
/// CA and a WAF rule refuses any request without a verified, unrevoked, pinned one. So a
/// stolen Zimmer token is useless without this phone: the private key is made in the Secure
/// Enclave and cannot leave it.
///
/// Everything the edge's contract decides is here: the key (P-256, the only curve the Secure
/// Enclave has), the subject's common name, the hosts it is presented to, which Zimmer's
/// `/mcp` moves to which host, when to warn before it expires, and the Keychain names.
public enum ClientCertificateProfile {
    /// The subject is exactly `CN=strad-ios-<person>-<device>-<yyyymm>` and nothing else: the
    /// CA's signer refuses a request with any other subject attribute.
    public static let commonNamePrefix = "strad-ios-"
    /// What follows the prefix: 1 to 48 of `a-z`, `0-9` and `-`.
    public static let maxSuffixLength = 48

    /// Zimmer's `/mcp` hosts behind zone-level mTLS, keyed by the Zimmer they serve. Only
    /// `/mcp` is routed there, and the edge rewrites `Host` to the key, so Zimmer sees the
    /// request as its own `/mcp` and the token it issued for `<key>/mcp` is the one to send.
    /// Discovery, the sign-in sheet, `/oauth/token`, `/oauth/revoke` and session pages stay on
    /// the key (`ZimmerRoute`). There is no Cloudflare Access app on these hosts: a refusal is
    /// the WAF's 403.
    public static let zoneMTLSHosts: [String: String] = [
        "zimmer.tadasant.com": "zimmer-mcp.tadasant.com",
        "staging.zimmer.tadasant.com": "zimmer-staging-mcp.tadasant.com",
    ]

    /// Zimmer's own production and staging hosts, each with the edge host Access serves it on:
    /// the Access-mTLS design, which is off at the edge and whose refusal is Access's 401. Only
    /// the MCP call's URLSession presents a certificate, so these see one only from a build
    /// whose `ZIMMER_MCP_BASE_URL` sends `/mcp` to one of them, and that build reads Access's
    /// refusals. Zimmer's OAuth calls present none.
    public static let accessHosts: Set<String> = [
        "zimmer.tadasant.com",
        "zimmer-edge.tadasant.com",
        "staging.zimmer.tadasant.com",
        "zimmer-staging-edge.tadasant.com",
    ]

    /// The hosts the certificate is presented to, and the only ones: Zimmer's zone-mTLS `/mcp`
    /// hosts and the Access hosts above. Never Zimmer's native-app hosts, never strad, never a
    /// page an app or a link opens, and never whatever address was typed into Settings or
    /// passed as a build setting, so no other server ever learns which phone this is.
    ///
    /// This is the one place a hostname is written in `ios/` source, on purpose: where a
    /// certificate goes must not follow a setting.
    public static let hosts: Set<String> = accessHosts.union(zoneMTLSHosts.values)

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
    /// The suffix is the edge's device LABEL, `^[a-z0-9][a-z0-9-]{0,47}$`: it starts with a
    /// letter or a digit.
    public static func isValidCommonName(_ name: String) -> Bool {
        guard name.hasPrefix(commonNamePrefix) else { return false }
        let suffix = name.dropFirst(commonNamePrefix.count)
        guard let first = suffix.unicodeScalars.first, first != "-" else { return false }
        return (1...maxSuffixLength).contains(suffix.count)
            && suffix.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
    }

    /// The edge's device label: the common name without `strad-ios-`. The request is shown
    /// with it, because the edge's enrolment PR is keyed by it.
    public static func label(of commonName: String) -> String {
        commonName.hasPrefix(commonNamePrefix) ? String(commonName.dropFirst(commonNamePrefix.count)) : commonName
    }

    /// A renewal's name: the installed name's person and device under THIS month. The edge
    /// pins by label, and the label's month is the month the certificate is requested, so a
    /// renewal is a new label. A re-request in the installed certificate's own month (after a
    /// revocation, say) gives the same label back; the person edits it before sharing. Nil
    /// when the installed name is not one the edge takes.
    public static func renewalCommonName(of installed: String, date: Date) -> String? {
        guard isValidCommonName(installed) else { return nil }
        var base = label(of: installed)
        if let dash = base.lastIndex(of: "-"),
           base[base.index(after: dash)...].count == 6,
           base[base.index(after: dash)...].allSatisfy(\.isNumber) {
            base = String(base[..<dash])
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let parts = calendar.dateComponents([.year, .month], from: date)
        let month = String(format: "%04d%02d", parts.year ?? 0, parts.month ?? 0)
        base = trimHyphens(String(base.prefix(maxSuffixLength - month.count - 1)))
        guard !base.isEmpty else { return nil }
        return commonNamePrefix + base + "-" + month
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
    /// how a renewal works: a new key, and a new name for this month
    /// (`ClientCertificateProfile.renewalCommonName`).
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

    /// Whether `url` is on a host the certificate's edge fronts (the certificate's own scope),
    /// so that a refusal from it may be the edge's. A Zimmer typed into Settings that is not
    /// on one has no edge in front of it, and its redirects and 403s are its own.
    public static func isFrontedByEdge(_ url: URL, scope: ClientCertificateScope = ClientCertificateScope()) -> Bool {
        edge(for: url, scope: scope) != .none
    }

    /// Which edge fronts `url`: zone mTLS (`ClientCertificateProfile.zoneMTLSHosts`' values),
    /// Access (the rest of the certificate's scope), or none.
    public static func edge(for url: URL, scope: ClientCertificateScope = ClientCertificateScope()) -> ZimmerEdge {
        guard let host = url.host, scope.admits(scheme: url.scheme, host: host, port: url.port ?? 443) else { return .none }
        let mtls = Set(ClientCertificateProfile.zoneMTLSHosts.values)
        return mtls.contains(host.lowercased()) ? .zoneMTLS : .access
    }

    /// Whether `response` is the edge in front of the server turning the request away, rather
    /// than the server. Off an edge, never. Behind Access, `isEdgeRefusal(status:wwwAuthenticate:)`.
    /// Behind zone mTLS, the WAF refuses with a 403, and Zimmer's own answers are told apart
    /// by what Zimmer always sends: a 401 with its `Bearer … resource_metadata=` challenge,
    /// a 403 with a `Bearer` challenge or Zimmer's own JSON error body. `cf-ray` is on every
    /// answer through Cloudflare, Zimmer's too, so it decides nothing alone; Cloudflare's own
    /// block body (its HTML page, or its JSON with `cloudflare_error`) is the edge's, whatever
    /// else the answer carries.
    public static func isEdgeRefusal(_ response: HTTPResponse, edge: ZimmerEdge) -> Bool {
        let challenge = response.headers["www-authenticate"]
        switch edge {
        case .none:
            return false
        case .access:
            return isEdgeRefusal(status: response.statusCode, wwwAuthenticate: challenge)
        case .zoneMTLS:
            switch response.statusCode {
            case 403:
                if isCloudflareBlock(response) { return true }
                if (challenge ?? "").lowercased().contains("bearer") { return false }
                if isZimmerJSONError(response) || isRailsBlockedHost(response) { return false }
                // An empty 403 is Rails refusing a Host it does not list (`ZIMMER_ALLOWED_HOSTS`):
                // a server setting, not this phone's certificate.
                return !isUnlistedHostRefusal(response)
            default:
                // The WAF refuses with a 403 and nothing else: this edge has no login redirect
                // and sends no 401, so a 401 or a redirect here is Zimmer's (or its proxy's).
                return false
            }
        }
    }

    /// Zimmer's own refusal of the MCP host: Rails answers a Host it does not list with an
    /// empty 403 in production (and the "Blocked hosts" page in development). A server
    /// setting, never the phone's certificate.
    public static func isUnlistedHostRefusal(_ response: HTTPResponse) -> Bool {
        guard response.statusCode == 403 else { return false }
        let body = String(decoding: response.body, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return body.isEmpty || isRailsBlockedHost(response)
    }

    /// What to tell the person when Zimmer refused its own MCP host.
    public static func explainUnlistedHost(_ host: String) -> String {
        "Zimmer turned the call away at \(host) (403) because that host is not on its list of allowed hosts. That is a server setting, not this phone's certificate or its connection."
    }

    /// Rails' `ActionDispatch::HostAuthorization` page ("Blocked hosts: …"): Zimmer refusing a
    /// `Host` it does not serve, which is what a missing or wrong `Host` rewrite at the edge
    /// looks like from the phone. Zimmer's, not a certificate problem.
    static func isRailsBlockedHost(_ response: HTTPResponse) -> Bool {
        String(decoding: response.body.prefix(64 * 1024), as: UTF8.self).lowercased().contains("blocked host")
    }

    /// Cloudflare's own block answer: its HTML error page (`Cloudflare Ray ID`, `cf-error-details`,
    /// "Sorry, you have been blocked"), or its JSON error (`"cloudflare_error": true`), which it
    /// sends a client asking for JSON. Zimmer's answers carry none of these.
    public static func isCloudflareBlock(_ response: HTTPResponse) -> Bool {
        if let doc = JSONValue.parse(response.body) { return doc["cloudflare_error"]?.boolValue == true }
        let text = String(decoding: response.body.prefix(64 * 1024), as: UTF8.self).lowercased()
        return text.contains("cf-error-details")
            || text.contains("cloudflare ray id")
            || text.contains("sorry, you have been blocked")
            || text.contains("attention required! | cloudflare")
    }

    /// Zimmer's own error body: a JSON object carrying an `error` (a string, or an object with
    /// a `message`), as its `/mcp` and OAuth routes answer.
    static func isZimmerJSONError(_ response: HTTPResponse) -> Bool {
        guard (response.headers["content-type"] ?? "").lowercased().contains("json"),
              let doc = JSONValue.parse(response.body), let error = doc["error"]
        else { return false }
        return error.stringValue != nil || error["message"]?.stringValue != nil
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

    /// What to tell the person when the edge turned a Zimmer call away: a certificate problem,
    /// not "sign in again".
    public static func explainRefusal(status: Int, edge: ZimmerEdge = .access, state: ClientCertificateState, now: Date = Date()) -> String {
        if edge == .zoneMTLS { return explainWAFRefusal(status: status, state: state, now: now) }
        guard let installed = state.installed else {
            return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer, so connecting again will not help. The edge admits this phone only by a client certificate, and none is installed: Settings → Zimmer client certificate."
        }
        if installed.isExpired(at: now) {
            return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer. This phone's client certificate has expired: renew it in Settings → Zimmer client certificate."
        }
        return "Zimmer's edge (Cloudflare Access) turned the call away (\(status)) before it reached Zimmer, even with this phone's client certificate. It may not be from the CA Zimmer's edge trusts, or the edge may not ask for it yet."
    }

    /// The zone-mTLS edge's refusal: Cloudflare's WAF admits only a certificate its managed CA
    /// signed, still valid, not revoked, and whose fingerprint is on the edge's list.
    static func explainWAFRefusal(status: Int, state: ClientCertificateState, now: Date) -> String {
        let lead = "Zimmer's edge (Cloudflare) refused the call (\(status)) before it reached Zimmer, so connecting again will not help."
        guard let installed = state.installed else {
            if let pending = state.pendingCommonName {
                return "\(lead) This phone is not enrolled yet: its request for \(pending) is waiting for a signed certificate. Install it in Settings → Zimmer client certificate."
            }
            return "\(lead) The edge admits this phone only by a client certificate, and none is installed: Settings → Zimmer client certificate."
        }
        if installed.isExpired(at: now) {
            return "\(lead) This phone's client certificate has expired: renew it in Settings → Zimmer client certificate."
        }
        return "\(lead) This phone's client certificate is not allowed there: it may not be signed by the edge's CA, it may have been revoked, or its fingerprint may not be on the edge's list yet."
    }
}

/// The edge in front of a Zimmer `/mcp` host, which decides what its refusal looks like.
public enum ZimmerEdge: String, Equatable, Sendable {
    /// No edge the app knows: every 401 and 403 is the server's own.
    case none
    /// Cloudflare Access with an mTLS policy: a refusal is Access's 401, its 403 or a redirect.
    case access
    /// Zone-level mTLS with a WAF rule, on a hostname with no Access app: a refusal is the
    /// WAF's 403.
    case zoneMTLS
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
