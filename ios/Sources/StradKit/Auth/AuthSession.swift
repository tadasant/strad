import Foundation

/// Where the signed-in state lives between launches. The app's is the Keychain
/// (`StradPlatform.KeychainTokenStore`); tests use memory.
public protocol TokenStore: Sendable {
    func load() -> StoredSignIn?
    func save(_ signIn: StoredSignIn?)
}

/// A sign-in, as persisted: the server, the registration it was made under, the tokens,
/// and the endpoints it was made against. A sign-in stored before `server` existed was
/// always strad's, at strad's fixed paths.
public struct StoredSignIn: Codable, Hashable, Sendable {
    public var origin: URL
    public var clientID: String
    public var tokens: OAuthTokens
    public var server: OAuthServer?

    public init(origin: URL, clientID: String, tokens: OAuthTokens, server: OAuthServer? = nil) {
        self.origin = origin
        self.clientID = clientID
        self.tokens = tokens
        self.server = server
    }

    public var resolvedServer: OAuthServer { server ?? .strad(origin: origin) }
}

public final class InMemoryTokenStore: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var value: StoredSignIn?
    public init(_ value: StoredSignIn? = nil) { self.value = value }
    public func load() -> StoredSignIn? { lock.withLock { value } }
    public func save(_ signIn: StoredSignIn?) { lock.withLock { value = signIn } }
}

/// Where the sign-in sheet runs. The app's is `ASWebAuthenticationSession`; tests script it.
public typealias SignInPresenter = @Sendable (_ authorizeURL: URL) async throws -> URL

/// How a sign-in finds the authorization server for an origin. strad's is at fixed paths;
/// Zimmer's is discovered (`OAuthDiscovery.discover`).
public typealias OAuthServerLocator = @Sendable (_ origin: URL, _ transport: HTTPTransport) async throws -> OAuthServer

