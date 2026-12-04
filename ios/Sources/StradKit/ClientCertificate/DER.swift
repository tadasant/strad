import Foundation

/// The few pieces of ASN.1 DER the client certificate needs: enough to WRITE a PKCS#10
/// certificate signing request and to READ an X.509 certificate's subject, validity and
/// public key. Nothing else, and nothing lenient: a definite length only, and a malformed
/// input is a `DERError`, never a guess.
///
/// Foundation-only, so every byte of it is tested on Linux. There is no dependency to lean
/// on (`Package.swift` takes none), and Security.framework builds no CSR.
public enum DER {
    public enum Tag {
        public static let integer: UInt8 = 0x02
        public static let bitString: UInt8 = 0x03
        public static let octetString: UInt8 = 0x04
        public static let null: UInt8 = 0x05
        public static let objectIdentifier: UInt8 = 0x06
        public static let utf8String: UInt8 = 0x0C
        public static let printableString: UInt8 = 0x13
        public static let teletexString: UInt8 = 0x14
        public static let ia5String: UInt8 = 0x16
        public static let utcTime: UInt8 = 0x17
        public static let generalizedTime: UInt8 = 0x18
        public static let sequence: UInt8 = 0x30
        public static let set: UInt8 = 0x31
        /// `[n]`, constructed, context-specific.
        public static func context(_ n: UInt8) -> UInt8 { 0xA0 | n }
    }

    // MARK: Writing

    public static func element(_ tag: UInt8, _ content: [UInt8]) -> [UInt8] {
        [tag] + length(content.count) + content
    }

    public static func sequence(_ parts: [UInt8]...) -> [UInt8] { element(Tag.sequence, parts.flatMap { $0 }) }
    public static func set(_ parts: [UInt8]...) -> [UInt8] { element(Tag.set, parts.flatMap { $0 }) }
    public static func utf8String(_ value: String) -> [UInt8] { element(Tag.utf8String, Array(value.utf8)) }
    /// A BIT STRING of whole bytes: no unused bits.
    public static func bitString(_ bytes: [UInt8]) -> [UInt8] { element(Tag.bitString, [0] + bytes) }

    /// A non-negative INTEGER small enough to be one byte (the CSR's version).
    public static func integer(_ value: UInt8) -> [UInt8] {
        value < 0x80 ? element(Tag.integer, [value]) : element(Tag.integer, [0, value])
    }

    /// `1.2.840.10045.2.1` → its DER.
    public static func objectIdentifier(_ dotted: String) -> [UInt8] {
        let arcs = dotted.split(separator: ".").compactMap { UInt64($0) }
        precondition(arcs.count >= 2 && arcs.count == dotted.split(separator: ".").count, "bad OID \(dotted)")
        var content = [UInt8(arcs[0] * 40 + arcs[1])]
        for arc in arcs.dropFirst(2) { content += base128(arc) }
        return element(Tag.objectIdentifier, content)
    }

    static func base128(_ value: UInt64) -> [UInt8] {
        var bytes = [UInt8(value & 0x7F)]
        var rest = value >> 7
        while rest > 0 {
            bytes.insert(UInt8(rest & 0x7F) | 0x80, at: 0)
            rest >>= 7
        }
        return bytes
    }

    static func length(_ count: Int) -> [UInt8] {
        if count < 0x80 { return [UInt8(count)] }
        var bytes: [UInt8] = []
        var rest = count
        while rest > 0 {
            bytes.insert(UInt8(rest & 0xFF), at: 0)
            rest >>= 8
        }
        return [0x80 | UInt8(bytes.count)] + bytes
    }

    // MARK: Reading

    /// One tag-length-value, and the bytes it spans.
    public struct Node: Sendable {
        public let tag: UInt8
        public let content: ArraySlice<UInt8>

        /// The children of a constructed node.
        public func children() throws -> [Node] {
            var reader = Reader(content)
            var out: [Node] = []
            while !reader.atEnd { out.append(try reader.next()) }
            return out
        }

        /// The dotted form of an OBJECT IDENTIFIER.
        public func objectIdentifier() throws -> String {
            guard tag == Tag.objectIdentifier, let first = content.first else { throw DERError("not an OID") }
            var arcs: [UInt64] = first >= 80 ? [2, UInt64(first) - 80] : [UInt64(first / 40), UInt64(first % 40)]
            var value: UInt64 = 0
            for byte in content.dropFirst() {
                guard value >> 57 == 0 else { throw DERError("OID arc too large") }
                value = (value << 7) | UInt64(byte & 0x7F)
                if byte & 0x80 == 0 {
                    arcs.append(value)
                    value = 0
                }
            }
            guard content.last.map({ $0 & 0x80 == 0 }) ?? false else { throw DERError("truncated OID") }
            return arcs.map(String.init).joined(separator: ".")
        }

        /// The bytes of a BIT STRING with no unused bits.
        public func bitStringBytes() throws -> [UInt8] {
            guard tag == Tag.bitString, content.first == 0 else { throw DERError("not a whole-byte BIT STRING") }
            return Array(content.dropFirst())
        }

