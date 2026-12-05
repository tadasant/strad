import Foundation

/// The Zimmer button's connection: the app as an OAuth client of Zimmer's own authorization
/// server (the one in front of Zimmer's `/mcp`), and the one MCP endpoint it calls.
///
/// Zimmer is a second server the app signs in to, beside strad, with its own `AuthSession`
/// and its own Keychain item. Nothing about it is fixed in source: its address is a setting,
/// its endpoints are discovered (`OAuthDiscovery`), and its client is the one Zimmer builds
/// in for it, `strad-ios`, which is never registered: the Zimmer client always carries a
/// client id. A Zimmer without the built-in client stops at its own authorize page.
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

    /// `clientID` is a build's override (`ZIMMER_OAUTH_CLIENT_ID`); empty is the built-in id.
    public static func client(clientID: String = builtInClientID) -> OAuthClient {
        OAuthClient(
            name: "strad for iOS (Zimmer button)",
            redirectURI: redirectURI,
            // Zimmer ignores a requested scope (RFC 6749 §3.3) and the person picks the level
            // on its consent screen; `mcp` is what its discovery documents advertise.
            scope: "mcp",
            fixedClientID: clientID.isEmpty ? builtInClientID : clientID,
            noRegistrationMessage: "This Zimmer has no client for the strad app. It needs Zimmer's built-in strad-ios client.",
            redirectRefusedMessage: "Zimmer refused the app's callback, \(redirectURI). The strad app signs in as Zimmer's built-in strad-ios client, which this Zimmer does not have yet."
        )
    }

    /// `<origin>/mcp?tool_groups=sessions`. `origin` is where `/mcp` is served, which for
    /// Zimmer's own hosts is not Zimmer's address: see `route(origin:mcpOverride:)`.
    public static func endpoint(origin: URL) -> URL {
        var components = URLComponents(url: ServerURL.join(origin, "mcp"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "tool_groups", value: toolGroups)]
        return components.url!
    }

    /// Where each Zimmer call goes for the Zimmer at `origin` (Settings' address).
    ///
    /// `mcpOverride` is a build's `ZIMMER_MCP_BASE_URL`. It is honoured only for a Zimmer the
    /// certificate profile knows (`ClientCertificateProfile.zoneMTLSHosts`' keys), and only when
    /// it names a host on the certificate's list (`ClientCertificateProfile.hosts`), so a build
    /// setting can never send a Zimmer token to a host this file does not name. Any other
    /// override is ignored. Set it to Zimmer's own address to keep `/mcp` there (the Access
    /// path); leave it empty for the profile's zone-mTLS host.
    public static func route(origin: URL, mcpOverride: URL? = nil) -> ZimmerRoute {
        let host = origin.host?.lowercased() ?? ""
        let isKnownOrigin = origin.scheme?.lowercased() == "https" && (origin.port ?? 443) == 443
        guard isKnownOrigin, let mtlsHost = ClientCertificateProfile.zoneMTLSHosts[host] else {
            return ZimmerRoute(origin: origin, mcpOrigin: origin)
        }
        if let mcpOverride, ClientCertificateEnrollment.isFrontedByEdge(mcpOverride) {
            return ZimmerRoute(origin: origin, mcpOrigin: mcpOverride)
        }
        var components = URLComponents()
        components.scheme = "https"
        components.host = mtlsHost
        return ZimmerRoute(origin: origin, mcpOrigin: components.url!)
    }

    /// A Zimmer session's page.
    public static func sessionURL(origin: URL, id: Int) -> URL {
        ServerURL.join(origin, "sessions/\(id)")
    }
}

/// The split between Zimmer's address and the host its `/mcp` is POSTed to.
///
/// Everything OAuth stays on `origin`: discovery (RFC 9728's document is
/// `<origin>/.well-known/oauth-protected-resource/mcp`), the sign-in sheet, `/oauth/token`,
/// `/oauth/revoke`, the stored grant (`AuthSession.isSignedIn(to:)`) and the session links.
/// The token's resource stays `<origin>/mcp` as discovery declares it: the edge rewrites
/// `Host` to `origin`'s, so Zimmer checks the token against its own `/mcp`. Only the MCP
/// call itself, with that token, goes to `mcpOrigin`.
public struct ZimmerRoute: Equatable, Sendable {
    /// Zimmer's address: OAuth, the grant, the session pages.
    public let origin: URL
    /// Where `/mcp` is served. `origin` itself for any Zimmer without a zone-mTLS host.
    public let mcpOrigin: URL

    public init(origin: URL, mcpOrigin: URL) {
        self.origin = origin
        self.mcpOrigin = mcpOrigin
    }

    /// `<mcpOrigin>/mcp?tool_groups=sessions`.
    public var endpoint: URL { ZimmerConnection.endpoint(origin: mcpOrigin) }
    /// The edge in front of `endpoint`, which decides what a refusal from it looks like.
    public var edge: ZimmerEdge { ClientCertificateEnrollment.edge(for: endpoint) }
}

extension OAuthClient {
    public static func zimmer(clientID: String = ZimmerConnection.builtInClientID) -> OAuthClient {
        ZimmerConnection.client(clientID: clientID)
    }
}