/// The one owner of the access token: registers, signs in, hands the token out, refreshes
/// it before it expires, and forgets it when the server says the grant is gone.
///
/// An actor, so two requests that both find the token stale make one refresh between them
/// rather than two. The shape is the Zimmer app's `AuthSession`. One per server the app
/// signs in to: strad (the default), and Zimmer for the Zimmer button.
public actor AuthSession {
    private let store: TokenStore
    private let transport: HTTPTransport
    private let client: OAuthClient
    private let locate: OAuthServerLocator
    private let now: @Sendable () -> Date
    private var current: StoredSignIn?
    private var refreshing: Task<OAuthTokens, Error>?
    private var generation = 0

    public init(
        store: TokenStore,
        transport: HTTPTransport,
        client: OAuthClient = .strad,
        locate: @escaping OAuthServerLocator = { origin, _ in .strad(origin: origin) },
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.store = store
        self.transport = transport
        self.client = client
        self.locate = locate
        self.now = now
        self.current = store.load()
    }

    public var signIn: StoredSignIn? { reloadIfEmpty() }

    /// Signed in to THIS gateway. A sign-in for another origin (the address was changed in
    /// Settings) is not one.
    public func isSignedIn(to origin: URL) -> Bool {
        reloadIfEmpty()?.origin == origin
    }

    /// A Keychain read can fail before the phone's first unlock; that must not stand as
    /// "signed out" for the rest of the process.
    private func reloadIfEmpty() -> StoredSignIn? {
        if current == nil { current = store.load() }
        return current
    }

    /// The whole sign-in: find the server, register, run the sheet, trade the code.
    ///
    /// It registers afresh every time rather than reusing the last registration. A strad
    /// client id is a sealed record that costs nothing to mint and is voided wholesale by
    /// rotating `STRAD_OAUTH_KEY`; a stale one would show only as an error page inside the
    /// sheet, and reusing it would show that page on every attempt. A client with a
    /// `fixedClientID` (a native client the server has built in) skips registering.
    public func signIn(origin: URL, present: SignInPresenter) async throws {
        let server = try await locate(origin, transport)
        let clientID: String
        if let fixed = client.fixedClientID, !fixed.isEmpty {
            clientID = fixed
        } else if let registration = OAuthFlow.registrationRequest(server: server, client: client) {
            clientID = try OAuthFlow.clientID(fromRegistration: try await send(registration), client: client)
        } else {
            throw StradError.signIn(client.noRegistrationMessage)
        }
        let flow = OAuthFlow(server: server, client: client, clientID: clientID)
        let callback = try await present(flow.authorizeURL)
        let code = try flow.code(fromCallback: callback)
        let tokens = try await exchange(flow.tokenRequest(code: code))
        generation += 1
        refreshing = nil
        current = StoredSignIn(origin: origin, clientID: clientID, tokens: tokens, server: server)
        store.save(current)
    }

    /// A valid access token, refreshed first if it is about to expire.
    public func accessToken() async throws -> String {
        guard let signIn = reloadIfEmpty() else { throw StradError.unauthorized }
        if !signIn.tokens.needsRefresh(at: now()) { return signIn.tokens.accessToken }
        return try await refresh().accessToken
    }

    /// Refresh now — after a 401 on a token the clock still thought was good.
    @discardableResult
    public func refresh() async throws -> OAuthTokens {
        if let refreshing {
            // Joined a refresh already under way. If a sign-out or a new sign-in landed while
            // waiting, its answer belongs to the sign-in that is gone.
            let joined = generation
            let tokens = try await refreshing.value
            guard generation == joined else { throw StradError.unauthorized }
            return tokens
        }
        guard let signIn = reloadIfEmpty() else { throw StradError.unauthorized }
        guard let refreshToken = signIn.tokens.refreshToken else {
            signOutLocally()
            throw StradError.unauthorized
        }
        let request = OAuthFlow.refreshRequest(server: signIn.resolvedServer, clientID: signIn.clientID, refreshToken: refreshToken)
        let task = Task { try await self.exchange(request) }
        let started = generation
        refreshing = task
        defer { if generation == started { refreshing = nil } }
        do {
            var tokens = try await task.value
            // Signed out or in again while this was in flight: the answer belongs to a
            // sign-in that is gone. Compared in memory, never by reading the Keychain back:
            // a read that fails, or a write that failed earlier, would otherwise throw away
            // a refresh token strad has already rotated, and the next refresh would replay
            // the old one.
            guard generation == started, current == signIn else { throw StradError.unauthorized }
            // A refresh response that rotates nothing keeps the refresh token it was given.
            if tokens.refreshToken == nil { tokens.refreshToken = refreshToken }
            current = StoredSignIn(origin: signIn.origin, clientID: signIn.clientID, tokens: tokens, server: signIn.server)
            store.save(current)
            return tokens
        } catch StradError.unauthorized {
            if generation == started, current == signIn { signOutLocally() }
            throw StradError.unauthorized
        }
    }

    /// Revoke the grant at the server (best effort) and forget it here.
    public func signOut() async {
        if let signIn = reloadIfEmpty() {
            let token = signIn.tokens.refreshToken ?? signIn.tokens.accessToken
            if let revoke = OAuthFlow.revokeRequest(server: signIn.resolvedServer, clientID: signIn.clientID, token: token) {
                _ = try? await transport.send(revoke)
            }
        }
        signOutLocally()
    }

    public func signOutLocally() {
        generation += 1
        refreshing?.cancel()
        refreshing = nil
        current = nil
        store.save(nil)
    }

    private func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        do {
            return try await transport.send(request)
        } catch let error as StradError {
            throw error
        } catch {
            throw StradError.transport(error.localizedDescription)
        }
    }

    private func exchange(_ request: HTTPRequest) async throws -> OAuthTokens {
        let response = try await send(request)
        switch response.statusCode {
        case 200..<300:
            return try OAuthTokens.decode(response.body, now: now())
        case 400, 401:
            // `invalid_grant` is the grant being gone (revoked, replayed, expired) and
            // `invalid_client` a registration strad no longer recognises. Nothing to do for
            // either but sign in again. Any other answer says nothing about the grant.
            let body = try? JSONDecoder().decode(OAuthErrorBody.self, from: response.body)
            if body?.error == "invalid_grant" || body?.error == "invalid_client" { throw StradError.unauthorized }
            throw StradError.http(status: response.statusCode, message: body?.error_description ?? body?.error)
        default:
            throw StradError.http(status: response.statusCode, message: nil)
        }
    }
}
