import Foundation

/// Signing the app in to strad, through strad's own OAuth 2.1 authorization server — the
/// one in front of `/mcp` (`src/auth/mcp-oauth/`, docs: Authentication → `/mcp` OAuth 2.1).
///
/// The phone is a PUBLIC client that REGISTERS ITSELF (RFC 7591): `POST /oauth/register`
/// with one redirect URI, the private-use scheme `com.tadasant.strad:/oauth/callback`
/// (RFC 8252 §7.1). The `client_id` strad answers with is a sealed record of that
/// registration, kept beside the tokens; strad has no client table, so there is nothing to
/// pre-register and no operator step. A strad that has switched registration off answers
/// `404 registration_disabled`, and the app then signs in as the pre-registered public client
/// `strad-ios` instead, which that strad's operator lists with this redirect URI.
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
    /// The scheme of every callback the app takes, strad's and Zimmer's alike. The two are
    /// told apart by path (`OAuthClient.redirectURI`).
    public static let callbackScheme = "com.tadasant.strad"

    public let server: OAuthServer
    public let client: OAuthClient
    public let clientID: String
    public let pkce: PKCEPair
    public let state: String

    public init(server: OAuthServer, client: OAuthClient, clientID: String, pkce: PKCEPair = .generate(), state: String = PKCEPair.randomState()) {
        self.server = server
        self.client = client
        self.clientID = clientID
        self.pkce = pkce
        self.state = state
    }

    /// The RFC 8707 resource every strad token is bound to: `/mcp` on the origin, with no
    /// query (`?servers=` is a selection hint, never part of the audience).
    public static func resource(for origin: URL) -> String {
        ServerURL.join(origin, "mcp").absoluteString
    }

    /// The registration request (RFC 7591), or nil where the server runs none.
    public static func registrationRequest(server: OAuthServer, client: OAuthClient) -> HTTPRequest? {
        guard let endpoint = server.registrationEndpoint else { return nil }
        let body: [String: Any] = [
            "client_name": client.name,
            "redirect_uris": [client.redirectURI],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        ]
        return HTTPRequest(
            url: endpoint,
            method: "POST",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        )
    }

    /// The `client_id` from a registration response.
    public static func clientID(fromRegistration response: HTTPResponse, client: OAuthClient) throws -> String {
        guard (200..<300).contains(response.statusCode) else {
            let body = try? JSONDecoder().decode(OAuthErrorBody.self, from: response.body)
            // strad runs its OAuth server with registration switched off
            // (`auth.mcpOAuth.dynamicRegistration: false`): the app is then one of the
            // operator's pre-registered clients, under its fixed id.
            if response.statusCode == 404, body?.error == "registration_disabled",
               let fixed = client.preRegisteredClientID, !fixed.isEmpty {
                return fixed
            }
            if response.statusCode == 404 {
                throw StradError.signIn(client.noRegistrationMessage)
            }
            if body?.error == "invalid_redirect_uri" || body?.error == "invalid_client_metadata" {
                throw StradError.signIn(client.redirectRefusedMessage + (body?.error_description.map { " (\($0))" } ?? ""))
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
        var components = URLComponents(url: server.authorizationEndpoint, resolvingAgainstBaseURL: false)!
        components.queryItems = (components.queryItems ?? []) + [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: client.redirectURI),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "resource", value: server.resource),
            URLQueryItem(name: "scope", value: client.scope),
        ]
        // `+` is a space to a form decoder; the sealed client id is base64url and never has
        // one, but a value that did must not change meaning on the way.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url!
    }

    /// The code from the callback the sheet returned, after checking it is ours: the scheme
    /// and path of THIS client's redirect, `state`, and `iss` (RFC 9207, which both strad
    /// and Zimmer always send), which must be the issuer this sign-in started at.
    public func code(fromCallback url: URL) throws -> String {
        guard url.scheme?.lowercased() == Self.callbackScheme,
              url.path == client.redirectPath,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { throw StradError.signIn("Sign-in came back to the wrong place.") }
        let query = Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })

        guard query["state"] == state else {
            throw StradError.signIn("Sign-in came back for a different request. Try again.")
        }
        if let error = query["error"] {
            throw StradError.signIn(error == "access_denied" ? "Sign-in was declined." : (query["error_description"] ?? error))
        }
        guard let issuer = query["iss"], OAuthDiscovery.sameIssuer(issuer, server.issuer.absoluteString) else {
            throw StradError.signIn("Sign-in came back from a different server.")
        }
        guard let code = query["code"], !code.isEmpty else {
            throw StradError.signIn("Sign-in came back without a code.")
        }
        return code
    }

    public func tokenRequest(code: String) -> HTTPRequest {
        Self.formRequest(url: server.tokenEndpoint, fields: [
            "grant_type": "authorization_code",
            "client_id": clientID,
            "code": code,
            "code_verifier": pkce.verifier,
            "redirect_uri": client.redirectURI,
            "resource": server.resource,
        ])
    }

    public static func refreshRequest(server: OAuthServer, clientID: String, refreshToken: String) -> HTTPRequest {
        formRequest(url: server.tokenEndpoint, fields: [
            "grant_type": "refresh_token",
            "client_id": clientID,
            "refresh_token": refreshToken,
            "resource": server.resource,
        ])
    }

    /// RFC 7009, or nil where the server publishes no revocation endpoint.
    public static func revokeRequest(server: OAuthServer, clientID: String, token: String) -> HTTPRequest? {
        guard let endpoint = server.revocationEndpoint else { return nil }
        return formRequest(url: endpoint, fields: ["client_id": clientID, "token": token])
    }

    static func formRequest(url: URL, fields: [String: String]) -> HTTPRequest {
        // RFC 3986 unreserved, ASCII only.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let body = fields.keys.sorted().map { key in
            "\(key)=\(fields[key]!.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")"
        }.joined(separator: "&")
        return HTTPRequest(
            url: url,
            method: "POST",
            headers: ["Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"],
            body: Data(body.utf8)
        )
    }
}

