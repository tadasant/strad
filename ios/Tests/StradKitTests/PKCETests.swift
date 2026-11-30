import XCTest
@testable import StradKit

final class PKCETests: XCTestCase {
    func test_the_RFC_7636_appendix_B_vector() {
        XCTAssertEqual(
            PKCEPair.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        )
    }

    func test_the_FIPS_abc_vector() {
        let hex = SHA256Digest.hash(Array("abc".utf8)).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    func test_a_generated_verifier_has_the_shape_strad_accepts() {
        let pair = PKCEPair.generate()
        XCTAssertEqual(pair.verifier.count, 43)
        XCTAssertNil(pair.verifier.rangeOfCharacter(from: CharacterSet(charactersIn: "+/=")))
        XCTAssertEqual(pair.challenge, PKCEPair.challenge(for: pair.verifier))
        XCTAssertNotEqual(PKCEPair.generate().verifier, pair.verifier)
    }
}
