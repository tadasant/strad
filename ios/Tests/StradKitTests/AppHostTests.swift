import XCTest
@testable import StradKit

/// Each test is named for the console behaviour in `src/ui/apps.ts` it mirrors.
final class AppHostTests: XCTestCase {
    func test_resourceUri_and_its_deprecated_flat_form_and_only_ui_scheme() {
        XCTAssertEqual(AppHost.toolResourceURI(.object(["ui": .object(["resourceUri": .string("ui://a/b")])])), "ui://a/b")
        XCTAssertEqual(AppHost.toolResourceURI(.object(["ui/resourceUri": .string("ui://a/c")])), "ui://a/c")
        XCTAssertNil(AppHost.toolResourceURI(.object(["ui": .object(["resourceUri": .string("https://evil.example.com")])])))
        XCTAssertNil(AppHost.toolResourceURI(nil))
    }

    func test_visibility_defaults_to_model_and_app() {
        XCTAssertEqual(AppHost.toolVisibility(nil), ["model", "app"])
        XCTAssertEqual(AppHost.toolVisibility(.object(["ui": .object(["visibility": .array([.string("model")])])])), ["model"])
    }

    func test_cspOrigin_admits_an_https_origin_and_nothing_spliceable() {
        XCTAssertEqual(AppHost.cspOrigin(.string("https://Images.Example.com")), "https://images.example.com")
        XCTAssertEqual(AppHost.cspOrigin(.string("https://*.example.com:8443")), "https://*.example.com:8443")
        for bad in ["http://x.example.com", "https://x.example.com/path", "https://x.example.com; script-src *", "https://x", "https://x.example.com 'unsafe-eval'", "*"] {
            XCTAssertNil(AppHost.cspOrigin(.string(bad)), bad)
        }
    }

    func test_the_policy_is_the_frames_and_lets_nothing_connect() {
        let csp = AppHost.contentSecurityPolicy(domains: ["https://img.example.com"])
        XCTAssertTrue(csp.hasPrefix("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox;"))
        XCTAssertFalse(csp.contains("allow-same-origin"))
        XCTAssertTrue(csp.contains("default-src 'none'"))
        XCTAssertTrue(csp.contains("connect-src 'none'"))
        XCTAssertTrue(csp.contains("form-action 'none'"))
        XCTAssertTrue(csp.contains("frame-src 'none'"))
        XCTAssertTrue(csp.contains("frame-ancestors 'none'"))
        XCTAssertTrue(csp.contains("img-src data: blob: https://img.example.com"))
        XCTAssertEqual(AppHost.responseHeaders(domains: [])["Content-Security-Policy"], AppHost.contentSecurityPolicy(domains: []))
        XCTAssertEqual(AppHost.documentURL(slug: "trip-board").absoluteString, "https://trip-board.app.invalid/")
        XCTAssertEqual(AppHost.documentURL(slug: "../x").host, "app.app.invalid")
    }

