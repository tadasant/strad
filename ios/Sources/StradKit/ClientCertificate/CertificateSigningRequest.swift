import Foundation

/// A PKCS#10 certificate signing request (RFC 2986) for one P-256 public key, with a subject
/// of one common name and no attributes: exactly what a private CA needs to sign the phone's
/// client certificate, and nothing it would have to strip.
///
/// The private key never comes here. The request is built around the PUBLIC key (the X9.63
/// uncompressed point `SecKeyCopyExternalRepresentation` gives for a Secure Enclave key), and
/// the to-be-signed bytes go to a `sign` closure, which on the phone is the Secure Enclave
/// (`SecKeyCreateSignature`, `.ecdsaSignatureMessageX962SHA256`, which hashes with SHA-256
/// and returns the DER `ECDSA-Sig-Value` this format carries).
public struct CertificateSigningRequest: Sendable {
    public let commonName: String
    /// `04 || X || Y`, 65 bytes.
    public let publicKey: [UInt8]

    public init(commonName: String, publicKey: [UInt8]) throws {
        guard publicKey.count == 65, publicKey.first == 0x04 else {
            throw DERError("the public key is not an uncompressed P-256 point (65 bytes, 0x04 first)")
        }
        guard !commonName.isEmpty, commonName.utf8.count <= ClientCertificateProfile.maxCommonNameLength else {
            throw DERError("the common name must be 1 to \(ClientCertificateProfile.maxCommonNameLength) bytes")
        }
        self.commonName = commonName
        self.publicKey = publicKey
    }

    /// `SubjectPublicKeyInfo` for an EC key on P-256.
    public static func subjectPublicKeyInfo(_ point: [UInt8]) -> [UInt8] {
        DER.sequence(
            DER.sequence(DER.objectIdentifier(OID.ecPublicKey), DER.objectIdentifier(OID.prime256v1)),
            DER.bitString(point)
        )
    }

    /// `Name` with one RDN, `CN=<commonName>`, as a UTF8String (what OpenSSL writes by default).
    public static func name(commonName: String) -> [UInt8] {
        DER.sequence(DER.set(DER.sequence(DER.objectIdentifier(OID.commonName), DER.utf8String(commonName))))
    }

    /// `CertificationRequestInfo`: the bytes that are signed.
    public var info: [UInt8] {
        DER.sequence(
            DER.integer(0),
            Self.name(commonName: commonName),
            Self.subjectPublicKeyInfo(publicKey),
            DER.element(DER.Tag.context(0), [])
        )
    }

    /// The whole request, DER. `sign` gets `info` and returns a DER `ECDSA-Sig-Value` over its
    /// SHA-256.
    public func der(sign: (_ info: [UInt8]) throws -> [UInt8]) throws -> [UInt8] {
        let tbs = info
        let signature = try sign(tbs)
        // A DER ECDSA-Sig-Value is a SEQUENCE of two INTEGERs. Anything else (a raw r||s, an
        // error page) would make a request no CA accepts; say so here instead.
        let node = try DER.Reader.single(signature)
        guard node.tag == DER.Tag.sequence, try node.children().map(\.tag) == [DER.Tag.integer, DER.Tag.integer] else {
            throw DERError("the signature is not a DER ECDSA-Sig-Value")
        }
        return DER.sequence(tbs, DER.sequence(DER.objectIdentifier(OID.ecdsaWithSHA256)), DER.bitString(signature))
    }

    public func pem(sign: (_ info: [UInt8]) throws -> [UInt8]) throws -> String {
        PEM.encode(try der(sign: sign), label: "CERTIFICATE REQUEST")
    }
}
