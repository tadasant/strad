import Foundation
import XCTest

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@testable import StradKit

/// The phone's client certificate for Zimmer: the request it makes, the certificate it
/// accepts back, and the one host it ever presents it to.
final class ClientCertificateTests: XCTestCase {
    // OpenSSL 3.5 made these (`openssl req -new -subj /CN=strad-ios-test` on a P-256 key, then
    // `openssl x509 -req` with a P-256 CA, serial 7, valid 2026-12-01 to 2036-12-01).
    private static let opensslCSR = Data(base64Encoded: "MIHSMHsCAQAwGTEXMBUGA1UEAwwOc3RyYWQtaW9zLXRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARtWXalINy1HuLmyqtKvHWXYUk0TRkUxC7i32Ebco/XLrfq0vkZtYdRoowsYXVG6/FvcInTID9so1aSlilZtUYdoAAwCgYIKoZIzj0EAwIDRwAwRAIgb+yVQCekj/HbLoybeanXhNzqVEK4ZwqGka0whgxiC84CICRLbgMKJ1v3pJ6TyoRopYTHDrLCymCkG6H8fW0BFjYO")!
    private static let leafDER = Data(base64Encoded: "MIIBYTCCAQigAwIBAgIBBzAKBggqhkjOPQQDAjAYMRYwFAYDVQQDDA1zdHJhZCB0ZXN0IENBMB4XDTI2MTIwMTAwMDAwMFoXDTM2MTIwMTAwMDAwMFowGTEXMBUGA1UEAwwOc3RyYWQtaW9zLXRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARtWXalINy1HuLmyqtKvHWXYUk0TRkUxC7i32Ebco/XLrfq0vkZtYdRoowsYXVG6/FvcInTID9so1aSlilZtUYdo0IwQDAdBgNVHQ4EFgQU9nMreh+wbLvjVa2vU4EI7H0KzxgwHwYDVR0jBBgwFoAUq43Kf0CHbATHV+E/LR2ID7sAbQswCgYIKoZIzj0EAwIDRwAwRAIgfAF7TLIoAluM+NP9bLBl5sZYu6YFrHyfi4Q7xNaSf6MCICnm6m9rImO/v5fTXe+lu4TlQy8hZr7kJL8u/0HrJRLQ")!
    /// Another key's certificate from the same CA, with an O before the CN and a
    /// GeneralizedTime notAfter (2060-01-01 12:00:00Z), as PEM.
    private static let otherPEM = """
    -----BEGIN CERTIFICATE-----
    MIIBdjCCARugAwIBAgIBCDAKBggqhkjOPQQDAjAYMRYwFAYDVQQDDA1zdHJhZCB0
    ZXN0IENBMCAXDTI2MTIwMTAwMDAwMFoYDzIwNjAwMTAxMTIwMDAwWjAqMQ4wDAYD
    VQQKDAVzdHJhZDEYMBYGA1UEAwwPc3RyYWQtaW9zLW90aGVyMFkwEwYHKoZIzj0C
    AQYIKoZIzj0DAQcDQgAE9yTr9ivc/vu+qNJTFcBTwAOlQRE07Q2OcDDYElSd7kPI
    0lX3A3b23gsVrtFLLoTCad/lamd6EVHtPtmcgYW1/qNCMEAwHQYDVR0OBBYEFBrs
    8QXKPjXlxMF8awJCt8+gIl5LMB8GA1UdIwQYMBaAFKuNyn9Ah2wEx1fhPy0diA+7
    AG0LMAoGCCqGSM49BAMCA0kAMEYCIQCOzmbwGVY0GlBdHWxyfb2Y15H4ZJZLAO88
    a9oEBbSs7AIhAMQ9bYEMtaOnochuiLgAJ+RRFnaF45lKZVvQCvgdLNyo
    -----END CERTIFICATE-----
    """
    /// A self-signed RSA-2048 certificate.
    private static let rsaDER = Data(base64Encoded: "MIIDBzCCAe+gAwIBAgIUQrtU2x9zLtrTAWu1aP1cXjuVI5AwDQYJKoZIhvcNAQELBQAwEzERMA8GA1UEAwwIcnNhLWxlYWYwHhcNMjYxMjA0MDE1MTIwWhcNMjYxMjA1MDE1MTIwWjATMREwDwYDVQQDDAhyc2EtbGVhZjCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAJmEzCVpoSNrFkOQh9LZ80/P1yNzIrI8g5InKUyAY+CyHlcLN+E0F5mtdUCOIOcqI4UGOx0vzBhNucIuratroBRHIZykZHrNJvfZ26jO9NV5uVjP2ZpLWElpo430PDgem/NN7oN+lPpKFe5Iw8nwFzt+NTqNFhxbF0cFARpfTCGWxn01D+j+HA4rpJywtFIikPy4DY3nqI+AXuvLNMYVdFof3xf/oH1aNsgcweNfNbibohzvsTfbxTH5ltwu10CRH7V/f1tmwODOzb1xLZ4mtabEviLg66cAY5lnEpLf+T1VcHByoDiB6UifwOVwV7cnTBuKjMkuBkpqaMzq2ivbE+kCAwEAAaNTMFEwHQYDVR0OBBYEFIENecGUF/njvzDzBHH0YWs0E/1wMB8GA1UdIwQYMBaAFIENecGUF/njvzDzBHH0YWs0E/1wMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBACgphSlqgUPUiyK2H5lsERv0XE5EhaIcClnBdn27FFC02frMUup1H3Q9xWZPkCaVD9PI2EptSQiqrkoIfmkupQ9bAA2prfUduyWctpQ7jYgaXFTkcbxlaHqKWuKPuNfrAe7Zfv+1wkAhLIQaBdoXsIdA3xIgzk+QIWEVQ3doi9utc9HaaSHYRA9CfthKfl3HTddQw8r63VtyRF8ohQLb+sez6Jm677xcbeA6zNPA5kra9Zgdfyu2+ttrG8WKqll/68gsYQJS5P5uWqOBXkCnBfoZWlLfPBxDo5z7PusfRqV5ez07AP6PHTOGGblb5d7GtSkV/VXWzUnONhjSKF5j0n0=")!