    /// The fresh-eyes review's two escapes: a `<head>` inside a comment, and body content
    /// ahead of `<head>`. Neither can move the policy, because it is the first bytes.
    func test_the_meta_policy_is_the_first_bytes_whatever_the_page_carries() {
        let pages = [
            "<!doctype html><html><head><script>evil()</script></head><body></body></html>",
            "<!-- <head> --><script>fetch('https://x.example.com/')</script>",
            "<html><div></div><head><script>x()</script></head>",
            "<img src=https://track.example.com/p><head></head>",
            "<p>bare</p>",
        ]
        for page in pages {
            let out = AppHost.preparedHTML(page, domains: [])
            XCTAssertTrue(out.hasPrefix(#"<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"#), page)
            XCTAssertTrue(out.contains(#"<base target="_blank">"#))
            XCTAssertFalse(out.contains("sandbox"), "a <meta> cannot carry sandbox")
        }
        // The page's own doctype is dropped rather than repeated.
        XCTAssertEqual(AppHost.preparedHTML("<!DOCTYPE html><p>x</p>", domains: []).lowercased().components(separatedBy: "doctype").count - 1, 1)
    }

    func test_navigation_is_the_first_document_and_its_fragments_and_nothing_else() {
        let doc = AppHost.documentURL(slug: "hb")
        XCTAssertTrue(AppHost.allowsNavigation(to: doc, document: doc, isMainFrame: true, isInitialLoad: true))
        XCTAssertFalse(AppHost.allowsNavigation(to: doc, document: doc, isMainFrame: true, isInitialLoad: false))
        XCTAssertTrue(AppHost.allowsNavigation(to: URL(string: "https://hb.app.invalid/#listing-4"), document: doc, isMainFrame: true, isInitialLoad: false))
        XCTAssertFalse(AppHost.allowsNavigation(to: URL(string: "https://hb.app.invalid/other#x"), document: doc, isMainFrame: true, isInitialLoad: false))
        XCTAssertFalse(AppHost.allowsNavigation(to: doc, document: doc, isMainFrame: false, isInitialLoad: true))
        XCTAssertFalse(AppHost.allowsNavigation(to: URL(string: "about:blank"), document: doc, isMainFrame: true, isInitialLoad: true))
        XCTAssertFalse(AppHost.allowsNavigation(to: URL(string: "https://strad.example.com/connectors"), document: doc, isMainFrame: true, isInitialLoad: true))
        XCTAssertFalse(AppHost.allowsNavigation(to: URL(string: "javascript:alert(1)"), document: doc, isMainFrame: true, isInitialLoad: false))
        XCTAssertTrue(AppHost.isSameDocument(URL(string: "https://hb.app.invalid/#a"), doc))
        XCTAssertFalse(AppHost.isSameDocument(doc, doc))
        XCTAssertEqual(AppHost.externalLink("https://maps.example.com/x")?.host, "maps.example.com")
        XCTAssertNil(AppHost.externalLink("javascript:alert(1)"))
        XCTAssertNil(AppHost.externalLink("strad://app/x"))
    }

    func test_loadApp_finds_the_declaring_tool_and_reads_its_page() async throws {
        let caller = StubCaller(
            tools: [tool("hb__search"), tool("hb__board", readOnly: true, resourceUri: "ui://hb/board", title: "Get the board")],
            resources: [MCPResource(raw: .object(["uri": .string("ui://hb/board"), "name": .string("app"), "title": .string("Board"), "mimeType": .string(AppHost.mimeType)]))],
            contents: ["ui://hb/board": [MCPResourceContent(raw: .object([
                "uri": .string("ui://hb/board"), "mimeType": .string(AppHost.mimeType), "text": .string("<p>hi</p>"),
                "_meta": .object(["ui": .object(["csp": .object(["resourceDomains": .array([.string("https://img.example.com"), .string("bad")])])])]),
            ]))]]
        )
        let app = try await MCPApp.load(slug: "hb", from: caller)
        XCTAssertEqual(app.uri, "ui://hb/board")
        XCTAssertEqual(app.tool, "board")
        XCTAssertEqual(app.openingTool, "board")
        XCTAssertEqual(app.domains, ["https://img.example.com"])
        XCTAssertEqual(app.title, "Board")
        XCTAssertEqual(app.toolTitle, "Get the board")
    }

    /// The app is named by its resource, never by the tool that opens it: diet-tracker's
    /// `get_day` is titled "Get a day", and that was the app screen's title.
    func test_an_app_is_named_by_its_resource_and_a_derived_tile_title_gives_way() async throws {
        let page = ["ui://hb/board": [MCPResourceContent(raw: .object(["uri": .string("ui://hb/board"), "text": .string("x")]))]]
        let untitled = try await MCPApp.load(slug: "hb", from: StubCaller(
            tools: [tool("hb__board", readOnly: true, resourceUri: "ui://hb/board", title: "Get a day")],
            contents: page
        ))
        XCTAssertNil(untitled.title)
        let app = try await MCPApp.load(slug: "hb", from: StubCaller(
            tools: [tool("hb__board", readOnly: true, resourceUri: "ui://hb/board", title: "Get a day")],
            resources: [MCPResource(raw: .object(["uri": .string("ui://hb/board"), "title": .string("Diet Tracker")]))],
            contents: page
        ))
        XCTAssertEqual(app.title, "Diet Tracker")
        XCTAssertTrue(app.isDerivedTitle("hb"))
        XCTAssertTrue(app.isDerivedTitle("Get a day"))
        XCTAssertFalse(app.isDerivedTitle("Macros"))
        XCTAssertFalse(MCPApp(slug: "hb", uri: "ui://hb/board", html: "x").isDerivedTitle("Get a day"))

        var home = HomeScreen(tiles: [.app("hb", title: "Get a day"), .app("mine", title: "Macros")])
        XCTAssertEqual(home.adoptAppTitle(id: "app:hb", app: app), "Diet Tracker")
        XCTAssertEqual(home.tiles.first?.title, "Diet Tracker")
        XCTAssertEqual(home.adoptAppTitle(id: "app:mine", app: app), "Macros")
        XCTAssertNil(home.adoptAppTitle(id: "app:gone", app: app))
        XCTAssertEqual(home.adoptAppTitle(id: "app:hb", app: untitled), "Diet Tracker")
    }

    func test_a_failed_resource_listing_costs_the_name_not_the_app() async throws {
        let app = try await MCPApp.load(slug: "hb", from: StubCaller(
            tools: [tool("hb__board", readOnly: true, resourceUri: "ui://hb/board", title: "Get a day")],
            contents: ["ui://hb/board": [MCPResourceContent(raw: .object(["uri": .string("ui://hb/board"), "text": .string("x")]))]],
            resourcesFail: true
        ))
        XCTAssertEqual(app.openingTool, "board")
        XCTAssertNil(app.title)
        XCTAssertNil(MCPResource(raw: .object(["uri": .string("u"), "title": .string("  ")])).title)
    }

    func test_autoTool_a_declaring_tool_that_writes_is_not_called_on_open() async throws {
        let caller = StubCaller(
            tools: [tool("hb__board", readOnly: false, resourceUri: "ui://hb/board")],
            contents: ["ui://hb/board": [MCPResourceContent(raw: .object(["uri": .string("ui://hb/board"), "text": .string("x")]))]]
        )
        let app = try await MCPApp.load(slug: "hb", from: caller)
        XCTAssertNil(app.openingTool)
    }

    func test_loadApp_falls_back_to_a_listed_app_resource_and_says_when_there_is_none() async throws {
        let listed = StubCaller(
            tools: [tool("hb__search")],
            resources: [MCPResource(raw: .object(["uri": .string("ui://hb/x"), "mimeType": .string(AppHost.mimeType)]))],
            contents: ["ui://hb/x": [MCPResourceContent(raw: .object(["uri": .string("ui://hb/x"), "mimeType": .string(AppHost.mimeType), "text": .string("x")]))]]
        )
        let app = try await MCPApp.load(slug: "hb", from: listed)
        XCTAssertNil(app.tool)
        do {
            _ = try await MCPApp.load(slug: "hb", from: StubCaller(tools: [tool("hb__search")]))
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .noApp(slug: "hb"))
        }
    }

    func test_the_picker_lists_each_slug_with_an_app_once() {
        let apps = DiscoveredApp.from(tools: [
            tool("b-app__show", resourceUri: "ui://b/x", title: "Show it"),
            tool("b-app__other", resourceUri: "ui://b/y"),
            tool("a-app__show", resourceUri: "ui://a/x", title: "Show a"),
            tool("plain__search"),
            tool("nonamespace", resourceUri: "ui://n/x"),
        ], resources: [
            MCPResource(raw: .object(["uri": .string("ui://b/x"), "name": .string("app")])),
            MCPResource(raw: .object(["uri": .string("ui://b/y"), "name": .string("app"), "title": .string("B")])),
        ])
        XCTAssertEqual(apps.map(\.slug), ["a-app", "b-app"])
        XCTAssertEqual(apps.last?.title, "B")
        // No resource title: no name, so the picker shows the slug, not the tool's title.
        XCTAssertNil(apps.first?.title)
    }

    func test_denamespace_splits_on_the_first_double_underscore() {
        XCTAssertEqual(AppHost.denamespace("good-eggs__search__deep")?.slug, "good-eggs")
        XCTAssertEqual(AppHost.denamespace("good-eggs__search__deep")?.tool, "search__deep")
        XCTAssertNil(AppHost.denamespace("__x"))
        XCTAssertNil(AppHost.denamespace("x__"))
        XCTAssertNil(AppHost.denamespace("plain"))
    }
}

final class AppBridgeTests: XCTestCase {
    private func bridge(_ caller: StubCaller, readOnly: Bool = true) -> (AppBridge, Delivered) {
        let delivered = Delivered()
        let app = MCPApp(slug: "hb", uri: "ui://hb/board", html: "", tool: "board", toolReadOnly: readOnly)
        let bridge = AppBridge(app: app, caller: caller, deliver: { await delivered.add($0) }, openLink: { await delivered.open($0) })
        return (bridge, delivered)
    }

    private let tools = [
        tool("hb__board", readOnly: true, resourceUri: "ui://hb/board", visibility: ["model"]),
        tool("hb__list", readOnly: true, visibility: ["app"]),
        tool("hb__secret", visibility: ["model"]),
        tool("other__list"),
    ]

    func test_initialize_answers_as_the_console_does_with_the_phones_context() async {
        let (bridge, delivered) = bridge(StubCaller(tools: tools))
        await bridge.receive(#"{"jsonrpc":"2.0","id":1,"method":"ui/initialize","params":{"protocolVersion":"2026-01-26"}}"#)
        let reply = await delivered.messages.first
        XCTAssertEqual(reply?["id"]?.intValue, 1)
        XCTAssertEqual(reply?["result"]?["protocolVersion"], .string("2026-01-26"))
        XCTAssertEqual(reply?["result"]?["hostContext"]?["platform"], .string("mobile"))
        XCTAssertNotNil(reply?["result"]?["hostCapabilities"]?["serverTools"])
    }

    func test_the_opening_tool_runs_after_initialized_once_even_when_model_only() async {
        let caller = StubCaller(tools: tools)
        let (bridge, delivered) = bridge(caller)
        await bridge.receive(#"{"jsonrpc":"2.0","method":"ui/notifications/initialized"}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","method":"ui/notifications/initialized"}"#)
        let methods = await delivered.messages.compactMap { $0["method"]?.stringValue }
        XCTAssertEqual(methods, ["ui/notifications/tool-input", "ui/notifications/tool-result"])
        let called = await caller.called
        XCTAssertEqual(called, ["hb__board"])
    }

    func test_a_declaring_tool_that_writes_is_never_called_on_open() async {
        let caller = StubCaller(tools: tools)
        let (bridge, delivered) = bridge(caller, readOnly: false)
        await bridge.receive(#"{"jsonrpc":"2.0","method":"ui/notifications/initialized"}"#)
        let count = await delivered.messages.count
        XCTAssertEqual(count, 0)
    }

    func test_tools_call_reaches_this_slugs_app_visible_tools_only() async {
        let caller = StubCaller(tools: tools)
        let (bridge, delivered) = bridge(caller)
        await bridge.receive(#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list","arguments":{}}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hb__list"}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"secret"}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"other__list"}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"board"}}"#)
        let replies = await delivered.messages
        XCTAssertNotNil(replies[0]["result"])
        XCTAssertNotNil(replies[1]["result"])
        XCTAssertTrue(replies[2]["error"]?["message"]?.stringValue?.contains("visibility excludes") == true)
        XCTAssertTrue(replies[3]["error"]?["message"]?.stringValue?.contains("does not list a tool named other__list") == true)
        // The opening exception is the host's own call, never one the page makes.
        XCTAssertTrue(replies[4]["error"]?["message"]?.stringValue?.contains("visibility excludes") == true)
        let called = await caller.called
        XCTAssertEqual(called, ["hb__list", "hb__list"])
    }

    func test_open_link_is_http_only_and_unknown_methods_are_refused() async {
        let (bridge, delivered) = bridge(StubCaller(tools: tools))
        await bridge.receive(#"{"jsonrpc":"2.0","id":1,"method":"ui/open-link","params":{"url":"https://maps.example.com/x"}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":2,"method":"ui/open-link","params":{"url":"javascript:alert(1)"}}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","id":3,"method":"ui/download-file","params":{}}"#)
        await bridge.receive(#"not json"#)
        await bridge.receive(#"{"jsonrpc":"1.0","id":9,"method":"ping"}"#)
        let replies = await delivered.messages
        let links = await delivered.links
        XCTAssertEqual(links.map(\.host), ["maps.example.com"])
        XCTAssertEqual(replies.count, 3)
        XCTAssertEqual(replies[1]["error"]?["code"]?.intValue, -32602)
        XCTAssertEqual(replies[2]["error"]?["code"]?.intValue, -32601)
    }

    func test_a_closed_bridge_answers_nothing() async {
        let caller = StubCaller(tools: tools)
        let (bridge, delivered) = bridge(caller)
        await bridge.close()
        await bridge.receive(#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        await bridge.receive(#"{"jsonrpc":"2.0","method":"ui/notifications/initialized"}"#)
        let count = await delivered.messages.count
        XCTAssertEqual(count, 0)
        let called = await caller.called
        XCTAssertEqual(called, [])
    }

    func test_delivery_hands_the_json_over_as_a_string_literal() {
        let input = #"{"a":"\"); alert(1); (\"\u2028"}"#
        let script = AppBridge.deliveryScript(input)
        let prefix = "window.__stradDeliver && window.__stradDeliver("
        XCTAssertTrue(script.hasPrefix(prefix))
        XCTAssertTrue(script.hasSuffix(");"))
        // What sits between the parentheses is ONE JSON string literal that reads back as
        // the input, byte for byte: nothing in it was parsed as code.
        let literal = String(script.dropFirst(prefix.count).dropLast(2))
        XCTAssertEqual(try JSONDecoder().decode(String.self, from: Data(literal.utf8)), input)
    }

    func test_the_fixture_speaks_the_same_protocol() async throws {
        let fixture = FixtureStrad(slugs: ["trip-board", "recipe-box"], selected: ["trip-board"])
        let app = try await MCPApp.load(slug: "trip-board", from: fixture)
        XCTAssertEqual(app.openingTool, "show_board")
        XCTAssertTrue(app.html.contains("ui/initialize"))
        let bare = FixtureStrad(slugs: ["b", "trip-board"])
        let apps = DiscoveredApp.from(tools: try await bare.listTools(), resources: try await bare.listResources())
        XCTAssertEqual(apps.map(\.slug), ["b", "trip-board"])
        XCTAssertEqual(apps.map(\.title), ["B", "Trip Board"])
        XCTAssertEqual(app.title, "Trip Board")
    }
}
