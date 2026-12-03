import Foundation

/// The app's own links: `strad://app/<slug>` opens that app, `strad://console[/<path>]`
/// opens the console (at `<path>`, default its start page), and `strad://tile/<id>` opens a
/// home-screen tile by id. Home-screen quick actions and the "Open strad app" Shortcut go
/// through the same parse, so there is one set of rules for "what may a link open".
///
/// `strad:` is registered in `Info.plist` for these links only. The sign-in callback is a
/// different scheme (`com.tadasant.strad:`, `OAuthFlow.callbackScheme`) and is never routed
/// here: `ASWebAuthenticationSession` hands it straight back to the sheet that asked.
public enum StradLink: Hashable, Sendable {
    case app(slug: String)
    case console(path: String)
    case tile(id: String)

    public static let scheme = "strad"

    public init?(url: URL) {
        guard url.scheme?.lowercased() == Self.scheme,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return nil }
        let host = components.host?.lowercased() ?? ""
        let rest = components.path.split(separator: "/").map(String.init)
        switch host {
        case "app":
            guard rest.count == 1, Tile.isValidSlug(rest[0]) else { return nil }
            self = .app(slug: rest[0])
        case "console":
            let path = "/" + rest.joined(separator: "/")
            let query = components.percentEncodedQuery.map { "?\($0)" } ?? ""
            self = .console(path: rest.isEmpty ? Tile.consoleStartPath : path + query)
        case "tile":
            guard rest.count == 1, !rest[0].isEmpty else { return nil }
            self = .tile(id: rest[0])
        default:
            return nil
        }
    }

    public var url: URL {
        switch self {
        case let .app(slug): return URL(string: "strad://app/\(slug)")!
        case let .console(path): return URL(string: "strad://console\(path)") ?? URL(string: "strad://console")!
        case let .tile(id):
            let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? id
            return URL(string: "strad://tile/\(encoded)")!
        }
    }

    /// The tile this link means on `screen`. An app link for a slug that is not on the home
    /// screen still opens it, as a tile that is not saved — a link is a way to open an
    /// app, not to edit the home screen.
    public func tile(on screen: HomeScreen) -> Tile? {
        switch self {
        case let .app(slug): return screen.tile(slug: slug) ?? .app(slug)
        case let .console(path): return .console(path: path)
        case let .tile(id): return screen.tile(id: id)
        }
    }
}