/// Who the app is, to one authorization server: the name it registers under, its redirect,
/// the scope it asks for, and what to say when the server will not have it.
public struct OAuthClient: Hashable, Sendable {
    public var name: String
    /// `com.tadasant.strad:<path>` — a private-use scheme (RFC 8252 §7.1), never in
    /// `CFBundleURLTypes`: `ASWebAuthenticationSession` hands the callback straight back.
    public var redirectURI: String
    public var scope: String
    /// A client id to use INSTEAD of registering, always (Zimmer's built-in `strad-ios`).
    /// Nil registers afresh on every sign-in.
    public var fixedClientID: String?
    /// A client id to fall back to only when registering is answered
    /// `404 registration_disabled` — the id an operator pre-registers the app under.
    /// Registering stays the first choice, so a server that still registers is
    /// unaffected; nil means no fallback.
    public var preRegisteredClientID: String?
    public var noRegistrationMessage: String
    public var redirectRefusedMessage: String

    public init(name: String, redirectURI: String, scope: String, fixedClientID: String? = nil, preRegisteredClientID: String? = nil, noRegistrationMessage: String, redirectRefusedMessage: String) {
        self.name = name
        self.redirectURI = redirectURI
        self.scope = scope
        self.fixedClientID = fixedClientID
        self.preRegisteredClientID = preRegisteredClientID
        self.noRegistrationMessage = noRegistrationMessage
        self.redirectRefusedMessage = redirectRefusedMessage
    }

    var redirectPath: String {
        URL(string: redirectURI)?.path ?? ""
    }

    /// The app, to strad's own authorization server.
    public static let strad = OAuthClient(
        name: "strad for iOS",
        redirectURI: "com.tadasant.strad:/oauth/callback",
        // The whole of the client's ceiling: the consent screen lists every slug it reaches,
        // ticked, and the human unticks what the phone should not reach. `mcp` rather than one
        // `slug:` per tile so that adding an app on the phone needs no second consent, and so
        // the app picker can list the apps the grant reaches.
        scope: "mcp",
        // A strad that has closed registration lists the app under this id, with exactly
        // this redirect URI (`auth.mcpOAuth.clients[]` with `redirectUris`).
        preRegisteredClientID: "strad-ios",
        noRegistrationMessage: "This strad does not run its own sign-in for apps (auth.mcpOAuth is off, or dynamic registration is off and the app is not listed).",
        redirectRefusedMessage: "This strad refused the app's sign-in callback."
    )
}

/// The endpoints of one authorization server, and the resource its tokens are bound to.
/// strad's are fixed paths on the gateway (`strad(origin:)`); Zimmer's are discovered
/// (`OAuthDiscovery`). Kept with the tokens, so a refresh and a sign-out reach the server
/// the sign-in did.
public struct OAuthServer: Codable, Hashable, Sendable {
    public var issuer: URL
    public var authorizationEndpoint: URL
    public var tokenEndpoint: URL
    public var registrationEndpoint: URL?
    public var revocationEndpoint: URL?
    public var resource: String

    public init(issuer: URL, authorizationEndpoint: URL, tokenEndpoint: URL, registrationEndpoint: URL?, revocationEndpoint: URL?, resource: String) {
        self.issuer = issuer
        self.authorizationEndpoint = authorizationEndpoint
        self.tokenEndpoint = tokenEndpoint
        self.registrationEndpoint = registrationEndpoint
        self.revocationEndpoint = revocationEndpoint
        self.resource = resource
    }

    /// strad's server: `src/auth/mcp-oauth/`, at fixed paths on the gateway's origin.
    public static func strad(origin: URL) -> OAuthServer {
        OAuthServer(
            issuer: origin,
            authorizationEndpoint: ServerURL.join(origin, "oauth/authorize"),
            tokenEndpoint: ServerURL.join(origin, "oauth/token"),
            registrationEndpoint: ServerURL.join(origin, "oauth/register"),
            revocationEndpoint: ServerURL.join(origin, "oauth/revoke"),
            resource: OAuthFlow.resource(for: origin)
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
