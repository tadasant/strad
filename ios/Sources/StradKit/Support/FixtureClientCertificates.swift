import Foundation

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The debug fixture's client certificate store, in memory. A simulator has no Secure
/// Enclave, so the fixture's "key" is a fixed public point and its signature a fixed
/// placeholder: the request it shows has the real shape and is not one a CA would accept.
/// `-StradFixtureClientCertificate installed` (or `expiring`) starts it with a certificate.
public final class FixtureClientCertificateStore: ClientCertificateStore, @unchecked Sendable {
    /// The P-256 generator point: a real point on the curve, and nobody's key.
    public static let publicKey: [UInt8] = [0x04]
        + hex("6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296")
        + hex("4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5")

    private let lock = NSLock()
    private var current: ClientCertificateState
    private let now: @Sendable () -> Date

    public enum Start: String, Sendable { case none, installed, expiring }

    public init(start: Start = .none, now: @escaping @Sendable () -> Date = { Date() }) {
        self.now = now
        let today = now()
        switch start {
        case .none:
            current = .none
        case .installed, .expiring:
            let days: TimeInterval = start == .installed ? 300 : 12
            let issued = today.addingTimeInterval(-30 * 86_400)
            current = ClientCertificateState(installed: InstalledClientCertificate(
                commonName: ClientCertificateProfile.commonName(person: "fixture", device: "iphone", date: issued),
                issuer: "strad fixture CA",
                notBefore: issued,
                notAfter: today.addingTimeInterval(days * 86_400),
                source: .secureEnclave
            ))
        }
    }

    public func state() -> ClientCertificateState { lock.withLock { current } }

    public func certificateRequest(commonName: String) throws -> String {
        let request = try CertificateSigningRequest(commonName: commonName, publicKey: Self.publicKey)
        let pem = try request.pem { _ in [0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01] }
        lock.withLock { current.pendingCommonName = commonName }
        return pem
    }

    public func installCertificate(_ data: Data) throws -> InstalledClientCertificate {
        let certificate: X509Certificate
        do { certificate = try X509Certificate.parse(data) } catch { throw ClientCertificateError.unreadable("\(error)") }
        guard let pending = state().pendingCommonName else { throw ClientCertificateError.noRequest }
        try ClientCertificateEnrollment.check(certificate, publicKey: Self.publicKey, commonName: pending, now: now())
        let installed = InstalledClientCertificate(certificate, source: .secureEnclave)
        lock.withLock { current = ClientCertificateState(installed: installed) }
        return installed
    }

    public func importPKCS12(_ data: Data, password: String) throws -> InstalledClientCertificate {
        throw ClientCertificateError.pkcs12("the fixture has no Keychain")
    }

    public func remove() { lock.withLock { current = .none } }

    /// The fixture talks to no network, so it never presents anything.
    public func credential() -> URLCredential? { nil }

    private static func hex(_ text: String) -> [UInt8] {
        var bytes: [UInt8] = []
        var index = text.startIndex
        while index < text.endIndex {
            let next = text.index(index, offsetBy: 2)
            bytes.append(UInt8(text[index..<next], radix: 16)!)
            index = next
        }
        return bytes
    }
}
