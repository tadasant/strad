import XCTest
@testable import StradKit

let zimmer = URL(string: "https://zimmer.example.ts.net")!

/// Zimmer's discovery documents, as Zimmer serves them (docs: Connecting to /mcp over OAuth).
func zimmerDiscovery(_ request: HTTPRequest) -> HTTPResponse? {
    switch request.url.path {
    case "/.well-known/oauth-protected-resource/mcp":
        return json(200, #"{"resource":"https://zimmer.example.ts.net/mcp","authorization_servers":["https://zimmer.example.ts.net"],"scopes_supported":["mcp"]}"#)
    case "/.well-known/oauth-authorization-server":
        return json(200, """
        {"issuer":"https://zimmer.example.ts.net",
         "authorization_endpoint":"https://zimmer.example.ts.net/oauth/authorize",
         "token_endpoint":"https://zimmer.example.ts.net/oauth/token",
         "registration_endpoint":"https://zimmer.example.ts.net/oauth/register",
         "revocation_endpoint":"https://zimmer.example.ts.net/oauth/revoke",
         "code_challenge_methods_supported":["S256"],
         "token_endpoint_auth_methods_supported":["none"]}
        """)
    default:
        return nil
    }
}

final class OAuthDiscoveryTests: XCTestCase {
    func test_zimmer_is_found_through_its_protected_resource_and_authorization_server_metadata() async throws {
        let transport = ScriptedTransport { zimmerDiscovery($0) ?? json(404, "{}") }
        let server = try await OAuthDiscovery.discover(origin: zimmer, transport: transport)
        XCTAssertEqual(server.issuer.absoluteString, "https://zimmer.example.ts.net")
        XCTAssertEqual(server.authorizationEndpoint.path, "/oauth/authorize")
        XCTAssertEqual(server.tokenEndpoint.path, "/oauth/token")
        XCTAssertEqual(server.registrationEndpoint?.path, "/oauth/register")
        XCTAssertEqual(server.revocationEndpoint?.path, "/oauth/revoke")
        XCTAssertEqual(server.resource, "https://zimmer.example.ts.net/mcp")
        XCTAssertEqual(transport.requests.map(\.method), ["GET", "GET"])
    }

    func test_the_rfc_8414_url_puts_the_well_known_segment_before_an_issuer_path() {
        XCTAssertEqual(OAuthDiscovery.authorizationServerURL(issuer: URL(string: "https://a.example")!).absoluteString,
                       "https://a.example/.well-known/oauth-authorization-server")
        XCTAssertEqual(OAuthDiscovery.authorizationServerURL(issuer: URL(string: "https://a.example/tenant")!).absoluteString,
                       "https://a.example/.well-known/oauth-authorization-server/tenant")
    }

    func test_a_server_without_protected_resource_metadata_is_its_own_issuer() async throws {
        let transport = ScriptedTransport { request in
            request.url.path == "/.well-known/oauth-protected-resource/mcp" ? json(404, "{}") : (zimmerDiscovery(request) ?? json(404, "{}"))
        }
        let server = try await OAuthDiscovery.discover(origin: zimmer, transport: transport)
        XCTAssertEqual(server.resource, "https://zimmer.example.ts.net/mcp")
    }

    func test_plaintext_endpoints_a_different_issuer_another_resource_and_no_s256_are_refused() async {
        let tampered: [(String, String)] = [
            ("/.well-known/oauth-authorization-server", #"{"issuer":"https://zimmer.example.ts.net","authorization_endpoint":"http://zimmer.example.ts.net/oauth/authorize","token_endpoint":"https://zimmer.example.ts.net/oauth/token"}"#),
            ("/.well-known/oauth-authorization-server", #"{"issuer":"https://evil.example","authorization_endpoint":"https://evil.example/a","token_endpoint":"https://evil.example/t"}"#),
            ("/.well-known/oauth-authorization-server", #"{"issuer":"https://zimmer.example.ts.net","authorization_endpoint":"https://zimmer.example.ts.net/a","token_endpoint":"https://zimmer.example.ts.net/t","code_challenge_methods_supported":["plain"]}"#),
            ("/.well-known/oauth-protected-resource/mcp", #"{"resource":"https://other.example/mcp","authorization_servers":["https://zimmer.example.ts.net"]}"#),
            ("/.well-known/oauth-protected-resource/mcp", #"{"authorization_servers":["http://zimmer.example.ts.net"]}"#),
            ("/.well-known/oauth-authorization-server", #"{"issuer":"https://zimmer.example.ts.net/other","authorization_endpoint":"https://zimmer.example.ts.net/a","token_endpoint":"https://zimmer.example.ts.net/t"}"#),
        ]
        for (path, body) in tampered {
            let transport = ScriptedTransport { request in
                request.url.path == path ? json(200, body) : (zimmerDiscovery(request) ?? json(404, "{}"))
            }
            do {
                _ = try await OAuthDiscovery.discover(origin: zimmer, transport: transport)
                XCTFail("accepted \(body)")
            } catch {}
        }
    }

    func test_a_plaintext_optional_endpoint_is_dropped_not_used() async throws {
        let transport = ScriptedTransport { request in
            if request.url.path == "/.well-known/oauth-authorization-server" {
                return json(200, #"{"issuer":"https://zimmer.example.ts.net","authorization_endpoint":"https://zimmer.example.ts.net/a","token_endpoint":"https://zimmer.example.ts.net/t","revocation_endpoint":"http://zimmer.example.ts.net/r"}"#)
            }
            return zimmerDiscovery(request) ?? json(404, "{}")
        }
        let server = try await OAuthDiscovery.discover(origin: zimmer, transport: transport)
        XCTAssertNil(server.revocationEndpoint)
        XCTAssertNil(server.registrationEndpoint)
    }
}

final class ZimmerSignInTests: XCTestCase {
    private func session(_ store: TokenStore, transport: ScriptedTransport) -> AuthSession {
        AuthSession(store: store, transport: transport, client: .zimmer(), locate: OAuthDiscovery.discover)
    }

    func test_discovery_and_registration_compose_for_a_client_that_registers() async throws {
        // strad's own client registers; Zimmer's never does. This is the generic path.
        let store = InMemoryTokenStore()
        let transport = ScriptedTransport { request in
            if let doc = zimmerDiscovery(request) { return doc }
            switch request.url.path {
            case "/oauth/register": return json(201, #"{"client_id":"zmc_abc"}"#)
            case "/oauth/token": return json(200, #"{"access_token":"zmr_oat_1","refresh_token":"zmr_ort_1","expires_in":3600}"#)
            default: return json(404, "{}")
            }
        }
        let auth = AuthSession(store: store, transport: transport, client: .strad, locate: OAuthDiscovery.discover)
        try await auth.signIn(origin: zimmer) { url in
            let q = query(url)
            XCTAssertEqual(q["client_id"], "zmc_abc")
            return URL(string: "com.tadasant.strad:/oauth/callback?code=K&state=\(q["state"]!)&iss=https%3A%2F%2Fzimmer.example.ts.net")!
        }
        XCTAssertEqual(store.load()?.server?.tokenEndpoint.absoluteString, "https://zimmer.example.ts.net/oauth/token")
        let token = try await auth.accessToken()
        XCTAssertEqual(token, "zmr_oat_1")
    }

    func test_by_default_the_button_signs_in_as_zimmers_built_in_strad_ios_client_and_never_registers() async throws {
        let store = InMemoryTokenStore()
        let transport = ScriptedTransport { request in
            if let doc = zimmerDiscovery(request) { return doc }
            if request.url.path == "/oauth/token" { return json(200, #"{"access_token":"A","refresh_token":"R","expires_in":3600}"#) }
            return json(404, "{}")
        }
        let auth = AuthSession(store: store, transport: transport, client: .zimmer(), locate: OAuthDiscovery.discover)
        try await auth.signIn(origin: zimmer) { url in
            let q = query(url)
            XCTAssertEqual(q["client_id"], "strad-ios")
            XCTAssertEqual(q["redirect_uri"], "com.tadasant.strad:/zimmer/oauth/callback")
            XCTAssertEqual(q["code_challenge_method"], "S256")
            XCTAssertEqual(q["code_challenge"]?.count, 43)
            XCTAssertEqual(q["resource"], "https://zimmer.example.ts.net/mcp")
            return URL(string: "com.tadasant.strad:/zimmer/oauth/callback?code=K&state=\(q["state"]!)&iss=https://zimmer.example.ts.net")!
        }
        XCTAssertFalse(transport.requests.contains { $0.url.path == "/oauth/register" })
        XCTAssertEqual(store.load()?.clientID, "strad-ios")
        let token = transport.requests.first { $0.url.path == "/oauth/token" }
        XCTAssertEqual(form(token!)["client_id"], "strad-ios")
        XCTAssertNil(form(token!)["client_secret"])
    }

    func test_the_zimmer_client_always_has_a_client_id_so_it_never_registers() {
        XCTAssertEqual(OAuthClient.zimmer().fixedClientID, "strad-ios")
        XCTAssertEqual(OAuthClient.zimmer(clientID: "").fixedClientID, "strad-ios")
        XCTAssertEqual(OAuthClient.zimmer(clientID: "other").fixedClientID, "other")
    }

    func test_refresh_and_sign_out_go_to_the_discovered_endpoints() async throws {
        let server = OAuthServer(
            issuer: zimmer,
            authorizationEndpoint: URL(string: "https://zimmer.example.ts.net/oauth/authorize")!,
            tokenEndpoint: URL(string: "https://zimmer.example.ts.net/custom/token")!,
            registrationEndpoint: nil,
            revocationEndpoint: URL(string: "https://zimmer.example.ts.net/custom/revoke")!,
            resource: "https://zimmer.example.ts.net/mcp"
        )
        let store = InMemoryTokenStore(StoredSignIn(origin: zimmer, clientID: "c", tokens: OAuthTokens(accessToken: "A", refreshToken: "R", expiresAt: Date().addingTimeInterval(5)), server: server))
        let transport = ScriptedTransport { _ in json(200, #"{"access_token":"A2","refresh_token":"R2","expires_in":3600}"#) }
        let auth = session(store, transport: transport)
        _ = try await auth.accessToken()
        await auth.signOut()
        XCTAssertEqual(transport.requests.map(\.url.path), ["/custom/token", "/custom/revoke"])
        XCTAssertEqual(form(transport.requests[0])["resource"], "https://zimmer.example.ts.net/mcp")
        XCTAssertNil(store.load())
    }

    func test_a_sign_in_stored_before_servers_were_kept_is_strads() throws {
        let old = #"{"origin":"https://strad.example.com","clientID":"c","tokens":{"accessToken":"A","refreshToken":"R","expiresAt":0}}"#
        let decoded = try JSONDecoder().decode(StoredSignIn.self, from: Data(old.utf8))
        XCTAssertNil(decoded.server)
        XCTAssertEqual(decoded.resolvedServer.tokenEndpoint.absoluteString, "https://strad.example.com/oauth/token")
    }

    func test_the_endpoint_asks_for_the_sessions_group() {
        XCTAssertEqual(ZimmerConnection.endpoint(origin: zimmer).absoluteString, "https://zimmer.example.ts.net/mcp?tool_groups=sessions")
    }
}

/// Zimmer's address keeps OAuth; only `/mcp` moves to the zone-mTLS host.
final class ZimmerRouteTests: XCTestCase {
    let production = URL(string: "https://zimmer.tadasant.com")!
    let staging = URL(string: "https://staging.zimmer.tadasant.com")!

    func test_zimmers_own_hosts_send_mcp_to_their_zone_mtls_host() {
        let prod = ZimmerConnection.route(origin: production)
        XCTAssertEqual(prod.origin, production)
        XCTAssertEqual(prod.endpoint.absoluteString, "https://zimmer-mcp.tadasant.com/mcp?tool_groups=sessions")
        XCTAssertEqual(prod.edge, .zoneMTLS)
        let stage = ZimmerConnection.route(origin: staging)
        XCTAssertEqual(stage.endpoint.absoluteString, "https://zimmer-staging-mcp.tadasant.com/mcp?tool_groups=sessions")
        XCTAssertEqual(stage.edge, .zoneMTLS)
    }

    func test_any_other_zimmer_keeps_mcp_on_its_own_address_and_ignores_the_override() {
        let other = ZimmerConnection.route(origin: zimmer, mcpOverride: URL(string: "https://zimmer-mcp.tadasant.com")!)
        XCTAssertEqual(other.mcpOrigin, zimmer, "a build setting never sends another Zimmer's token elsewhere")
        XCTAssertEqual(other.endpoint.absoluteString, "https://zimmer.example.ts.net/mcp?tool_groups=sessions")
        XCTAssertEqual(other.edge, ZimmerEdge.none)
        XCTAssertEqual(ZimmerConnection.route(origin: URL(string: "https://zimmer.tadasant.com:8443")!).edge, ZimmerEdge.none)
        XCTAssertEqual(ZimmerConnection.route(origin: URL(string: "https://zimmer-mcp.tadasant.com")!).mcpOrigin.host, "zimmer-mcp.tadasant.com",
                       "the mcp host is not itself an origin with a split")
    }

    func test_the_override_moves_mcp_for_zimmers_own_hosts_only() {
        let back = ZimmerConnection.route(origin: production, mcpOverride: production)
        XCTAssertEqual(back.endpoint.absoluteString, "https://zimmer.tadasant.com/mcp?tool_groups=sessions")
        XCTAssertEqual(back.edge, .access, "pointed back at Zimmer's address, Access's refusals read as before")
        let elsewhere = ZimmerConnection.route(origin: production, mcpOverride: URL(string: "https://zimmer-mcp-canary.example")!)
        XCTAssertEqual(elsewhere.endpoint.host, "zimmer-mcp.tadasant.com", "an override off the certificate's list never receives Zimmer's token")
        XCTAssertEqual(elsewhere.edge, .zoneMTLS)
        let toStaging = ZimmerConnection.route(origin: staging, mcpOverride: URL(string: "https://zimmer-staging-edge.tadasant.com")!)
        XCTAssertEqual(toStaging.endpoint.host, "zimmer-staging-edge.tadasant.com")
        XCTAssertEqual(toStaging.edge, .access)
    }

    func test_an_explicit_443_is_still_zimmers_own_address() {
        let route = ZimmerConnection.route(origin: URL(string: "https://zimmer.tadasant.com:443")!)
        XCTAssertEqual(route.endpoint.absoluteString, "https://zimmer-mcp.tadasant.com/mcp?tool_groups=sessions")
        XCTAssertEqual(route.edge, .zoneMTLS)
    }

    /// The whole split, end to end: discovery, the sheet, the token exchange and the grant all
    /// on Zimmer's address; the MCP call, with the token issued for `<address>/mcp`, on the
    /// zone-mTLS host.
    func test_sign_in_stays_on_zimmers_address_and_only_the_mcp_call_moves() async throws {
        let transport = ScriptedTransport { request in
            switch (request.url.host, request.url.path) {
            case ("zimmer.tadasant.com", "/.well-known/oauth-protected-resource/mcp"):
                return json(200, #"{"resource":"https://zimmer.tadasant.com/mcp","authorization_servers":["https://zimmer.tadasant.com"]}"#)
            case ("zimmer.tadasant.com", "/.well-known/oauth-authorization-server"):
                return json(200, """
                {"issuer":"https://zimmer.tadasant.com",
                 "authorization_endpoint":"https://zimmer.tadasant.com/oauth/authorize",
                 "token_endpoint":"https://zimmer.tadasant.com/oauth/token",
                 "revocation_endpoint":"https://zimmer.tadasant.com/oauth/revoke",
                 "code_challenge_methods_supported":["S256"]}
                """)
            case ("zimmer.tadasant.com", "/oauth/token"):
                return json(200, #"{"access_token":"zmr_oat_phone","refresh_token":"R","expires_in":3600}"#)
            case ("zimmer-mcp.tadasant.com", "/mcp"):
                let id = JSONValue.parse(request.body ?? Data())?["id"]?.intValue ?? 0
                return json(200, #"{"jsonrpc":"2.0","id":\#(id),"result":{"content":[]}}"#)
            default:
                return json(404, "{}")
            }
        }
        let session = AuthSession(store: InMemoryTokenStore(), transport: transport, client: .zimmer(), locate: OAuthDiscovery.discover)
        try await session.signIn(origin: production) { url in
            XCTAssertEqual(url.host, "zimmer.tadasant.com")
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertEqual(items.first { $0.name == "resource" }?.value, "https://zimmer.tadasant.com/mcp", "the token is for Zimmer's own /mcp")
            let state = items.first { $0.name == "state" }!.value!
            return URL(string: "\(ZimmerConnection.redirectURI)?code=K&state=\(state)&iss=https://zimmer.tadasant.com")!
        }
        let signedIn = await session.isSignedIn(to: production)
        XCTAssertTrue(signedIn, "the grant is held for Zimmer's address, not the mcp host")

        let route = ZimmerConnection.route(origin: production)
        let client = MCPHTTPClient(url: route.endpoint, transport: transport, edge: route.edge) { force in
            force ? try await session.refresh().accessToken : try await session.accessToken()
        }
        _ = try await client.callTool(name: QuickRouterCall.toolName, arguments: [:])

        let hosts = transport.requests.map { "\($0.method) \($0.url.host ?? "")\($0.url.path)" }
        XCTAssertEqual(Array(hosts.prefix(3)), [
            "GET zimmer.tadasant.com/.well-known/oauth-protected-resource/mcp",
            "GET zimmer.tadasant.com/.well-known/oauth-authorization-server",
            "POST zimmer.tadasant.com/oauth/token",
        ])
        let mcpCalls = transport.requests.dropFirst(3)
        XCTAssertFalse(mcpCalls.isEmpty)
        for call in mcpCalls {
            XCTAssertEqual(call.url.host, "zimmer-mcp.tadasant.com")
            XCTAssertEqual(call.url.path, "/mcp")
            XCTAssertEqual(call.headers["Authorization"], "Bearer zmr_oat_phone")
        }
    }
}

final class SecretRedactorTests: XCTestCase {
    func test_credential_shapes_are_removed() {
        let cases = [
            "Authorization: Bearer abcdef123456",
            "token zmr_oat_3f9a1c2e88d0",
            "ghp_0123456789abcdefABCDEF0123",
            "xoxb-1234567890-abcdefghij",
            "sk-proj-abcdefghij0123456789",
            "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----",
            "5f4dcc3b5aa765d61d8327deb882cf99aa11bb22",
        ]
        for text in cases {
            let out = SecretRedactor.redact(text)
            XCTAssertTrue(out.contains(SecretRedactor.marker), "kept: \(text) → \(out)")
        }
        XCTAssertFalse(SecretRedactor.redact(cases[6]).contains("eyJ"))
        XCTAssertFalse(SecretRedactor.redact(cases[7]).contains("MIIE"))
    }

    func test_a_named_secret_keeps_its_name_and_loses_its_value() {
        XCTAssertEqual(SecretRedactor.redact("API_KEY=hunter2"), "API_KEY=[redacted]")
        XCTAssertEqual(SecretRedactor.redact("password: \"correct horse\""), "password: [redacted]")
        XCTAssertEqual(SecretRedactor.redact("SLACK_BOT_TOKEN = abc"), "SLACK_BOT_TOKEN = [redacted]")
    }

    func test_a_url_loses_its_query_and_its_userinfo() {
        XCTAssertEqual(SecretRedactor.redact("see https://storage.example.com/o/a.png?X-Goog-Signature=abc&e=1 now"),
                       "see https://storage.example.com/o/a.png?[redacted] now")
        XCTAssertEqual(SecretRedactor.redact("https://me:pw@host.example/x"), "https://[redacted]@host.example/x")
    }

    func test_ordinary_screen_text_is_left_alone() {
        let text = "Diet tracker · Today: 120 g protein, 2 meals. Tile app:trip-board, slug recipe-box, id 0b6c8a7e-3f1d-4b8e-9a51-2c7e5d9f0a14, 2026-12-03"
        XCTAssertEqual(SecretRedactor.redact(text), text)
    }
}

final class ScreenContextTests: XCTestCase {
    func test_a_screen_with_a_secret_sends_where_it_is_and_nothing_it_shows() {
        let context = ScreenContext(screenID: "app:secrets", title: "Secrets", fields: [
            .text("Parameter", "SLACK_BOT_TOKEN"),
            .secret("Value"),
        ], deepLink: "strad://app/secrets")
        let structured = ScreenContextBlock.json(context.sanitized())
        XCTAssertNil(structured["contents"])
        XCTAssertEqual(structured["screen_id"], .string("app:secrets"))
        XCTAssertEqual(structured["deep_link"], .string("strad://app/secrets"))
    }

    func test_a_long_field_ahead_of_a_secret_cannot_hide_it() {
        let huge = String(repeating: "word ", count: 5_000)
        let context = ScreenContext(screenID: "app:x", title: "X", fields: [.text("A", huge), .text("B", huge), .secret("Key")])
        XCTAssertNil(ScreenContextBlock.json(context.sanitized())["contents"])
    }

    func test_a_deep_link_over_zimmers_limit_is_dropped_not_cut() {
        let long = "strad://console/" + String(repeating: "a", count: 2_100)
        XCTAssertNil(ScreenContext(screenID: "x", title: "X", deepLink: long).sanitized().deepLink)
    }

    func test_the_whole_block_is_capped() {
        let huge = String(repeating: "word ", count: 5_000)
        let context = ScreenContext(screenID: "app:x", title: "X", fields: (0..<10).map { .text("f\($0)", huge) })
        let sanitized = context.sanitized()
        let total = sanitized.fields.reduce(0) { $0 + $1.label.count + ($1.value?.count ?? 0) }
        XCTAssertLessThanOrEqual(total, ScreenContext.totalLimit)
        XCTAssertTrue(sanitized.fields[0].value!.hasSuffix("[truncated]"))
        XCTAssertLessThanOrEqual(sanitized.fields[0].value!.count, ScreenContext.fieldLimit)
    }

    func test_the_top_screen_is_the_latest_still_there_and_an_update_does_not_move_it() {
        var stack = ScreenContextStack()
        let home = UUID(), settings = UUID(), app = UUID()
        stack.set(home, ScreenContext(screenID: "home", title: "Home"))
        stack.set(settings, ScreenContext(screenID: "settings", title: "Settings"))
        XCTAssertEqual(stack.top?.screenID, "settings")
        stack.set(home, ScreenContext(screenID: "home", title: "Home (edited)"))
        XCTAssertEqual(stack.top?.screenID, "settings")
        stack.remove(settings)
        XCTAssertEqual(stack.top?.title, "Home (edited)")
        stack.set(app, ScreenContext(screenID: "app:trip-board", title: "Trip board"))
        stack.remove(home)
        XCTAssertEqual(stack.top?.screenID, "app:trip-board")
        stack.remove(app)
        XCTAssertNil(stack.top)
    }
}

final class QuickRouterTests: XCTestCase {
    let context = ScreenContext(screenID: "home", title: "Home", fields: [.list("Tiles", ["strad console", "Trip board"]), .text("Note", "key=abc123")])

    func test_the_screen_goes_as_zimmers_screen_context_and_the_prompt_is_the_persons_words() {
        let linked = ScreenContext(screenID: "app:trip-board", title: "Trip Board", fields: [.text("Status", "open")], deepLink: "strad://app/trip-board")
        let args = QuickRouterCall(prompt: "  sort by date ", context: linked, idempotencyKey: "k").arguments()
        XCTAssertEqual(args["prompt"], .string("sort by date"))
        XCTAssertEqual(args["screen_context"], .object([
            "source_app": .string("strad-ios"),
            "screen_id": .string("app:trip-board"),
            "screen_title": .string("Trip Board"),
            "deep_link": .string("strad://app/trip-board"),
            "contents": .array([.object(["label": .string("Status"), "value": .string("open")])]),
        ]))
        XCTAssertEqual(Set(args.keys), ["prompt", "screen_context", "idempotency_key"])
        XCTAssertEqual(args["idempotency_key"], .string("strad-ios-k"))
        XCTAssertEqual(QuickRouterCall.preview(linked), args["screen_context"]?.prettyString)
    }

    func test_what_is_sent_is_sanitized() {
        let args = QuickRouterCall(prompt: "make the tiles bigger", context: context, idempotencyKey: "k").arguments()
        let structured = try! XCTUnwrap(args["screen_context"])
        XCTAssertEqual(structured["screen_id"], .string("home"))
        XCTAssertNil(structured["deep_link"])
        XCTAssertEqual(structured["contents"]?.arrayValue?.first?["value"], .string("- strad console\n- Trip board"))
        XCTAssertEqual(structured["contents"]?.arrayValue?.last?["value"], .string("key=[redacted]"))
        XCTAssertFalse(args.description.contains("abc123"))
    }

    func test_without_context_only_the_words_go() {
        let args = QuickRouterCall(prompt: "hi", context: nil, idempotencyKey: "k").arguments()
        XCTAssertEqual(args["prompt"], .string("hi"))
    }

    func test_the_answer_is_read_for_the_session() throws {
        let result: JSONValue = .object(["content": .array([.object(["type": .string("text"), "text": .string("## Quick Router session started\n\n- **ID:** 31538\n- **URL:** https://zimmer.example.ts.net/sessions/31538\n- **Status:** waiting")])])])
        let outcome = try QuickRouterOutcome.from(result: result, origin: zimmer)
        XCTAssertEqual(outcome.sessionID, 31538)
        XCTAssertEqual(outcome.sessionURL?.absoluteString, "https://zimmer.example.ts.net/sessions/31538")
        XCTAssertFalse(outcome.reused)

        let idOnly: JSONValue = .object(["content": .array([.object(["type": .string("text"), "text": .string("## Existing Quick Router session returned (idempotency_key matched)\n- **ID:** 7")])])])
        let built = try QuickRouterOutcome.from(result: idOnly, origin: zimmer)
        XCTAssertEqual(built.sessionURL?.absoluteString, "https://zimmer.example.ts.net/sessions/7")
        XCTAssertTrue(built.reused)

        let elsewhere: JSONValue = .object(["content": .array([.object(["type": .string("text"), "text": .string("- **ID:** 9\n- **URL:** https://evil.example/sessions/9")])])])
        XCTAssertEqual(try QuickRouterOutcome.from(result: elsewhere, origin: zimmer).sessionURL?.absoluteString, "https://zimmer.example.ts.net/sessions/9")
    }

    func test_a_refusal_is_an_error_in_zimmers_words() {
        let refused: JSONValue = .object(["isError": .bool(true), "content": .array([.object(["type": .string("text"), "text": .string("prompt is too long")])])])
        XCTAssertThrowsError(try QuickRouterOutcome.from(result: refused, origin: zimmer)) { error in
            XCTAssertEqual("\(error)", "prompt is too long")
        }
    }

    func test_the_fixture_answers_like_zimmer() async throws {
        let fixture = FixtureZimmer()
        let call = QuickRouterCall(prompt: "hi", context: context)
        let result = try await fixture.callTool(name: QuickRouterCall.toolName, arguments: call.arguments())
        let outcome = try QuickRouterOutcome.from(result: result, origin: FixtureZimmer.origin)
        XCTAssertEqual(outcome.sessionID, 4201)
        let sent = await fixture.lastArguments
        XCTAssertEqual(sent?["screen_context"]?["screen_id"], .string("home"))
    }

    func test_the_mcp_client_posts_to_the_url_it_was_given() async throws {
        let transport = ScriptedTransport { request in
            let body = JSONValue.parse(request.body ?? Data())
            let id = body?["id"]?.intValue ?? 0
            return json(200, #"{"jsonrpc":"2.0","id":\#(id),"result":{"content":[]}}"#)
        }
        let client = MCPHTTPClient(url: ZimmerConnection.endpoint(origin: zimmer), transport: transport) { _ in "zmr_oat_x" }
        _ = try await client.callTool(name: "quick_router", arguments: ["prompt": .string("hi")])
        XCTAssertEqual(transport.requests.last?.url.absoluteString, "https://zimmer.example.ts.net/mcp?tool_groups=sessions")
        XCTAssertEqual(transport.requests.last?.headers["Authorization"], "Bearer zmr_oat_x")
    }
}
