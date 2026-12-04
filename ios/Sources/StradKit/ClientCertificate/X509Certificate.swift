import Foundation

/// What the app needs to know about a client certificate, read from its DER: who it names,
/// who signed it, when it is good for, and which public key it certifies.
///
/// Security.framework on iOS gives a certificate's subject summary and nothing about its
/// validity (`SecCertificateCopyValues` is macOS-only), and the settings row shows the
/// expiry. Reading the fields here also lets the app refuse, before anything is stored, a
/// certificate that was issued for some other key than this phone's.
///
/// This reads; it does not verify. Whether the CA is trusted is Cloudflare Access's call.
public struct X509Certificate: Equatable, Sendable {
    public let der: [UInt8]
    public let subjectCommonName: String?
    public let issuerCommonName: String?
    public let notBefore: Date
    public let notAfter: Date
    /// The `subjectPublicKey` bits: for an EC key, the X9.63 point.
    public let publicKey: [UInt8]
    /// The SubjectPublicKeyInfo algorithm and its parameter (the curve, for EC).
    public let publicKeyAlgorithm: String
    public let publicKeyParameter: String?

    /// A PEM file (the first CERTIFICATE block, which in a chain is the leaf) or raw DER.
    public static func parse(_ data: Data) throws -> X509Certificate {
        let bytes = [UInt8](data)
        if bytes.first == DER.Tag.sequence {
            return try X509Certificate(der: bytes)
        }
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .ascii) else {
            throw DERError("neither DER nor PEM text")
        }
        guard let der = PEM.decode(text, label: "CERTIFICATE") else {
            throw DERError("no -----BEGIN CERTIFICATE----- block")
        }
        return try X509Certificate(der: der)
    }

    public init(der: [UInt8]) throws {
        self.der = der
        let certificate = try DER.Reader.single(der)
        guard certificate.tag == DER.Tag.sequence else { throw DERError("a certificate is a SEQUENCE") }
        let top = try certificate.children()
        guard top.count == 3, top[0].tag == DER.Tag.sequence else { throw DERError("not an X.509 certificate") }
        var tbs = try top[0].children()
        // [0] EXPLICIT version, absent for v1.
        if tbs.first?.tag == DER.Tag.context(0) { tbs.removeFirst() }
        // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo, …
        guard tbs.count >= 6, tbs[0].tag == DER.Tag.integer else { throw DERError("truncated TBSCertificate") }
        let issuer = tbs[2], validity = tbs[3], subject = tbs[4], spki = tbs[5]
        let times = try validity.children()
        guard validity.tag == DER.Tag.sequence, times.count == 2 else { throw DERError("bad validity") }
        notBefore = try times[0].time()
        notAfter = try times[1].time()
        issuerCommonName = try Self.commonName(in: issuer)
        subjectCommonName = try Self.commonName(in: subject)

        let keyInfo = try spki.children()
        guard spki.tag == DER.Tag.sequence, keyInfo.count == 2, keyInfo[0].tag == DER.Tag.sequence else {
            throw DERError("bad SubjectPublicKeyInfo")
        }
        let algorithm = try keyInfo[0].children()
        guard let first = algorithm.first else { throw DERError("bad AlgorithmIdentifier") }
        publicKeyAlgorithm = try first.objectIdentifier()
        publicKeyParameter = algorithm.count > 1 && algorithm[1].tag == DER.Tag.objectIdentifier
            ? try algorithm[1].objectIdentifier() : nil
        publicKey = try keyInfo[1].bitStringBytes()
    }

    /// The first `CN` in a `Name`.
    static func commonName(in name: DER.Node) throws -> String? {
        guard name.tag == DER.Tag.sequence else { throw DERError("a Name is a SEQUENCE") }
        for rdn in try name.children() {
            for attribute in try rdn.children() {
                let pair = try attribute.children()
                if pair.count == 2, try pair[0].objectIdentifier() == OID.commonName {
                    return pair[1].string()
                }
            }
        }
        return nil
    }

    /// A P-256 key, which is the only kind the Secure Enclave holds and the only kind this
    /// app enrols.
    public var isP256: Bool { publicKeyAlgorithm == OID.ecPublicKey && publicKeyParameter == OID.prime256v1 }

    public func isValid(at date: Date) -> Bool { notBefore <= date && date <= notAfter }
}
