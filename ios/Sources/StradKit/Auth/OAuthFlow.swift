import Foundation

/// Signing the app in to strad, through strad's own OAuth 2.1 authorization server — the
/// one in front of `/mcp` (`src/auth/mcp-oauth/`, docs: Authentication → `/mcp` OAuth 2.1).
///
/// The phone is a PUBLIC client that REGISTERS ITSELF (RFC 7591): `POST /oauth/register`
/// with one redirect URI, the private-use scheme `com.tadasant.strad:/oauth/callback`
/// (RFC 8252 §7.1). The `client_id` strad answers with is a sealed record of that
/// registration, kept beside the tokens; strad has no client table, so there is nothing to
/// pre-register and no operator step.
///
/// It then opens `/oauth/authorize` in the system sign-in sheet (`ASWebAuthenticationSession`
/// — a real browser, so Google's sign-in works there, which it refuses to do inside an
/// embedded web view). strad sends the sheet to Google, enforces the Workspace domain, and
/// shows its consent screen, which names the app and warns that the code goes to an app on
/// the device. Approving sends the sheet to `com.tadasant.strad:/oauth/callback?code=…`,
/// and the app trades that sixty-second code, with the PKCE verifier only it holds, for an
/// access token and a refresh token.
///
/// This type is the protocol half and does no I/O of its own; `AuthSession` sends what it
/// builds, and the sheet is the app's.
public struct OAuthFlow: Sendable {
    public static let callbackScheme = "com.tadasant.strad"
    public static let redirectURI = "com.tadasant.strad:/oauth/callback"
    public static let clientName = "strad for iOS"
    /// The whole of the client's ceiling: the consent screen lists every slug it reaches,
    /// ticked, and the human unticks what the phone should not reach. `mcp` rather than one
    /// `slug:` per tile so that adding an app on the phone needs no second consent, and so
    /// the app picker can list the apps the grant reaches.
    public static let scope = "mcp"

    public let origin: URL
    public let clientID: String
    public let pkce: PKCEPair
    public let state: String

    public init(origin: URL, clientID: String, pkce: PKCEPair = .generate(), state: String = PKCEPair.randomState()) {
        self.origin = origin
        self.clientID = clientID
        self.pkce = pkce
        self.state = state
    }

    /// The RFC 8707 resource every strad token is bound to: `/mcp` on the origin, with no
    /// query (`?servers=` is a selection hint, never part of the audience).
    public static func resource(for origin: URL) -> String {
        ServerURL.join(origin, "mcp").absoluteString
    }

    /// The registration request.
    public static func registrationRequest(origin: URL) -> HTTPRequest {
        let body: [String: Any] = [
            "client_name": clientName,
            "redirect_uris": [redirectURI],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        ]
        return HTTPRequest(
            url: ServerURL.join(origin, "oauth/register"),
            method: "POST",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        )
    }

    /// The `client_id` from a registration response.
    public static func clientID(fromRegistration response: HTTPResponse) throws -> String {
        guard (200..<300).contains(response.statusCode) else {
            let body = try? JSONDecoder().decode(OAuthErrorBody.self, from: response.body)
            if response.statusCode == 404 {
                throw StradError.signIn("This strad does not run its own sign-in for apps (auth.mcpOAuth is off, or dynamic registration is).")
            }
            throw StradError.http(status: response.statusCode, message: body?.error_description ?? body?.error)
        }
        struct Wire: Decodable { let client_id: String }
        guard let wire = try? JSONDecoder().decode(Wire.self, from: response.body), !wire.client_id.isEmpty else {
            throw StradError.decoding("registration response")
        }
        return wire.client_id
    }

    /// The URL to open in the sign-in sheet.
    public var authorizeURL: URL {
        var components = URLComponents(url: ServerURL.join(origin, "oauth/authorize"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: Self.redirectURI),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "resource", value: Self.resource(for: origin)),
            URLQueryItem(name: "scope", value: Self.scope),
        ]
        // `+` is a space to a form decoder; the sealed client id is base64url and never has
        // one, but a value that did must not change meaning on the way.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url!
    }

    /// The code from the callback the sheet returned, after checking it is ours: the scheme,
    /// `state`, and — strad always sends it (RFC 9207) — `iss`, which must be the origin this
    /// sign-in started at.
    public func code(fromCallback url: URL) throws -> String {
        guard url.scheme?.lowercased() == Self.callbackScheme,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { throw StradError.signIn("Sign-in came back to the wrong place.") }
        let query = Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })

        guard query["state"] == state else {
            throw StradError.signIn("Sign-in came back for a different request. Try again.")
        }
        if let error = query["error"] {
            throw StradError.signIn(error == "access_denied" ? "Sign-in was declined." : (query["error_description"] ?? error))
        }
        guard let issuer = query["iss"], ServerURL.origin(of: URL(string: issuer)) == ServerURL.origin(of: origin) else {
            throw StradError.signIn("Sign-in came back from a different server.")
        }
        guard let code = query["code"], !code.isEmpty else {
            throw StradError.signIn("Sign-in came back without a code.")
        }
        return code
    }

    public func tokenRequest(code: String) -> HTTPRequest {
        Self.formRequest(origin: origin, path: "oauth/token", fields: [
            "grant_type": "authorization_code",
            "client_id": clientID,
            "code": code,
            "code_verifier": pkce.verifier,
            "redirect_uri": Self.redirectURI,
            "resource": Self.resource(for: origin),
        ])
    }

    public static func refreshRequest(origin: URL, clientID: String, refreshToken: String) -> HTTPRequest {
        formRequest(origin: origin, path: "oauth/token", fields: [
            "grant_type": "refresh_token",
            "client_id": clientID,
            "refresh_token": refreshToken,
            "resource": resource(for: origin),
        ])
    }

    public static func revokeRequest(origin: URL, clientID: String, token: String) -> HTTPRequest {
        formRequest(origin: origin, path: "oauth/revoke", fields: ["client_id": clientID, "token": token])
    }

    static func formRequest(origin: URL, path: String, fields: [String: String]) -> HTTPRequest {
        // RFC 3986 unreserved, ASCII only.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let body = fields.keys.sorted().map { key in
            "\(key)=\(fields[key]!.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")"
        }.joined(separator: "&")
        return HTTPRequest(
            url: ServerURL.join(origin, path),
            method: "POST",
            headers: ["Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"],
            body: Data(body.utf8)
        )
    }
}

/// What the token endpoint returns.
public struct OAuthTokens: Codable, Hashable, Sendable {
    public var accessToken: String
    public var refreshToken: String?
    public var expiresAt: Date

    public init(accessToken: String, refreshToken: String?, expiresAt: Date) {
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
    }

    struct Wire: Decodable {
        let access_token: String
        let refresh_token: String?
        let expires_in: Int?
    }

    static func decode(_ body: Data, now: Date) throws -> OAuthTokens {
        guard let wire = try? JSONDecoder().decode(Wire.self, from: body) else {
            throw StradError.decoding("token response")
        }
        return OAuthTokens(
            accessToken: wire.access_token,
            refreshToken: wire.refresh_token,
            expiresAt: now.addingTimeInterval(TimeInterval(wire.expires_in ?? 3600))
        )
    }

    /// Refresh this far ahead of expiry, so a request in flight does not race it.
    public func needsRefresh(at now: Date) -> Bool {
        now.addingTimeInterval(60) >= expiresAt
    }
}

/// The OAuth error body (RFC 6749 §5.2).
struct OAuthErrorBody: Decodable {
    let error: String
    let error_description: String?
}
