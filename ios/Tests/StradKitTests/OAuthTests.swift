import XCTest
@testable import StradKit

final class OAuthFlowTests: XCTestCase {
    let flow = OAuthFlow(server: .strad(origin: origin), client: .strad, clientID: "sealed.client-id_1", pkce: PKCEPair(verifier: "v", challenge: "c"), state: "st")

    func test_registration_asks_for_one_private_use_redirect_as_a_public_client() throws {
        let request = try XCTUnwrap(OAuthFlow.registrationRequest(server: .strad(origin: origin), client: .strad))
        XCTAssertEqual(request.url.absoluteString, "https://strad.example.com/oauth/register")
        let body = try XCTUnwrap(JSONValue.parse(request.body ?? Data()))
        XCTAssertEqual(body["redirect_uris"], .array([.string("com.tadasant.strad:/oauth/callback")]))
        XCTAssertEqual(body["token_endpoint_auth_method"], .string("none"))
        XCTAssertEqual(body["client_name"], .string("strad for iOS"))
    }

    func test_a_registration_answer_and_a_strad_that_runs_no_oauth() throws {
        XCTAssertEqual(try OAuthFlow.clientID(fromRegistration: json(201, #"{"client_id":"abc"}"#), client: .strad), "abc")
        XCTAssertThrowsError(try OAuthFlow.clientID(fromRegistration: json(404, "{}"), client: .strad)) { error in
            XCTAssertTrue("\(error)".contains("auth.mcpOAuth"))
        }
        // Registration switched off: the pre-registered id, and only for that answer.
        XCTAssertEqual(try OAuthFlow.clientID(fromRegistration: json(404, #"{"error":"registration_disabled"}"#), client: .strad), "strad-ios")
        var unlisted = OAuthClient.strad
        unlisted.preRegisteredClientID = nil
        XCTAssertThrowsError(try OAuthFlow.clientID(fromRegistration: json(404, #"{"error":"registration_disabled"}"#), client: unlisted)) { error in
            XCTAssertTrue("\(error)".contains("auth.mcpOAuth"))
        }
        XCTAssertThrowsError(try OAuthFlow.clientID(fromRegistration: json(400, #"{"error":"invalid_request","error_description":"nope"}"#), client: .strad)) { error in
            XCTAssertEqual(error as? StradError, .http(status: 400, message: "nope"))
        }
        XCTAssertThrowsError(try OAuthFlow.clientID(fromRegistration: json(400, #"{"error":"invalid_redirect_uri","error_description":"custom schemes"}"#), client: .strad)) { error in
            XCTAssertTrue("\(error)".contains("custom schemes"))
        }
    }

    func test_the_authorize_url_carries_pkce_the_resource_and_the_mcp_scope() {
        let q = query(flow.authorizeURL)
        XCTAssertEqual(flow.authorizeURL.path, "/oauth/authorize")
        XCTAssertEqual(q["response_type"], "code")
        XCTAssertEqual(q["client_id"], "sealed.client-id_1")
        XCTAssertEqual(q["redirect_uri"], "com.tadasant.strad:/oauth/callback")
        XCTAssertEqual(q["code_challenge"], "c")
        XCTAssertEqual(q["code_challenge_method"], "S256")
        XCTAssertEqual(q["state"], "st")
        XCTAssertEqual(q["resource"], "https://strad.example.com/mcp")
        XCTAssertEqual(q["scope"], "mcp")
    }

    func test_the_callback_must_be_ours_from_this_server_for_this_request() throws {
        let good = "com.tadasant.strad:/oauth/callback?code=K&state=st&iss=https%3A%2F%2Fstrad.example.com"
        XCTAssertEqual(try flow.code(fromCallback: URL(string: good)!), "K")
        let refusals = [
            "com.other.app:/oauth/callback?code=K&state=st&iss=https%3A%2F%2Fstrad.example.com",
            "com.tadasant.strad:/oauth/callback?code=K&state=other&iss=https%3A%2F%2Fstrad.example.com",
            "com.tadasant.strad:/oauth/callback?code=K&state=st&iss=https%3A%2F%2Fevil.example.com",
            "com.tadasant.strad:/oauth/callback?code=K&state=st",
            "com.tadasant.strad:/oauth/callback?state=st&iss=https%3A%2F%2Fstrad.example.com",
            // Zimmer's callback path is not strad's: one sign-in cannot finish the other.
            "com.tadasant.strad:/zimmer/oauth/callback?code=K&state=st&iss=https%3A%2F%2Fstrad.example.com",
        ]
        for raw in refusals {
            XCTAssertThrowsError(try flow.code(fromCallback: URL(string: raw)!), raw)
        }
        XCTAssertThrowsError(try flow.code(fromCallback: URL(string: "com.tadasant.strad:/oauth/callback?error=access_denied&state=st")!)) { error in
            XCTAssertEqual(error as? StradError, .signIn("Sign-in was declined."))
        }
    }

    func test_the_token_request_proves_the_verifier_and_names_the_redirect() {
        let fields = form(flow.tokenRequest(code: "K"))
        XCTAssertEqual(fields["grant_type"], "authorization_code")
        XCTAssertEqual(fields["code_verifier"], "v")
        XCTAssertEqual(fields["redirect_uri"], "com.tadasant.strad:/oauth/callback")
        XCTAssertEqual(fields["client_id"], "sealed.client-id_1")
        XCTAssertEqual(fields["resource"], "https://strad.example.com/mcp")
    }
}

final class AuthSessionTests: XCTestCase {
    private func signedIn(_ store: InMemoryTokenStore, expiresIn: TimeInterval = 3600, refresh: String? = "R1") {
        store.save(StoredSignIn(origin: origin, clientID: "cid", tokens: OAuthTokens(accessToken: "A1", refreshToken: refresh, expiresAt: Date().addingTimeInterval(expiresIn))))
    }

    func test_a_whole_sign_in_registers_runs_the_sheet_and_keeps_the_tokens() async throws {
        let store = InMemoryTokenStore()
        let transport = ScriptedTransport { request in
            switch request.url.path {
            case "/oauth/register": return json(201, #"{"client_id":"fresh-client"}"#)
            case "/oauth/token": return json(200, #"{"access_token":"A","refresh_token":"R","expires_in":3600}"#)
            default: return json(404, "{}")
            }
        }
        let session = AuthSession(store: store, transport: transport)
        try await session.signIn(origin: origin) { url in
            let q = query(url)
            XCTAssertEqual(q["client_id"], "fresh-client")
            return URL(string: "com.tadasant.strad:/oauth/callback?code=K&state=\(q["state"]!)&iss=https://strad.example.com")!
        }
        XCTAssertEqual(store.load()?.clientID, "fresh-client")
        XCTAssertEqual(store.load()?.tokens.refreshToken, "R")
        let isIn = await session.isSignedIn(to: origin)
        XCTAssertTrue(isIn)
        let elsewhere = await session.isSignedIn(to: URL(string: "https://other.example.com")!)
        XCTAssertFalse(elsewhere)
        XCTAssertEqual(form(transport.requests[1])["code"], "K")
    }

    func test_a_strad_with_registration_off_is_signed_in_to_as_the_pre_registered_client() async throws {
        let store = InMemoryTokenStore()
        let transport = ScriptedTransport { request in
            switch request.url.path {
            case "/oauth/register": return json(404, #"{"error":"registration_disabled"}"#)
            case "/oauth/token": return json(200, #"{"access_token":"A","refresh_token":"R","expires_in":3600}"#)
            default: return json(404, "{}")
            }
        }
        let session = AuthSession(store: store, transport: transport)
        try await session.signIn(origin: origin) { url in
            let q = query(url)
            XCTAssertEqual(q["client_id"], "strad-ios")
            XCTAssertEqual(q["redirect_uri"], "com.tadasant.strad:/oauth/callback")
            return URL(string: "com.tadasant.strad:/oauth/callback?code=K&state=\(q["state"]!)&iss=https://strad.example.com")!
        }
        XCTAssertEqual(store.load()?.clientID, "strad-ios")
        XCTAssertEqual(form(transport.requests[1])["client_id"], "strad-ios")
    }

    func test_a_closed_sheet_signs_nobody_in() async {
        let store = InMemoryTokenStore()
        let transport = ScriptedTransport { _ in json(201, #"{"client_id":"c"}"#) }
        let session = AuthSession(store: store, transport: transport)
        do {
            try await session.signIn(origin: origin) { _ in throw StradError.signIn("closed") }
            XCTFail("signed in")
        } catch {}
        XCTAssertNil(store.load())
    }

    func test_two_requests_that_find_the_token_stale_make_one_refresh() async throws {
        let store = InMemoryTokenStore()
        signedIn(store, expiresIn: 10)
        let transport = ScriptedTransport { _ in json(200, #"{"access_token":"A2","refresh_token":"R2","expires_in":3600}"#) }
        let session = AuthSession(store: store, transport: transport)
        async let one = session.accessToken()
        async let two = session.accessToken()
        let tokens = try await [one, two]
        XCTAssertEqual(tokens, ["A2", "A2"])
        XCTAssertEqual(transport.requests.count, 1)
        XCTAssertEqual(form(transport.requests[0])["refresh_token"], "R1")
        XCTAssertEqual(form(transport.requests[0])["client_id"], "cid")
    }

    func test_a_caller_waiting_on_a_refresh_gets_nothing_once_signed_out() async throws {
        let store = InMemoryTokenStore()
        signedIn(store, expiresIn: 10)
        let gate = Gate()
        let transport = ScriptedTransport { request in
            if request.url.path == "/oauth/revoke" { return json(200, "{}") }
            gate.wait()
            return json(200, #"{"access_token":"A2","refresh_token":"R2","expires_in":3600}"#)
        }
        let session = AuthSession(store: store, transport: transport)
        let first = Task { try await session.refresh() }
        while transport.requests.isEmpty { await Task.yield() }
        let second = Task { try await session.accessToken() }
        try await Task.sleep(nanoseconds: 50_000_000)
        await session.signOutLocally()
        gate.open()
        _ = try? await first.value
        do {
            _ = try await second.value
            XCTFail("a token from the signed-out grant was handed out")
        } catch {}
        XCTAssertNil(store.load())
    }

    func test_a_refresh_that_rotates_nothing_keeps_the_refresh_token() async throws {
        let store = InMemoryTokenStore()
        signedIn(store, expiresIn: 10)
        let session = AuthSession(store: store, transport: ScriptedTransport { _ in json(200, #"{"access_token":"A2","expires_in":3600}"#) })
        _ = try await session.accessToken()
        XCTAssertEqual(store.load()?.tokens.refreshToken, "R1")
    }

    /// A Keychain whose writes fail (or whose reads do) must not make the app throw away
    /// a refresh token strad has already rotated: the next refresh would replay the old one.
    func test_a_refresh_keeps_its_answer_when_the_keychain_cannot_be_read_back() async throws {
        let store = ForgetfulStore()
        store.save(StoredSignIn(origin: origin, clientID: "cid", tokens: OAuthTokens(accessToken: "A1", refreshToken: "R1", expiresAt: Date().addingTimeInterval(10))))
        let transport = ScriptedTransport { request in
            let old = form(request)["refresh_token"] ?? "?"
            return json(200, "{\"access_token\":\"A-\(old)\",\"refresh_token\":\"N-\(old)\",\"expires_in\":30}")
        }
        let session = AuthSession(store: store, transport: transport)
        let first = try await session.accessToken()
        XCTAssertEqual(first, "A-R1")
        let second = try await session.refresh()
        XCTAssertEqual(second.refreshToken, "N-N-R1")
        XCTAssertEqual(form(transport.requests[1])["refresh_token"], "N-R1")
    }

    func test_a_grant_strad_says_is_gone_signs_out_and_a_503_does_not() async {
        let store = InMemoryTokenStore()
        signedIn(store, expiresIn: 10)
        let busy = AuthSession(store: store, transport: ScriptedTransport { _ in json(503, "{}") })
        do { _ = try await busy.accessToken(); XCTFail() } catch {}
        XCTAssertNotNil(store.load())

        let gone = AuthSession(store: store, transport: ScriptedTransport { _ in json(400, #"{"error":"invalid_grant"}"#) })
        do { _ = try await gone.accessToken(); XCTFail() } catch {
            XCTAssertEqual(error as? StradError, .unauthorized)
        }
        XCTAssertNil(store.load())
    }

    func test_sign_out_revokes_the_refresh_token() async {
        let store = InMemoryTokenStore()
        signedIn(store)
        let transport = ScriptedTransport { _ in json(200, "{}") }
        let session = AuthSession(store: store, transport: transport)
        await session.signOut()
        XCTAssertEqual(transport.requests.first?.url.path, "/oauth/revoke")
        XCTAssertEqual(form(transport.requests[0])["token"], "R1")
        XCTAssertNil(store.load())
    }
}

/// Remembers the first sign-in it is given and never reads back a later one, as a Keychain
/// whose writes fail does.
final class ForgetfulStore: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var first: StoredSignIn?
    func load() -> StoredSignIn? { lock.withLock { first } }
    func save(_ signIn: StoredSignIn?) { lock.withLock { if first == nil { first = signIn } } }
}

/// A one-way latch the scripted transport blocks on.
final class Gate: @unchecked Sendable {
    private let semaphore = DispatchSemaphore(value: 0)
    func wait() { semaphore.wait() }
    func open() { semaphore.signal() }
}
