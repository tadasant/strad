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

    func test_the_request_refuses_a_name_the_ca_signer_would() throws {
        let point = FixtureClientCertificateStore.publicKey
        for bad in ["", "strad-ios-", "strad-ios-" + String(repeating: "a", count: 49), "strad-ios-Alex-iphone-202612",
                    "strad-ios-alex iphone", "strad-ios-alex_iphone", "other-alex-iphone-202612", "strad-ios-é"] {
            XCTAssertThrowsError(try CertificateSigningRequest(commonName: bad, publicKey: point), bad) {
                XCTAssertEqual($0 as? ClientCertificateError, .badCommonName(bad))
            }
        }
        XCTAssertNoThrow(try CertificateSigningRequest(commonName: "strad-ios-" + String(repeating: "a", count: 48), publicKey: point))
        XCTAssertNoThrow(try CertificateSigningRequest(commonName: "strad-ios-x", publicKey: point))
    }

    func test_a_signer_that_returns_anything_but_a_der_ecdsa_signature_makes_no_request() throws {
        let request = try CertificateSigningRequest(commonName: "strad-ios-x", publicKey: FixtureClientCertificateStore.publicKey)
        // A raw r || s, which is what the Secure Enclave's `…Message…RFC4754` algorithm returns.
        XCTAssertThrowsError(try request.der { _ in Array(repeating: 7, count: 64) })
    }

    // MARK: The common name

    func test_the_common_name_is_person_device_and_month() {
        let december = utc("2026-12-04T01:44:00Z")
        XCTAssertEqual(ClientCertificateProfile.commonName(person: "Alex", device: "iPhone 16 Pro", date: december), "strad-ios-alex-iphone-16-pro-202612")
        XCTAssertEqual(ClientCertificateProfile.commonName(person: " alex ", device: "Alex's iPhone", date: utc("2027-01-31T23:59:59Z")), "strad-ios-alex-alex-s-iphone-202701")
        // The month is UTC's, not the phone's.
        XCTAssertEqual(ClientCertificateProfile.commonName(person: "a", device: "b", date: utc("2026-11-30T23:30:00Z")), "strad-ios-a-b-202611")
        XCTAssertNil(ClientCertificateProfile.commonName(person: "", device: "iphone", date: december))
        XCTAssertNil(ClientCertificateProfile.commonName(person: "alex", device: " — ", date: december))
        XCTAssertEqual(ClientCertificateProfile.fold("Žemaitė’s phone"), "emait-s-phone")
    }

    func test_a_name_is_the_edges_label_behind_the_prefix() {
        XCTAssertTrue(ClientCertificateProfile.isValidCommonName("strad-ios-tadas-iphone-202612"))
        XCTAssertFalse(ClientCertificateProfile.isValidCommonName("strad-ios--tadas"), "a label starts with a letter or a digit")
        XCTAssertFalse(ClientCertificateProfile.isValidCommonName("strad-ios-"))
        XCTAssertFalse(ClientCertificateProfile.isValidCommonName("strad-ios-Tadas"))
        XCTAssertEqual(ClientCertificateProfile.label(of: "strad-ios-tadas-iphone-202612"), "tadas-iphone-202612")
    }

    func test_a_renewal_is_a_new_label_for_this_month() {
        let november = utc("2027-11-15T00:00:00Z")
        XCTAssertEqual(ClientCertificateProfile.renewalCommonName(of: "strad-ios-tadas-iphone-202612", date: november), "strad-ios-tadas-iphone-202711")
        // A name without a month gets one.
        XCTAssertEqual(ClientCertificateProfile.renewalCommonName(of: "strad-ios-tadas-iphone", date: november), "strad-ios-tadas-iphone-202711")
        // A long name is cut to fit, never past 48 after the prefix.
        let long = "strad-ios-" + String(repeating: "a", count: 41) + "-202612"
        let renewed = ClientCertificateProfile.renewalCommonName(of: long, date: november)!
        XCTAssertTrue(ClientCertificateProfile.isValidCommonName(renewed), renewed)
        XCTAssertTrue(renewed.hasSuffix("-202711"), renewed)
        XCTAssertNil(ClientCertificateProfile.renewalCommonName(of: "not-a-strad-name", date: november))
    }

    func test_a_long_person_and_device_are_cut_to_48_device_first() {
        let december = utc("2026-12-04T00:00:00Z")
        for (person, device) in [
            ("alex", String(repeating: "device-", count: 10)),
            (String(repeating: "person", count: 10), "iphone"),
            (String(repeating: "p", count: 60), String(repeating: "d", count: 60)),
        ] {
            let name = ClientCertificateProfile.commonName(person: person, device: device, date: december)!
            XCTAssertTrue(ClientCertificateProfile.isValidCommonName(name), name)
            XCTAssertTrue(name.hasSuffix("-202612"), name)
            XCTAssertFalse(name.contains("--"), name)
        }
        XCTAssertEqual(
            ClientCertificateProfile.commonName(person: "alex", device: String(repeating: "d", count: 60), date: december),
            "strad-ios-alex-" + String(repeating: "d", count: 36) + "-202612"
        )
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
        let name = "strad-ios-test"
        XCTAssertNoThrow(try ClientCertificateEnrollment.check(leaf, publicKey: point, commonName: name, now: now))
        let other = try X509Certificate.parse(Data(Self.otherPEM.utf8))
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(other, publicKey: point, commonName: name, now: now)) {
            XCTAssertEqual($0 as? ClientCertificateError, .wrongKey)
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(try X509Certificate.parse(Self.rsaDER), publicKey: point, commonName: name, now: now)) {
            XCTAssertEqual($0 as? ClientCertificateError, .notP256)
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(leaf, publicKey: point, commonName: "strad-ios-someone-else", now: now)) {
            XCTAssertEqual($0 as? ClientCertificateError, .wrongCommonName(expected: "strad-ios-someone-else", got: "strad-ios-test"))
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(leaf, publicKey: point, commonName: name, now: utc("2026-11-30T23:59:59Z"))) {
            XCTAssertEqual($0 as? ClientCertificateError, .notYetValid(leaf.notBefore))
        }
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(leaf, publicKey: point, commonName: name, now: utc("2037-01-01T00:00:00Z"))) {
            XCTAssertEqual($0 as? ClientCertificateError, .expired(leaf.notAfter))
        }
    }

    func test_the_renewal_warning_is_the_last_30_days() {
        let end = utc("2027-12-01T00:00:00Z")
        let installed = InstalledClientCertificate(commonName: nil, issuer: nil, notBefore: utc("2026-12-01T00:00:00Z"), notAfter: end, source: .secureEnclave)
        XCTAssertFalse(installed.expiresSoon(at: end.addingTimeInterval(-31 * 86_400)))
        XCTAssertTrue(installed.expiresSoon(at: end.addingTimeInterval(-30 * 86_400)))
        XCTAssertTrue(installed.expiresSoon(at: end))
        XCTAssertFalse(installed.expiresSoon(at: end.addingTimeInterval(1)), "past the end it is expired, not soon")
        XCTAssertTrue(installed.isExpired(at: end.addingTimeInterval(1)))
    }

    func test_the_record_round_trips_through_json() throws {
        let record = ClientCertificateRecord(
            pending: .init(keyID: "k2", commonName: "strad-ios-a-b-202612"),
            installed: .init(keyID: "k1", source: .secureEnclave, certificate: Self.leafDER)
        )
        let back = try JSONDecoder().decode(ClientCertificateRecord.self, from: JSONEncoder().encode(record))
        XCTAssertEqual(back, record)
        XCTAssertEqual(ClientCertificateRecord.keyTag("k2"), "com.tadasant.strad.zimmer-client-key.k2")
    }

    func test_the_fixture_store_walks_none_then_awaiting_then_refuses_a_foreign_certificate() throws {
        let store = FixtureClientCertificateStore()
        XCTAssertEqual(store.state(), .none)
        XCTAssertThrowsError(try store.installCertificate(Self.leafDER)) { XCTAssertEqual($0 as? ClientCertificateError, .noRequest) }
        let pem = try store.certificateRequest(commonName: "strad-ios-test")
        XCTAssertTrue(pem.contains("BEGIN CERTIFICATE REQUEST"))
        XCTAssertEqual(store.state(), ClientCertificateState(pendingCommonName: "strad-ios-test"))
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

    private func presenter(asked: Asked) -> ClientCertificatePresenter {
        ClientCertificatePresenter {
            asked.bump()
            return URLCredential(user: "stand-in-for-the-identity", password: "", persistence: .none)
        }
    }

    func test_zimmers_production_and_staging_hosts_get_the_certificate() {
        let asked = Asked()
        let presenter = presenter(asked: asked)
        let (disposition, credential) = presenter.answer(challenge(host: "zimmer.tadasant.com"))
        XCTAssertEqual(disposition, .useCredential)
        XCTAssertEqual(credential?.user, "stand-in-for-the-identity")
        for host in ["zimmer-edge.tadasant.com", "staging.zimmer.tadasant.com", "zimmer-staging-edge.tadasant.com", "ZIMMER.tadasant.com",
                     "zimmer-mcp.tadasant.com", "zimmer-staging-mcp.tadasant.com"] {
            XCTAssertEqual(presenter.answer(challenge(host: host)).0, .useCredential, host)
        }
        XCTAssertEqual(asked.count, 7)
        XCTAssertEqual(ClientCertificateProfile.hosts.count, 6, "a host added here is a decision: say so in the PR")
    }

    func test_every_other_host_gets_nothing_and_the_identity_is_never_even_read() {
        let asked = Asked()
        let presenter = presenter(asked: asked)
        let refused = [
            challenge(host: "strad.tadasant.com"),
            challenge(host: "evil.example"),
            challenge(host: "zimmer.tadasant.com.evil.example"),
            challenge(host: "evil-zimmer.tadasant.com"),
            challenge(host: "a.zimmer.tadasant.com"),
            challenge(host: "tadasant.com"),
            challenge(host: "zimmer.tadasant.com."),
            challenge(host: "zimmer.tadasant.com", port: 8443),
            challenge(host: "zimmer-app.example"),
            challenge(host: "zimmer.example.ts.net"),
            challenge(host: "edge.zimmer.tadasant.com"),
            challenge(host: "zimmer-mcp.tadasant.com.evil.example"),
            challenge(host: "zimmer-mcp.tadasant.com", port: 8443),
            challenge(host: "mcp.zimmer.tadasant.com"),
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

    func test_only_the_certificate_hosts_are_fronted_by_the_edge() {
        XCTAssertTrue(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "https://zimmer.tadasant.com/mcp?tool_groups=sessions")!))
        XCTAssertTrue(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "https://Staging.Zimmer.Tadasant.com/mcp")!))
        XCTAssertFalse(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "https://zimmer.example/mcp")!))
        XCTAssertFalse(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "http://zimmer.tadasant.com/mcp")!))
        XCTAssertFalse(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "https://zimmer.tadasant.com:8443/mcp")!))
    }

    func test_the_scope_is_exact_and_case_insensitive() {
        let scope = ClientCertificateScope(hosts: ["Zimmer.Example"])
        XCTAssertTrue(scope.admits(scheme: "HTTPS", host: "zimmer.example", port: 443))
        XCTAssertFalse(scope.admits(scheme: "https", host: "zimmer.example", port: 444))
        XCTAssertFalse(scope.admits(scheme: nil, host: "zimmer.example", port: 443))
        XCTAssertFalse(scope.admits(scheme: "https", host: "x.zimmer.example", port: 443))
    }

    #if canImport(Security)
    func test_the_spelled_out_method_is_the_sdk_constant() {
        XCTAssertEqual(ClientCertificatePresenter.clientCertificateMethod, NSURLAuthenticationMethodClientCertificate)
    }
    #endif

    func test_without_an_identity_the_challenge_goes_on_without_one() {
        let presenter = ClientCertificatePresenter { nil }
        let (disposition, credential) = presenter.answer(challenge(host: "zimmer.tadasant.com"))
        XCTAssertEqual(disposition, .performDefaultHandling)
        XCTAssertNil(credential)
    }

    func test_the_transport_delegate_answers_through_the_presenter() {
        let asked = Asked()
        let delegate = TransportDelegate(clientCertificate: presenter(asked: asked))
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

    func test_an_access_refusal_is_told_apart_from_zimmers_own_401() {
        let zimmer = #"Bearer error="invalid_token", resource_metadata="https://zimmer.tadasant.com/.well-known/oauth-protected-resource/mcp""#
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(status: 401, wwwAuthenticate: zimmer))
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(status: 401, wwwAuthenticate: nil))
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(status: 401, wwwAuthenticate: "Bearer realm=\"x\""))
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(status: 403, wwwAuthenticate: nil))
        XCTAssertFalse(
            ClientCertificateEnrollment.isEdgeRefusal(status: 403, wwwAuthenticate: #"Bearer error="insufficient_scope", scope="mcp""#),
            "Zimmer's own 403 is Zimmer's, and keeps its words"
        )
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(status: 302, wwwAuthenticate: nil))
        for status in [200, 202, 400, 404, 424, 429, 500] {
            XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(status: status, wwwAuthenticate: nil), "\(status)")
        }
    }

    func test_an_edge_refusal_names_the_certificate_state() {
        let now = utc("2027-01-01T00:00:00Z")
        let current = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(86_400), source: .secureEnclave)
        let expired = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(-1), source: .secureEnclave)
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 401, state: ClientCertificateState(pendingCommonName: "strad-ios-x"), now: now).contains("none is installed"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 401, state: .none, now: now).contains("connecting again will not help"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 403, state: ClientCertificateState(installed: expired), now: now).contains("expired"))
        XCTAssertTrue(ClientCertificateEnrollment.explainRefusal(status: 401, state: ClientCertificateState(installed: current), now: now).contains("even with"))
    }

    func test_with_edge_refusals_on_an_access_401_is_not_a_token_refresh() async throws {
        let refreshes = Asked()
        let edge = ScriptedTransport { _ in json(401, "{}") }
        let client = MCPHTTPClient(url: ZimmerConnection.endpoint(origin: URL(string: "https://zimmer.tadasant.com")!), transport: edge, edge: .access) { force in
            if force { refreshes.bump() }
            return "T"
        }
        do {
            _ = try await client.callTool(name: "quick_router", arguments: [:])
            XCTFail("an edge refusal is an error")
        } catch {
            XCTAssertEqual(error as? StradError, .edgeRefused(status: 401))
        }
        XCTAssertEqual(refreshes.count, 0, "Access's 401 says nothing about the token")
        XCTAssertEqual(edge.requests.count, 1)

        // Zimmer's own 401 still refreshes once, and a second one is "sign in again".
        let zimmer = ScriptedTransport { _ in
            HTTPResponse(statusCode: 401, headers: ["WWW-Authenticate": #"Bearer error="invalid_token", resource_metadata="https://z/.well-known/oauth-protected-resource""#])
        }
        let signedOut = MCPHTTPClient(url: URL(string: "https://zimmer.tadasant.com/mcp")!, transport: zimmer, edge: .access) { force in
            if force { refreshes.bump() }
            return "T"
        }
        do {
            _ = try await signedOut.callTool(name: "quick_router", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .unauthorized)
        }
        XCTAssertEqual(refreshes.count, 1)
    }

    // MARK: Zone-level mTLS: the WAF's 403 on Zimmer's /mcp host

    func test_the_edge_is_told_by_host() {
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://zimmer-mcp.tadasant.com/mcp?tool_groups=sessions")!), .zoneMTLS)
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://Zimmer-Staging-MCP.tadasant.com/mcp")!), .zoneMTLS)
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://zimmer.tadasant.com/mcp")!), .access)
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://zimmer-edge.tadasant.com/mcp")!), .access)
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://zimmer.example/mcp")!), ZimmerEdge.none)
        XCTAssertEqual(ClientCertificateEnrollment.edge(for: URL(string: "https://zimmer-mcp.tadasant.com:8443/mcp")!), ZimmerEdge.none)
        XCTAssertTrue(ClientCertificateEnrollment.isFrontedByEdge(URL(string: "https://zimmer-mcp.tadasant.com/mcp")!))
    }

    static let wafHTML = HTTPResponse(
        statusCode: 403,
        headers: ["cf-ray": "8f1a2b3c4d5e6f70-SJC", "server": "cloudflare", "content-type": "text/html; charset=UTF-8"],
        body: Data(#"<!DOCTYPE html><title>Attention Required! | Cloudflare</title><div id="cf-error-details"><h1>Sorry, you have been blocked</h1><span>Cloudflare Ray ID: 8f1a2b3c4d5e6f70</span></div>"#.utf8)
    )
    static let wafJSON = HTTPResponse(
        statusCode: 403,
        headers: ["cf-ray": "8f1a2b3c4d5e6f70-SJC", "server": "cloudflare", "content-type": "application/json"],
        body: Data(#"{"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1020/","title":"Error 1020: Access denied","status":403,"error_code":1020,"ray_id":"8f1a2b3c4d5e6f70","cloudflare_error":true}"#.utf8)
    )
    static let zimmer403 = HTTPResponse(
        statusCode: 403,
        headers: ["cf-ray": "8f1a2b3c4d5e6f70-SJC", "server": "cloudflare", "content-type": "application/json",
                  "WWW-Authenticate": #"Bearer error="insufficient_scope", scope="mcp""#],
        body: Data(#"{"error":{"message":"not in your grant"}}"#.utf8)
    )
    static let zimmer403NoChallenge = HTTPResponse(
        statusCode: 403,
        headers: ["cf-ray": "8f1a2b3c4d5e6f70-SJC", "content-type": "application/json; charset=utf-8"],
        body: Data(#"{"error":"forbidden"}"#.utf8)
    )

    func test_behind_zone_mtls_the_wafs_403_is_the_edges_and_zimmers_own_403_is_zimmers() {
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(Self.wafHTML, edge: .zoneMTLS))
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(Self.wafJSON, edge: .zoneMTLS))
        // The edge contract: an EMPTY 403 is Rails refusing a Host it does not list, a server
        // setting. Anything else with no Zimmer marker is the edge's.
        let unlisted = HTTPResponse(statusCode: 403, headers: ["cf-ray": "x", "server": "cloudflare"])
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(unlisted, edge: .zoneMTLS))
        XCTAssertTrue(ClientCertificateEnrollment.isUnlistedHostRefusal(unlisted))
        XCTAssertTrue(ClientCertificateEnrollment.isUnlistedHostRefusal(HTTPResponse(statusCode: 403, body: Data(" \n".utf8))))
        XCTAssertFalse(ClientCertificateEnrollment.isUnlistedHostRefusal(Self.wafHTML))
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(HTTPResponse(statusCode: 403, headers: ["cf-ray": "x"], body: Data("Forbidden".utf8)), edge: .zoneMTLS),
                      "a 403 with a body but no Zimmer marker is the edge's")
        XCTAssertTrue(ClientCertificateEnrollment.explainUnlistedHost("zimmer-mcp.tadasant.com").contains("not this phone's certificate"))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(Self.zimmer403, edge: .zoneMTLS), "cf-ray is on Zimmer's answers too")
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(Self.zimmer403NoChallenge, edge: .zoneMTLS))
        // Cloudflare's block body wins even if a challenge header somehow rides along.
        var blockedWithChallenge = Self.wafJSON
        blockedWithChallenge.headers["www-authenticate"] = "Bearer"
        XCTAssertTrue(ClientCertificateEnrollment.isEdgeRefusal(blockedWithChallenge, edge: .zoneMTLS))
        // The WAF refuses with a 403 and nothing else: a 401 or a redirect is never this edge's.
        let zimmer401 = HTTPResponse(statusCode: 401, headers: ["WWW-Authenticate": #"Bearer error="invalid_token", resource_metadata="https://zimmer.tadasant.com/.well-known/oauth-protected-resource/mcp""#])
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(zimmer401, edge: .zoneMTLS))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(HTTPResponse(statusCode: 401), edge: .zoneMTLS))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(HTTPResponse(statusCode: 302, headers: ["Location": "https://zimmer.tadasant.com/"]), edge: .zoneMTLS))
        // Rails refusing the Host (a missing or wrong rewrite at the edge) is Zimmer's, not the certificate's.
        let blockedHost = HTTPResponse(statusCode: 403, headers: ["cf-ray": "x", "content-type": "text/html"],
                                       body: Data("<h1>Blocked hosts: zimmer-mcp.tadasant.com</h1><p>To allow requests to these hosts, make sure they are valid hostnames".utf8))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(blockedHost, edge: .zoneMTLS))
        // Zimmer's JSON that merely quotes Cloudflare's words is still Zimmer's.
        let quoting = HTTPResponse(statusCode: 403, headers: ["content-type": "application/json"],
                                   body: Data(#"{"error":"Sorry, you have been blocked (Cloudflare Ray ID: x) was the prompt"}"#.utf8))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(quoting, edge: .zoneMTLS))
        for status in [200, 202, 400, 404, 424, 429, 500, 502] {
            XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(HTTPResponse(statusCode: status, headers: ["cf-ray": "x"]), edge: .zoneMTLS), "\(status)")
        }
        // With no edge, nothing is the edge's.
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(Self.wafHTML, edge: .none))
        XCTAssertFalse(ClientCertificateEnrollment.isEdgeRefusal(HTTPResponse(statusCode: 401), edge: .none))
    }

    func test_a_waf_refusal_names_the_enrolment_state_and_never_says_access() {
        let now = utc("2027-01-01T00:00:00Z")
        let current = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(86_400), source: .secureEnclave)
        let expired = InstalledClientCertificate(commonName: "strad-ios-x", issuer: nil, notBefore: now, notAfter: now.addingTimeInterval(-1), source: .secureEnclave)
        let none = ClientCertificateEnrollment.explainRefusal(status: 403, edge: .zoneMTLS, state: .none, now: now)
        let pending = ClientCertificateEnrollment.explainRefusal(status: 403, edge: .zoneMTLS, state: ClientCertificateState(pendingCommonName: "strad-ios-tadas-iphone-202612"), now: now)
        let old = ClientCertificateEnrollment.explainRefusal(status: 403, edge: .zoneMTLS, state: ClientCertificateState(installed: expired), now: now)
        let refused = ClientCertificateEnrollment.explainRefusal(status: 403, edge: .zoneMTLS, state: ClientCertificateState(installed: current), now: now)
        XCTAssertTrue(none.contains("none is installed"))
        XCTAssertTrue(pending.contains("not enrolled yet") && pending.contains("strad-ios-tadas-iphone-202612"))
        XCTAssertTrue(old.contains("expired"))
        XCTAssertTrue(refused.contains("not allowed") && refused.contains("revoked"))
        for text in [none, pending, old, refused] {
            XCTAssertTrue(text.contains("connecting again will not help"), text)
            XCTAssertFalse(text.contains("Access"), text)
        }
    }

    func test_behind_zone_mtls_only_an_empty_or_blocked_host_403_is_an_unlisted_host() async throws {
        let mcp = URL(string: "https://zimmer-mcp.tadasant.com/mcp")!
        for (response, expected) in [
            (HTTPResponse(statusCode: 403, headers: ["cf-ray": "x", "server": "cloudflare"]), StradError.hostNotAllowed(host: "zimmer-mcp.tadasant.com")),
            (HTTPResponse(statusCode: 403, headers: ["content-type": "text/html"], body: Data("<h1>Blocked hosts: zimmer-mcp.tadasant.com</h1>".utf8)),
             StradError.hostNotAllowed(host: "zimmer-mcp.tadasant.com")),
            // Zimmer's own JSON error is Zimmer's, with no message the client can read: never the host list.
            (Self.zimmer403NoChallenge, StradError.http(status: 403, message: nil)),
            // A Bearer challenge is a token problem, even on an empty body.
            (HTTPResponse(statusCode: 403, headers: ["WWW-Authenticate": #"Bearer error="insufficient_scope""#]), StradError.http(status: 403, message: nil)),
        ] {
            let client = MCPHTTPClient(url: mcp, transport: ScriptedTransport { _ in response }, edge: .zoneMTLS) { _ in "T" }
            do {
                _ = try await client.callTool(name: "quick_router", arguments: [:])
                XCTFail("a 403 is an error")
            } catch {
                XCTAssertEqual(error as? StradError, expected, "\(response.headers) \(String(decoding: response.body, as: UTF8.self))")
            }
        }
        // Off zone mTLS an empty 403 is just a 403.
        let plain = MCPHTTPClient(url: URL(string: "https://zimmer.example/mcp")!, transport: ScriptedTransport { _ in HTTPResponse(statusCode: 403) }) { _ in "T" }
        do {
            _ = try await plain.callTool(name: "quick_router", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .http(status: 403, message: nil))
        }
    }

    func test_behind_zone_mtls_a_waf_403_is_not_a_refresh_and_zimmers_401_still_is() async throws {
        let refreshes = Asked()
        for blocked in [Self.wafHTML, Self.wafJSON] {
            let edge = ScriptedTransport { _ in blocked }
            let client = MCPHTTPClient(url: URL(string: "https://zimmer-mcp.tadasant.com/mcp?tool_groups=sessions")!, transport: edge, edge: .zoneMTLS) { force in
                if force { refreshes.bump() }
                return "T"
            }
            do {
                _ = try await client.callTool(name: "quick_router", arguments: [:])
                XCTFail("a WAF refusal is an error")
            } catch {
                XCTAssertEqual(error as? StradError, .edgeRefused(status: 403))
            }
            XCTAssertEqual(edge.requests.count, 1)
        }
        XCTAssertEqual(refreshes.count, 0, "the WAF's 403 says nothing about the token")

        let zimmerOwn = MCPHTTPClient(url: URL(string: "https://zimmer-mcp.tadasant.com/mcp")!, transport: ScriptedTransport { _ in Self.zimmer403 }, edge: .zoneMTLS) { _ in "T" }
        do {
            _ = try await zimmerOwn.callTool(name: "quick_router", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .http(status: 403, message: "not in your grant"))
        }

        let signedOut = MCPHTTPClient(
            url: URL(string: "https://zimmer-mcp.tadasant.com/mcp")!,
            transport: ScriptedTransport { _ in
                HTTPResponse(statusCode: 401, headers: ["cf-ray": "x", "WWW-Authenticate": #"Bearer error="invalid_token", resource_metadata="https://zimmer.tadasant.com/.well-known/oauth-protected-resource/mcp""#])
            },
            edge: .zoneMTLS
        ) { force in
            if force { refreshes.bump() }
            return "T"
        }
        do {
            _ = try await signedOut.callTool(name: "quick_router", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .unauthorized)
        }
        XCTAssertEqual(refreshes.count, 1, "Zimmer's own 401 through the mTLS host refreshes once")
    }

    func test_with_edge_refusals_accesss_login_redirect_and_403_are_edge_and_zimmers_403_is_not() async throws {
        for (response, expected) in [
            (HTTPResponse(statusCode: 302, headers: ["Location": "https://example.cloudflareaccess.com/cdn-cgi/access/login"]), StradError.edgeRefused(status: 302)),
            (HTTPResponse(statusCode: 403, body: Data("Forbidden".utf8)), StradError.edgeRefused(status: 403)),
            (HTTPResponse(statusCode: 403, headers: ["WWW-Authenticate": #"Bearer error="insufficient_scope""#, "content-type": "application/json"],
                          body: Data(#"{"error":{"message":"not in your grant"}}"#.utf8)), StradError.http(status: 403, message: "not in your grant")),
        ] {
            let client = MCPHTTPClient(url: URL(string: "https://zimmer.tadasant.com/mcp")!, transport: ScriptedTransport { _ in response }, edge: .access) { _ in "T" }
            do {
                _ = try await client.callTool(name: "quick_router", arguments: [:])
                XCTFail("\(response.statusCode) is an error")
            } catch {
                XCTAssertEqual(error as? StradError, expected)
            }
        }
    }

    func test_without_edge_refusals_every_401_refreshes_as_before() async throws {
        let refreshes = Asked()
        let edge = ScriptedTransport { _ in json(401, "{}") }
        let client = MCPHTTPClient(url: URL(string: "https://zimmer.tadasant.com/mcp")!, transport: edge) { force in
            if force { refreshes.bump() }
            return "T"
        }
        do {
            _ = try await client.callTool(name: "quick_router", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .unauthorized)
        }
        XCTAssertEqual(refreshes.count, 1)
    }

    func test_the_transport_keeps_no_cookie_jar() {
        let configuration = URLSessionTransport.configuration(timeout: 60)
        XCTAssertNil(configuration.httpCookieStorage, "Access's CF_Authorization cookie must never be kept")
        XCTAssertFalse(configuration.httpShouldSetCookies)
        XCTAssertEqual(configuration.httpCookieAcceptPolicy, .never)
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
        XCTAssertNoThrow(try ClientCertificateEnrollment.check(certificate, publicKey: point, commonName: "strad-ios-roundtrip"))
        XCTAssertThrowsError(try ClientCertificateEnrollment.check(certificate, publicKey: FixtureClientCertificateStore.publicKey, commonName: "strad-ios-roundtrip"))

        // Cloudflare's managed CA signs the same CSR through its API: an RSA CA, a leaf with
        // clientAuth and its own extensions, handed back as JSON-escaped PEM that may come out
        // with CRLF line ends and the CA after the leaf. The app's checks never read the
        // issuer's algorithm, and the first CERTIFICATE block is the leaf.
        _ = try run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path("cf-ca.key"),
                     "-subj", "/C=US/O=CloudFlare, Inc./OU=www.cloudflare.com/CN=Managed CA 0123456789abcdef", "-days", "2", "-out", path("cf-ca.pem")])
        try Data("extendedKeyUsage=clientAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\n".utf8)
            .write(to: URL(fileURLWithPath: path("leaf.ext")))
        _ = try run([
            "x509", "-req", "-in", path("phone.csr"), "-CA", path("cf-ca.pem"), "-CAkey", path("cf-ca.key"),
            "-set_serial", "0x5a17c0ffee", "-days", "1", "-sha256", "-extfile", path("leaf.ext"), "-out", path("cf-leaf.pem"),
        ])
        let leaf = String(decoding: try Data(contentsOf: URL(fileURLWithPath: path("cf-leaf.pem"))), as: UTF8.self)
        let ca = String(decoding: try Data(contentsOf: URL(fileURLWithPath: path("cf-ca.pem"))), as: UTF8.self)
        let handedBack = (leaf + ca).replacingOccurrences(of: "\n", with: "\r\n")
        let managed = try X509Certificate.parse(Data(handedBack.utf8))
        XCTAssertEqual(managed.subjectCommonName, "strad-ios-roundtrip")
        XCTAssertEqual(managed.issuerCommonName, "Managed CA 0123456789abcdef")
        XCTAssertNoThrow(try ClientCertificateEnrollment.check(managed, publicKey: point, commonName: "strad-ios-roundtrip"))
    }
}

private final class NoSender: NSObject, URLAuthenticationChallengeSender {
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
    func cancel(_ challenge: URLAuthenticationChallenge) {}
    func performDefaultHandling(for challenge: URLAuthenticationChallenge) {}
    func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) {}
}