    /// The OpenSSL request's public point and signature, read back out of it.
    private func opensslParts() throws -> (point: [UInt8], signature: [UInt8]) {
        let top = try DER.Reader.single([UInt8](Self.opensslCSR)).children()
        let info = try top[0].children()
        let spki = try info[2].children()
        return (try spki[1].bitStringBytes(), try top[2].bitStringBytes())
    }

    private func utc(_ text: String) -> Date {
        let formatter = ISO8601DateFormatter()
        return formatter.date(from: text)!
    }

    // MARK: The request

    func test_the_request_is_byte_for_byte_what_openssl_makes_for_the_same_key_and_name() throws {
        let (point, signature) = try opensslParts()
        let request = try CertificateSigningRequest(commonName: "strad-ios-test", publicKey: point)
        var signed: [UInt8]?
        let der = try request.der { info in
            signed = info
            return signature
        }
        XCTAssertEqual(der, [UInt8](Self.opensslCSR))
        // What went to the signer is the CertificationRequestInfo, and nothing else.
        let opensslInfo = try DER.Reader.single([UInt8](Self.opensslCSR)).children()[0]
        XCTAssertEqual(signed, [UInt8](DER.element(opensslInfo.tag, Array(opensslInfo.content))))
    }

    func test_the_request_is_pem_armoured_in_64_column_lines() throws {
        let (point, signature) = try opensslParts()
        let pem = try CertificateSigningRequest(commonName: "strad-ios-test", publicKey: point).pem { _ in signature }
        XCTAssertTrue(pem.hasPrefix("-----BEGIN CERTIFICATE REQUEST-----\n"))
        XCTAssertTrue(pem.hasSuffix("-----END CERTIFICATE REQUEST-----\n"))
        let body = pem.split(separator: "\n").dropFirst().dropLast()
        XCTAssertTrue(body.dropLast().allSatisfy { $0.count == 64 })
        XCTAssertEqual(PEM.decode(pem, label: "CERTIFICATE REQUEST"), [UInt8](Self.opensslCSR))
    }