        /// A directory string (UTF8, Printable, IA5, Teletex read as Latin-1).
        public func string() -> String? {
            switch tag {
            case Tag.utf8String, Tag.printableString, Tag.ia5String:
                return String(bytes: content, encoding: .utf8)
            case Tag.teletexString:
                return String(bytes: content, encoding: .isoLatin1)
            default:
                return nil
            }
        }

        /// A UTCTime or GeneralizedTime, which RFC 5280 requires in UTC with seconds.
        public func time() throws -> Date {
            guard let text = String(bytes: content, encoding: .ascii), text.hasSuffix("Z") else {
                throw DERError("time is not UTC")
            }
            var digits = String(text.dropLast())
            switch tag {
            case Tag.utcTime:
                guard digits.count == 12, let yy = Int(digits.prefix(2)) else { throw DERError("bad UTCTime") }
                // RFC 5280 §4.1.2.5.1: 50–99 are 19xx, 00–49 are 20xx.
                digits = (yy >= 50 ? "19" : "20") + digits
            case Tag.generalizedTime:
                guard digits.count == 14 else { throw DERError("bad GeneralizedTime") }
            default:
                throw DERError("not a time")
            }
            guard digits.allSatisfy(\.isASCII), digits.allSatisfy(\.isNumber) else { throw DERError("bad time digits") }
            let n = Array(digits)
            func field(_ from: Int, _ count: Int) -> Int { Int(String(n[from..<(from + count)]))! }
            var parts = DateComponents()
            parts.calendar = Calendar(identifier: .gregorian)
            parts.timeZone = TimeZone(identifier: "UTC")
            parts.year = field(0, 4)
            parts.month = field(4, 2)
            parts.day = field(6, 2)
            parts.hour = field(8, 2)
            parts.minute = field(10, 2)
            parts.second = field(12, 2)
            guard parts.isValidDate, let date = parts.date else { throw DERError("impossible date") }
            return date
        }
    }

    public struct Reader {
        private var bytes: ArraySlice<UInt8>

        public init(_ bytes: ArraySlice<UInt8>) { self.bytes = bytes }
        public init(_ bytes: [UInt8]) { self.bytes = bytes[...] }

        public var atEnd: Bool { bytes.isEmpty }

        public mutating func next() throws -> Node {
            guard let tag = bytes.first else { throw DERError("truncated: no tag") }
            guard tag & 0x1F != 0x1F else { throw DERError("multi-byte tags are not supported") }
            var rest = bytes.dropFirst()
            guard let first = rest.first else { throw DERError("truncated: no length") }
            rest = rest.dropFirst()
            var count = 0
            if first < 0x80 {
                count = Int(first)
            } else {
                let width = Int(first & 0x7F)
                guard width > 0 else { throw DERError("indefinite length is not DER") }
                guard width <= 4, rest.count >= width else { throw DERError("bad length") }
                for byte in rest.prefix(width) { count = (count << 8) | Int(byte) }
                rest = rest.dropFirst(width)
            }
            guard rest.count >= count else { throw DERError("truncated: \(count) bytes declared, \(rest.count) left") }
            let content = rest.prefix(count)
            bytes = rest.dropFirst(count)
            return Node(tag: tag, content: content)
        }

        /// The one node these bytes hold, and nothing after it.
        public static func single(_ bytes: [UInt8]) throws -> Node {
            var reader = Reader(bytes)
            let node = try reader.next()
            guard reader.atEnd else { throw DERError("trailing bytes after the element") }
            return node
        }
    }
}

public struct DERError: Error, Equatable, CustomStringConvertible, Sendable {
    public let description: String
    public init(_ description: String) { self.description = description }
}

/// The OIDs the client certificate speaks.
public enum OID {
    public static let commonName = "2.5.4.3"
    public static let ecPublicKey = "1.2.840.10045.2.1"
    public static let prime256v1 = "1.2.840.10045.3.1.7"
    public static let ecdsaWithSHA256 = "1.2.840.10045.4.3.2"
}

/// PEM armour: `-----BEGIN <label>-----`, base64 in 64-column lines, `-----END <label>-----`.
public enum PEM {
    public static func encode(_ der: [UInt8], label: String) -> String {
        let base64 = Data(der).base64EncodedString()
        var lines: [String] = []
        var index = base64.startIndex
        while index < base64.endIndex {
            let end = base64.index(index, offsetBy: 64, limitedBy: base64.endIndex) ?? base64.endIndex
            lines.append(String(base64[index..<end]))
            index = end
        }
        return "-----BEGIN \(label)-----\n" + lines.joined(separator: "\n") + "\n-----END \(label)-----\n"
    }

    /// The DER of the FIRST `label` block in `text`, which in a certificate chain is the
    /// leaf. Nil when there is none or its base64 does not decode.
    public static func decode(_ text: String, label: String) -> [UInt8]? {
        let begin = "-----BEGIN \(label)-----"
        let end = "-----END \(label)-----"
        guard let start = text.range(of: begin), let stop = text.range(of: end, range: start.upperBound..<text.endIndex) else {
            return nil
        }
        let body = text[start.upperBound..<stop.lowerBound].filter { !$0.isWhitespace }
        return Data(base64Encoded: String(body)).map { [UInt8]($0) }
    }
}
