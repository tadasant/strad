import Foundation

/// The Zimmer button's connection: the app as an OAuth client of Zimmer's own authorization
/// server (the one in front of Zimmer's `/mcp`), and the one MCP endpoint it calls.
///
/// Zimmer is a second server the app signs in to, beside strad, with its own `AuthSession`
/// and its own Keychain item. Nothing about it is fixed in source: its address is a setting,
/// its endpoints are discovered (`OAuthDiscovery`), and its client id is registered on
/// every sign-in unless the build names one Zimmer has built in (`fixedClientID`).
public enum ZimmerConnection {
    /// Not strad's `/oauth/callback`: a callback for one sign-in can never finish the other
    /// (`OAuthFlow.code(fromCallback:)` checks the path). The scheme is the app's one
    /// private-use scheme, and is not in `CFBundleURLTypes`.
    public static let redirectURI = "com.tadasant.strad:/zimmer/oauth/callback"

    /// The tool group the button's endpoint asks for. `sessions` is the narrowest group that
    /// serves the full `quick_router` (the `live_mode` composite serves a prompt-only one).
    /// It is an affordance, not a boundary: a Zimmer OAuth token opens all of `/mcp`, and
    /// the URL is the client's to choose. Scoping the GRANT is Zimmer's to add.
    public static let toolGroups = "sessions"

    public static func client(fixedClientID: String? = nil) -> OAuthClient {
        OAuthClient(
            name: "strad for iOS (Zimmer button)",
            redirectURI: redirectURI,
            // Zimmer ignores a requested scope (RFC 6749 §3.3) and the person picks the level
            // on its consent screen; `mcp` is what its discovery documents advertise.
            scope: "mcp",
            fixedClientID: fixedClientID.flatMap { $0.isEmpty ? nil : $0 },
            noRegistrationMessage: "This Zimmer does not let apps register themselves. Set its built-in client id for the strad app, or turn on registration.",
            redirectRefusedMessage: "Zimmer refused the app's callback, \(redirectURI). It has to accept that native-app redirect before the strad app can connect."
        )
    }

    /// `<origin>/mcp?tool_groups=sessions`.
    public static func endpoint(origin: URL) -> URL {
        var components = URLComponents(url: ServerURL.join(origin, "mcp"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "tool_groups", value: toolGroups)]
        return components.url!
    }

    /// A Zimmer session's page.
    public static func sessionURL(origin: URL, id: Int) -> URL {
        ServerURL.join(origin, "sessions/\(id)")
    }
}

extension OAuthClient {
    public static func zimmer(fixedClientID: String? = nil) -> OAuthClient {
        ZimmerConnection.client(fixedClientID: fixedClientID)
    }
}