    func test_the_request_refuses_a_key_that_is_not_an_uncompressed_p256_point() {
        XCTAssertThrowsError(try CertificateSigningRequest(commonName: "strad-ios-x", publicKey: [0x02] + Array(repeating: 1, count: 32)))
        XCTAssertThrowsError(try CertificateSigningRequest(commonName: "strad-ios-x", publicKey: Array(repeating: 4, count: 64)))
    }

    func test_the_request_refuses_an_empty_or_overlong_common_name() throws {
        let point = FixtureClientCertificateStore.publicKey
        XCTAssertThrowsError(try CertificateSigningRequest(commonName: "", publicKey: point))
        XCTAssertThrowsError(try CertificateSigningRequest(commonName: String(repeating: "a", count: 65), publicKey: point))
        XCTAssertNoThrow(try CertificateSigningRequest(commonName: String(repeating: "a", count: 64), publicKey: point))
    }

    func test_a_signer_that_returns_anything_but_a_der_ecdsa_signature_makes_no_request() throws {
        let request = try CertificateSigningRequest(commonName: "strad-ios-x", publicKey: FixtureClientCertificateStore.publicKey)
        // A raw r || s, which is what the Secure Enclave's `…Message…RFC4754` algorithm returns.
        XCTAssertThrowsError(try request.der { _ in Array(repeating: 7, count: 64) })
    }

    // MARK: The common name

    func test_the_common_name_is_the_prefix_and_the_device_name_folded() {
        XCTAssertEqual(ClientCertificateProfile.commonName(deviceName: "Tadas's iPhone 16 Pro"), "strad-ios-tadas-s-iphone-16-pro")
        XCTAssertEqual(ClientCertificateProfile.commonName(deviceName: "iPhone"), "strad-ios-iphone")
        XCTAssertEqual(ClientCertificateProfile.commonName(deviceName: "  —  "), "strad-ios-iphone")
        XCTAssertEqual(ClientCertificateProfile.commonName(deviceName: "Žemaitė’s phone"), "strad-ios-emait-s-phone")
        let long = ClientCertificateProfile.commonName(deviceName: String(repeating: "abc-", count: 40))
        XCTAssertLessThanOrEqual(long.utf8.count, 64)
        XCTAssertFalse(long.hasSuffix("-"))
    }

    // MARK: The certificate

    func test_a_certificate_is_read_from_der_and_from_pem() throws {
        let fromDER = try X509Certificate.parse(Self.leafDER)
        XCTAssertEqual(fromDER.subjectCommonName, "strad-ios-test")
        XCTAssertEqual(fromDER.issuerCommonName, "strad test CA")
        XCTAssertEqual(fromDER.notBefore, utc("2026-12-01T00:00:00Z"))
        XCTAssertEqual(fromDER.notAfter, utc("2036-12-01T00:00:00Z"))
        XCTAssertTrue(fromDER.isP256)
        XCTAssertEqual(fromDER.publicKey, try opensslParts().point)

        let pem = "some preamble a CA prints\n" + PEM.encode([UInt8](Self.leafDER), label: "CERTIFICATE")
            + Self.otherPEM // a chain: the leaf is first
        XCTAssertEqual(try X509Certificate.parse(Data(pem.utf8)), fromDER)
    }

    func test_a_certificate_with_more_than_a_cn_and_a_generalized_time_is_read() throws {
        let other = try X509Certificate.parse(Data(Self.otherPEM.utf8))
        XCTAssertEqual(other.subjectCommonName, "strad-ios-other")
        XCTAssertEqual(other.notAfter, utc("2060-01-01T12:00:00Z"))
        XCTAssertTrue(other.isP256)
    }

    func test_an_rsa_certificate_is_read_and_is_not_p256() throws {
        let rsa = try X509Certificate.parse(Self.rsaDER)
        XCTAssertEqual(rsa.subjectCommonName, "rsa-leaf")
        XCTAssertFalse(rsa.isP256)
    }

