import Foundation

/// The Zimmer button's connection: the app as an OAuth client of Zimmer's own authorization
/// server (the one in front of Zimmer's `/mcp`), and the one MCP endpoint it calls.
///
/// Zimmer is a second server the app signs in to, beside strad, with its own `AuthSession`
/// and its own Keychain item. Nothing about it is fixed in source: its address is a setting,
/// its endpoints are discovered (`OAuthDiscovery`), and its client is the one Zimmer builds
/// in for it, `strad-ios`, which is never registered. `AuthSession` can still register a
/// client (strad's own sign-in does), so a Zimmer without the built-in client fails at
/// registration with `redirectRefusedMessage` rather than silently.
public enum ZimmerConnection {
    /// Not strad's `/oauth/callback`: a callback for one sign-in can never finish the other
    /// (`OAuthFlow.code(fromCallback:)` checks the path). The scheme is the app's one
    /// private-use scheme, and is not in `CFBundleURLTypes`.
    public static let redirectURI = "com.tadasant.strad:/zimmer/oauth/callback"

    /// The tool group the button's endpoint asks for: `sessions`, the group that serves the
    /// full `quick_router`. The boundary is the grant, not this: `strad-ios`'s token is
    /// quick-router-only (`zimmer:quick-router-only`), whatever the URL asks for.
    public static let toolGroups = "sessions"

    /// The client Zimmer builds in for this app (Zimmer's `OauthServer::QuickRouterApps`):
    /// its redirect is fixed to `redirectURI`, its grant reaches `quick_router` and nothing
    /// else, and it is never registered — Zimmer refuses a custom scheme from a registered
    /// client.
    public static let builtInClientID = "strad-ios"

    public static func client(fixedClientID: String? = builtInClientID) -> OAuthClient {
        OAuthClient(
            name: "strad for iOS (Zimmer button)",
            redirectURI: redirectURI,
            // Zimmer ignores a requested scope (RFC 6749 §3.3) and the person picks the level
            // on its consent screen; `mcp` is what its discovery documents advertise.
            scope: "mcp",
            fixedClientID: fixedClientID.flatMap { $0.isEmpty ? nil : $0 },
            noRegistrationMessage: "This Zimmer has no client for the strad app. It needs Zimmer's built-in strad-ios client.",
            redirectRefusedMessage: "Zimmer refused the app's callback, \(redirectURI). The strad app signs in as Zimmer's built-in strad-ios client, which this Zimmer does not have yet."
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
    public static func zimmer(fixedClientID: String? = ZimmerConnection.builtInClientID) -> OAuthClient {
        ZimmerConnection.client(fixedClientID: fixedClientID)
    }
}
