import Foundation

/// One thing on the home screen, and what tapping it opens.
///
/// Three kinds, because there are three ways strad shows a person something, and each
/// opens differently:
///
/// - **`app(slug:)`** — an MCP App a strad server ships (a tool with
///   `_meta.ui.resourceUri`). The app renders it itself, natively, as an MCP Apps host over
///   `/mcp` with the signed-in OAuth token (`AppHost`). Adding one is the slug and nothing
///   else: the page, its tools and its title all come from the server.
/// - **`console(path:)`** — a page of the strad console on the configured gateway, a
///   Google-signed-in web UI rather than an MCP App, opened in the system browser view.
/// - **`link(url:)`** — any other https page, opened the same way.
///
/// A tile is DATA, kept on the device (`HomeStore`) and edited on the phone, so a new app
/// is a tap in the editor rather than a new build. The on-disk form is a flat object with
/// a `type` key (`{"type":"app","slug":"…"}`), versioned by `HomeScreen.version`.
public struct Tile: Codable, Hashable, Identifiable, Sendable {
    public enum Kind: Hashable, Sendable {
        case app(slug: String)
        case console(path: String)
        case link(url: URL)
    }

    public var id: String
    public var title: String
    public var kind: Kind
    /// An SF Symbol name. Optional; each kind has a default (`symbolName`).
    public var symbol: String?

    public init(id: String = UUID().uuidString, title: String, kind: Kind, symbol: String? = nil) {
        self.id = id
        self.title = title
        self.kind = kind
        self.symbol = symbol
    }

    public static func app(_ slug: String, title: String? = nil) -> Tile {
        Tile(id: "app:\(slug)", title: title ?? slug, kind: .app(slug: slug))
    }

    public static func console(path: String = Tile.consoleStartPath, title: String = "strad console") -> Tile {
        Tile(id: "console:\(path)", title: title, kind: .console(path: path))
    }

    /// Where the console tile opens: the console's own PWA `start_url`
    /// (`src/ui/pwa.ts`), the page a home-screen icon for the console lands on.
    public static let consoleStartPath = "/connectors"

    public var slug: String? {
        if case let .app(slug) = kind { return slug }
        return nil
    }

    public var symbolName: String {
        if let symbol, !symbol.isEmpty { return symbol }
        switch kind {
        case .app: return "square.grid.2x2"
        case .console: return "slider.horizontal.3"
        case .link: return "safari"
        }
    }

    /// The web address this tile corresponds to on `base`: the console page, the link, or
    /// the console's own `/apps/<slug>` host for an app (the fallback a person can open
    /// in the browser when the native host cannot reach the app).
    public func webURL(base: URL?) -> URL? {
        switch kind {
        case let .link(url):
            return url
        case let .console(path):
            guard let base else { return nil }
            return Self.resolve(path: path, on: base)
        case let .app(slug):
            guard let base, let encoded = Tile.pathSegment(slug) else { return nil }
            return ServerURL.join(base, "apps/\(encoded)")
        }
    }

    static func resolve(path: String, on base: URL) -> URL? {
        guard path.hasPrefix("/"), !path.hasPrefix("//") else { return nil }
        let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        var url = ServerURL.join(base, String(parts[0]))
        if parts.count == 2, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.percentEncodedQuery = String(parts[1])
            url = components.url ?? url
        }
        // A bare "/" joins to the origin with an empty path; say "/" explicitly.
        if path == "/", var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.path = "/"
            url = components.url ?? url
        }
        return url
    }

    /// A slug as strad accepts one (`SLUG` in `src/config/schema.ts`): lowercase letters,
    /// digits and hyphens. Anything else is refused before it reaches a URL.
    public static func isValidSlug(_ slug: String) -> Bool {
        guard !slug.isEmpty, slug.count <= 64 else { return false }
        return slug.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
            && slug.first != "-"
    }

    static func pathSegment(_ slug: String) -> String? {
        isValidSlug(slug) ? slug : nil
    }

    // MARK: Coding — a flat object with a `type` key.

    private enum CodingKeys: String, CodingKey { case id, title, type, slug, path, url, symbol }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        symbol = try c.decodeIfPresent(String.self, forKey: .symbol)
        switch try c.decode(String.self, forKey: .type) {
        case "app":
            let slug = try c.decode(String.self, forKey: .slug)
            guard Tile.isValidSlug(slug) else {
                throw DecodingError.dataCorruptedError(forKey: .slug, in: c, debugDescription: "not a strad slug")
            }
            kind = .app(slug: slug)
        case "console":
            kind = .console(path: try c.decodeIfPresent(String.self, forKey: .path) ?? Tile.consoleStartPath)
        case "link":
            let url = try c.decode(URL.self, forKey: .url)
            guard url.scheme?.lowercased() == "https" else {
                throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "links are https only")
            }
            kind = .link(url: url)
        case let other:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown tile type \(other)")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(symbol, forKey: .symbol)
        switch kind {
        case let .app(slug):
            try c.encode("app", forKey: .type)
            try c.encode(slug, forKey: .slug)
        case let .console(path):
            try c.encode("console", forKey: .type)
            try c.encode(path, forKey: .path)
        case let .link(url):
            try c.encode("link", forKey: .type)
            try c.encode(url, forKey: .url)
        }
    }
}
