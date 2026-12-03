import Foundation

/// Finding an MCP server's authorization server the way the MCP authorization spec has a
/// client do it: the protected resource's metadata (RFC 9728) names the authorization
/// server, and that server's metadata (RFC 8414) names its endpoints.
///
/// strad's own server is at fixed paths (`OAuthServer.strad(origin:)`) and is not
/// discovered. Zimmer's is: its `/mcp` publishes
/// `/.well-known/oauth-protected-resource/mcp`, whose `authorization_servers` is the
/// issuer, whose `/.well-known/oauth-authorization-server` lists `/oauth/authorize`,
/// `/oauth/token` and `/oauth/revoke` (and `/oauth/register`, which the Zimmer button does
/// not use: it signs in as Zimmer's built-in `strad-ios`).
///
/// Everything it returns is https. A document that names a plaintext endpoint, an issuer
/// that is not the one asked for (RFC 8414 §3.3), or no S256 is refused: the token and the
/// PKCE verifier travel to whatever these name.
public enum OAuthDiscovery {
    /// The protected resource's metadata URL for an MCP endpoint at `<origin>/mcp`
    /// (RFC 9728 §3.1: the well-known segment goes between the origin and the path).
    public static func protectedResourceURL(origin: URL) -> URL {
        ServerURL.join(origin, ".well-known/oauth-protected-resource/mcp")
    }

    /// RFC 8414 §3.1: the well-known segment goes between the issuer's origin and its path.
    public static func authorizationServerURL(issuer: URL) -> URL {
        guard var components = URLComponents(url: issuer, resolvingAgainstBaseURL: false) else { return issuer }
        let path = components.percentEncodedPath
        components.percentEncodedPath = "/.well-known/oauth-authorization-server" + (path == "/" ? "" : path)
        components.query = nil
        components.fragment = nil
        return components.url ?? issuer
    }

    /// Discover the authorization server for the MCP endpoint at `<origin>/mcp`.
    public static func discover(origin: URL, transport: HTTPTransport) async throws -> OAuthServer {
        var issuer = origin
        var resource = OAuthFlow.resource(for: origin)

        let prm = try await get(protectedResourceURL(origin: origin), transport: transport)
        if prm.statusCode == 200 {
            guard let doc = JSONValue.parse(prm.body) else { throw StradError.decoding("protected resource metadata") }
            if let named = doc["authorization_servers"]?.arrayValue?.first?.stringValue {
                guard let url = httpsURL(named) else {
                    throw StradError.signIn("\(origin.host ?? "The server") names an authorization server that is not https.")
                }
                issuer = url
            }
            if let declared = doc["resource"]?.stringValue {
                // The resource must be this server's /mcp: a document naming another host's is
                // asking for a token bound to somebody else.
                guard ServerURL.origin(of: URL(string: declared)) == ServerURL.origin(of: origin) else {
                    throw StradError.signIn("\(origin.host ?? "The server") describes a different server's /mcp.")
                }
                resource = declared
            }
        } else if prm.statusCode != 404 {
            throw StradError.http(status: prm.statusCode, message: "reading \(protectedResourceURL(origin: origin).path)")
        }

        let asm = try await get(authorizationServerURL(issuer: issuer), transport: transport)
        guard asm.statusCode == 200 else {
            if asm.statusCode == 404 {
                throw StradError.signIn("\(issuer.host ?? "The server") publishes no OAuth sign-in for apps.")
            }
            throw StradError.http(status: asm.statusCode, message: "reading the authorization server's metadata")
        }
        guard let doc = JSONValue.parse(asm.body) else { throw StradError.decoding("authorization server metadata") }
        guard let declaredIssuer = doc["issuer"]?.stringValue.flatMap(httpsURL),
              sameIssuer(declaredIssuer.absoluteString, issuer.absoluteString)
        else {
            throw StradError.signIn("The authorization server's metadata names a different issuer.")
        }
        if let methods = doc["code_challenge_methods_supported"]?.arrayValue?.compactMap(\.stringValue), !methods.contains("S256") {
            throw StradError.signIn("The authorization server does not support PKCE with S256.")
        }
        guard let authorize = doc["authorization_endpoint"]?.stringValue.flatMap(httpsURL),
              let token = doc["token_endpoint"]?.stringValue.flatMap(httpsURL)
        else {
            throw StradError.signIn("The authorization server's metadata has no https authorize or token endpoint.")
        }
        // Optional endpoints: one that is present but not https is dropped, never used.
        let registration = doc["registration_endpoint"]?.stringValue.flatMap(httpsURL)
        let revocation = doc["revocation_endpoint"]?.stringValue.flatMap(httpsURL)
        return OAuthServer(
            issuer: declaredIssuer,
            authorizationEndpoint: authorize,
            tokenEndpoint: token,
            registrationEndpoint: registration,
            revocationEndpoint: revocation,
            resource: resource
        )
    }

    /// RFC 8414 §3.3 and RFC 9207: the issuer is compared as a string, origin AND path. One
    /// trailing slash is not a difference.
    public static func sameIssuer(_ a: String, _ b: String) -> Bool {
        func trim(_ s: String) -> String { s.hasSuffix("/") ? String(s.dropLast()) : s }
        return trim(a) == trim(b)
    }

    static func httpsURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw), url.scheme?.lowercased() == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.fragment == nil
        else { return nil }
        return url
    }

    private static func get(_ url: URL, transport: HTTPTransport) async throws -> HTTPResponse {
        do {
            return try await transport.send(HTTPRequest(url: url, method: "GET", headers: ["Accept": "application/json"]))
        } catch let error as StradError {
            throw error
        } catch {
            throw StradError.transport(error.localizedDescription)
        }
    }
}