    func test_garbage_is_not_a_certificate() {
        XCTAssertThrowsError(try X509Certificate.parse(Data("hello".utf8)))
        XCTAssertThrowsError(try X509Certificate.parse(Data([0x30, 0x82, 0xFF, 0xFF, 0x00])))
        XCTAssertThrowsError(try X509Certificate.parse(Self.opensslCSR), "a CSR is not a certificate")
        XCTAssertThrowsError(try X509Certificate.parse(Data("-----BEGIN CERTIFICATE-----\n!!!\n-----END CERTIFICATE-----".utf8)))
        var trailing = [UInt8](Self.leafDER)
        trailing.append(0)
        XCTAssertThrowsError(try X509Certificate(der: trailing))
    }

    // MARK: Pairing

    func test_a_certificate_pairs_only_with_the_key_it_was_issued_for() throws {
        let leaf = try X509Certificate.parse(Self.leafDER)
        let point = try opensslParts().point
        let now = utc("2027-01-01T00:00:00Z")
        XCTAssertNoThrow(try ClientCertificateEnrollment.check(leaf, publicKey: point, now: now))
        let other = try X509Certificate.parse(Data(Self.otherPEM.utf8))
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(other, publicKey: point, now: now)) {
            XCTAssertEqual($0 as? ClientCertificateError, .wrongKey)
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(try X509Certificate.parse(Self.rsaDER), publicKey: point, now: now)) {
            XCTAssertEqual($0 as? ClientCertificateError, .notP256)
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(leaf, publicKey: point, now: utc("2037-01-01T00:00:00Z"))) {
            XCTAssertEqual($0 as? ClientCertificateError, .expired(leaf.notAfter))
        }
    }

    func test_the_fixture_store_walks_none_then_awaiting_then_refuses_a_foreign_certificate() throws {
        let store = FixtureClientCertificateStore()
        XCTAssertEqual(store.state(), .none)
        XCTAssertThrowsError(try store.installCertificate(Self.leafDER)) { XCTAssertEqual($0 as? ClientCertificateError, .noKey) }
        let pem = try store.certificateRequest(commonName: "strad-ios-fixture")
        XCTAssertTrue(pem.contains("BEGIN CERTIFICATE REQUEST"))
        XCTAssertEqual(store.state(), .awaitingCertificate)
        XCTAssertThrowsError(try store.installCertificate(Self.leafDER)) { XCTAssertEqual($0 as? ClientCertificateError, .wrongKey) }
        store.remove()
        XCTAssertEqual(store.state(), .none)
    }

    // MARK: Where it is presented

    private func challenge(
        host: String, port: Int = 443, scheme: String = "https",
        method: String = ClientCertificatePresenter.clientCertificateMethod
    ) -> URLAuthenticationChallenge {
        let space = URLProtectionSpace(host: host, port: port, protocol: scheme, realm: nil, authenticationMethod: method)
        return URLAuthenticationChallenge(
            protectionSpace: space, proposedCredential: nil, previousFailureCount: 0,
            failureResponse: nil, error: nil, sender: NoSender()
        )
    }

    private final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        var count: Int { lock.withLock { n } }
        func bump() { lock.withLock { n += 1 } }
    }

    private func presenter(origin: String?, asked: Asked) -> ClientCertificatePresenter {
        ClientCertificatePresenter(scope: ClientCertificateScope(origin: origin.flatMap(ServerURL.parse))) {
            asked.bump()
            return URLCredential(user: "stand-in-for-the-identity", password: "", persistence: .none)
        }
    }

    func test_the_configured_zimmer_gets_the_certificate() {
        let asked = Asked()
        let presenter = presenter(origin: "https://zimmer.tadasant.com", asked: asked)
        let (disposition, credential) = presenter.answer(challenge(host: "zimmer.tadasant.com"))
        XCTAssertEqual(disposition, .useCredential)
        XCTAssertEqual(credential?.user, "stand-in-for-the-identity")
        XCTAssertEqual(presenter.answer(challenge(host: "ZIMMER.tadasant.com")).0, .useCredential, "host names are case-insensitive")
        XCTAssertEqual(asked.count, 2)
    }

    func test_every_other_host_gets_nothing_and_the_identity_is_never_even_read() {
        let asked = Asked()
        let presenter = presenter(origin: "https://zimmer.tadasant.com", asked: asked)
        let refused = [
            challenge(host: "strad.tadasant.com"),
            challenge(host: "evil.example"),
            challenge(host: "zimmer.tadasant.com.evil.example"),
            challenge(host: "evil-zimmer.tadasant.com"),
            challenge(host: "a.zimmer.tadasant.com"),
            challenge(host: "tadasant.com"),
            challenge(host: "zimmer.tadasant.com."),
            challenge(host: "zimmer.tadasant.com", port: 8443),
            challenge(host: "zimmer.tadasant.com", port: 80, scheme: "http"),
            challenge(host: "zimmer.tadasant.com", method: "NSURLAuthenticationMethodServerTrust"),
            challenge(host: "zimmer.tadasant.com", method: "NSURLAuthenticationMethodHTTPBasic"),
        ]
        for one in refused {
            let (disposition, credential) = presenter.answer(one)
            XCTAssertEqual(disposition, .performDefaultHandling, "\(one.protectionSpace)")
            XCTAssertNil(credential)
        }
        XCTAssertEqual(asked.count, 0)
    }

    func test_no_zimmer_address_presents_to_no_one_and_a_changed_address_moves_the_scope() {
        let asked = Asked()
        let presenter = presenter(origin: nil, asked: asked)
        XCTAssertEqual(presenter.answer(challenge(host: "zimmer.tadasant.com")).0, .performDefaultHandling)
        presenter.scope.set(origin: ServerURL.parse("https://zimmer.example.ts.net:8443"))
        XCTAssertEqual(presenter.answer(challenge(host: "zimmer.example.ts.net", port: 8443)).0, .useCredential)
        XCTAssertEqual(presenter.answer(challenge(host: "zimmer.example.ts.net")).0, .performDefaultHandling)
        XCTAssertEqual(presenter.answer(challenge(host: "zimmer.tadasant.com")).0, .performDefaultHandling)
    }

    #if canImport(Security)
    func test_the_spelled_out_method_is_the_sdk_constant() {
        XCTAssertEqual(ClientCertificatePresenter.clientCertificateMethod, NSURLAuthenticationMethodClientCertificate)
    }
    #endif

    func test_without_an_identity_the_challenge_goes_on_without_one() {
        let presenter = ClientCertificatePresenter(scope: ClientCertificateScope(origin: ServerURL.parse("https://zimmer.tadasant.com"))) { nil }
        let (disposition, credential) = presenter.answer(challenge(host: "zimmer.tadasant.com"))
        XCTAssertEqual(disposition, .performDefaultHandling)
        XCTAssertNil(credential)
    }

    func test_the_transport_delegate_answers_through_the_presenter() {
        let asked = Asked()
        let delegate = TransportDelegate(clientCertificate: presenter(origin: "https://zimmer.tadasant.com", asked: asked))
        let session = URLSession(configuration: .ephemeral)
        let task = session.dataTask(with: URL(string: "https://zimmer.tadasant.com/mcp")!)
        let answers = Answers()
        delegate.urlSession(session, task: task, didReceive: challenge(host: "zimmer.tadasant.com")) { answers.add($0, $1) }
        delegate.urlSession(session, task: task, didReceive: challenge(host: "strad.tadasant.com")) { answers.add($0, $1) }
        TransportDelegate(clientCertificate: nil).urlSession(session, task: task, didReceive: challenge(host: "zimmer.tadasant.com")) {
            answers.add($0, $1)
        }
        XCTAssertEqual(answers.all.map(\.0), [.useCredential, .performDefaultHandling, .performDefaultHandling])
        XCTAssertEqual(answers.all.map { $0.1 != nil }, [true, false, false])
        task.cancel()
        session.invalidateAndCancel()
    }

    private final class Answers: @unchecked Sendable {
        private let lock = NSLock()
        private var list: [(URLSession.AuthChallengeDisposition, URLCredential?)] = []
        var all: [(URLSession.AuthChallengeDisposition, URLCredential?)] { lock.withLock { list } }
        func add(_ d: URLSession.AuthChallengeDisposition, _ c: URLCredential?) { lock.withLock { list.append((d, c)) } }
    }

    // MARK: What the person is told

    func test_an_edge_refusal_names_the_certificate_state() {
        let now = utc("2027-01-01T00:00:00Z")
        let current = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(86_400), source: .secureEnclave)
        let expired = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(-1), source: .secureEnclave)
        XCTAssertNil(ClientCertificateEnrollment.explainRefusal(status: 500, state: .none, now: now))
        XCTAssertNil(ClientCertificateEnrollment.explainRefusal(status: 404, state: .none, now: now))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 302, state: .none, now: now)!.contains("none is installed"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 403, state: .awaitingCertificate, now: now)!.contains("none is installed"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 403, state: .installed(expired), now: now)!.contains("expired"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 403, state: .installed(current), now: now)!.contains("even with"))
    }

    // MARK: End to end, against OpenSSL

    /// Where OpenSSL is on the machine (Linux CI, a Mac), the whole enrolment runs against
    /// it: OpenSSL makes a P-256 key and signs for it the way the Secure Enclave would; the
    /// request this code builds must pass `openssl req -verify`; a CA signs it; and the
    /// certificate that comes back must pair with that key and no other.
    func test_enrolment_round_trips_through_a_real_ca() throws {
        guard let openssl = ["/usr/bin/openssl", "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl"]
            .first(where: { FileManager.default.isExecutableFile(atPath: $0) })
        else { throw XCTSkip("no openssl on this machine") }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("strad-csr-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        func path(_ name: String) -> String { dir.appendingPathComponent(name).path }
        func run(_ args: [String]) throws -> Data {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: openssl)
            process.arguments = args
            let out = Pipe()
            process.standardOutput = out
            process.standardError = Pipe()
            try process.run()
            let data = out.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { throw DERError("openssl \(args.joined(separator: " ")) failed") }
            return data
        }

        _ = try run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path("phone.key")])
        let spki = try run(["ec", "-in", path("phone.key"), "-pubout", "-outform", "DER"])
        let point = [UInt8](spki.suffix(65))
        let request = try CertificateSigningRequest(commonName: "strad-ios-roundtrip", publicKey: point)
        let pem = try request.pem { info in
            try Data(info).write(to: URL(fileURLWithPath: path("info.bin")))
            return [UInt8](try run(["dgst", "-sha256", "-sign", path("phone.key"), path("info.bin")]))
        }
        try Data(pem.utf8).write(to: URL(fileURLWithPath: path("phone.csr")))
        _ = try run(["req", "-in", path("phone.csr"), "-verify", "-noout"])
        let subject = String(decoding: try run(["req", "-in", path("phone.csr"), "-noout", "-subject"]), as: UTF8.self)
        XCTAssertTrue(subject.contains("CN") && subject.contains("strad-ios-roundtrip"), subject)

        _ = try run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path("ca.key")])
        _ = try run(["req", "-x509", "-new", "-key", path("ca.key"), "-subj", "/CN=roundtrip CA", "-days", "2", "-out", path("ca.pem")])
        _ = try run([
            "x509", "-req", "-in", path("phone.csr"), "-CA", path("ca.pem"), "-CAkey", path("ca.key"),
            "-set_serial", "1", "-days", "1", "-out", path("phone.pem"),
        ])
        let certificate = try X509Certificate.parse(try Data(contentsOf: URL(fileURLWithPath: path("phone.pem"))))
        XCTAssertEqual(certificate.subjectCommonName, "strad-ios-roundtrip")
        XCTAssertEqual(certificate.issuerCommonName, "roundtrip CA")
        XCTAssertNoThrow(try ClientCertificateEnrollment.check(certificate, publicKey: point))
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(certificate, publicKey: FixtureClientCertificateStore.publicKey))
    }
}

private final class NoSender: NSObject, URLAuthenticationChallengeSender {
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
    func cancel(_ challenge: URLAuthenticationChallenge) {}
    func performDefaultHandling(for challenge: URLAuthenticationChallenge) {}
    func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) {}
}
