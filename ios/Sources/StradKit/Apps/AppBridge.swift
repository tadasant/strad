import Foundation

/// The host side of an MCP App's JSON-RPC, for one open app: what the console's host page
/// script does in `renderAppHost` (`src/ui/apps.ts`), as an actor the web view feeds.
///
/// The page speaks `postMessage` to its parent. In the web view the page IS the top window,
/// so the app injects a script that sends what the page posts to `webkit.messageHandlers`
/// (`bridgeScript`), and delivers the host's messages back as `message` events whose source
/// is the page's own window — which, at the top, is `window.parent`, so a page that checks
/// `event.source === window.parent` accepts them.
///
/// It answers what the console answers and nothing more: `ui/initialize`, `ping`,
/// `ui/open-link` (http(s) only, opened outside the app) and `tools/call` (this slug's tools
/// only, and only those whose visibility includes `"app"`). The declaring tool is called once
/// the page says it has initialized, and only when it is read-only. Anything else is
/// `-32601`.
public actor AppBridge {
    public typealias Deliver = @Sendable (_ json: String) async -> Void
    public typealias OpenLink = @Sendable (_ url: URL) async -> Void

    private let app: MCPApp
    private let caller: MCPCaller
    private let deliver: Deliver
    private let openLink: OpenLink
    private let theme: String
    private var started = false
    private var listed: [MCPTool]?
    /// False once the page has left its first document; nothing is answered after that.
    private var open = true

    public init(app: MCPApp, caller: MCPCaller, theme: String = "light", deliver: @escaping Deliver, openLink: @escaping OpenLink) {
        self.app = app
        self.caller = caller
        self.theme = theme
        self.deliver = deliver
        self.openLink = openLink
    }

    /// The page navigated away from the document the host loaded: fail closed.
    public func close() { open = false }

    /// One message the page posted, as the JSON string the injected script sent.
    public func receive(_ json: String) async {
        guard open, let message = JSONValue.parse(json), message["jsonrpc"]?.stringValue == "2.0",
              let method = message["method"]?.stringValue
        else { return }
        let id = message["id"]
        guard let id, id != .null else {
            // Notifications need no answer. "initialized" is the one the host waits for
            // before it sends the page anything.
            if method == "ui/notifications/initialized" { await startOpeningTool() }
            return
        }
        let params = message["params"]?.objectValue ?? [:]
        let reply: JSONValue
        switch method {
        case "ui/initialize":
            reply = .object(["result": .object([
                "protocolVersion": params["protocolVersion"]?.stringValue.map(JSONValue.string) ?? .string("2026-01-26"),
                "hostInfo": .object(["name": .string("strad for iOS"), "version": .string("1")]),
                "hostCapabilities": .object(["openLinks": .object([:]), "serverTools": .object([:])]),
                "hostContext": .object([
                    "theme": .string(theme),
                    "displayMode": .string("fullscreen"),
                    "platform": .string("mobile"),
                ]),
            ])])
        case "ping":
            reply = .object(["result": .object([:])])
        case "ui/open-link":
            if let url = AppHost.externalLink(params["url"]?.stringValue) {
                await openLink(url)
                reply = .object(["result": .object([:])])
            } else {
                reply = Self.error(-32602, "only http(s) links open")
            }
        case "tools/call":
            do {
                let result = try await callTool(params["name"]?.stringValue ?? "", arguments: params["arguments"]?.objectValue ?? [:], opening: false)
                reply = .object(["result": result])
            } catch {
                reply = Self.error(-32000, (error as? StradError)?.description ?? "\(error)")
            }
        default:
            reply = Self.error(-32601, "method not supported by this host: \(method)")
        }
        guard open else { return }
        var envelope = reply.objectValue ?? [:]
        envelope["jsonrpc"] = .string("2.0")
        envelope["id"] = id
        await deliver(JSONValue.object(envelope).jsonString)
    }

    /// The spec's lifecycle: the declaring tool is CALLED, and the page gets its input and
    /// result as notifications once it has initialized. Read-only tools only.
    private func startOpeningTool() async {
        guard !started, let tool = app.openingTool else { return }
        started = true
        await send(method: "ui/notifications/tool-input", params: .object(["arguments": .object([:])]))
        let result: JSONValue
        do {
            result = try await callTool(tool, arguments: [:], opening: true)
        } catch {
            result = .object([
                "isError": .bool(true),
                "content": .array([.object(["type": .string("text"), "text": .string((error as? StradError)?.description ?? "\(error)")])]),
            ])
        }
        await send(method: "ui/notifications/tool-result", params: result)
    }

    /// The console's `POST /apps/:server/tools/call`: always THIS slug (a name namespaced
    /// for another slug is taken as a bare name, and fails as one), only a tool the listing
    /// carries, and only one whose visibility includes `"app"` — except the host's own
    /// opening call of a read-only declaring tool, which the spec makes host-initiated.
    func callTool(_ name: String, arguments: [String: JSONValue], opening: Bool) async throws -> JSONValue {
        guard !name.isEmpty else { throw StradError.rpc(code: -32602, message: "A tool name is required.") }
        let parsed = AppHost.denamespace(name)
        let bare = parsed.flatMap { $0.slug == app.slug ? $0.tool : nil } ?? name
        let full = "\(app.slug)__\(bare)"
        if listed == nil { listed = try await caller.listTools() }
        guard let tool = listed?.first(where: { $0.name == full }) else {
            throw StradError.rpc(code: -32602, message: "\(app.slug) does not list a tool named \(bare).")
        }
        let isOpening = opening && arguments.isEmpty && AppHost.toolResourceURI(tool.meta) != nil && tool.readOnly
        if !isOpening, !AppHost.toolVisibility(tool.meta).contains("app") {
            throw StradError.rpc(code: -32601, message: "\(bare) is not callable from an app (its visibility excludes \"app\").")
        }
        return try await caller.callTool(name: full, arguments: arguments)
    }

    private func send(method: String, params: JSONValue) async {
        guard open else { return }
        await deliver(JSONValue.object(["jsonrpc": .string("2.0"), "method": .string(method), "params": params]).jsonString)
    }

    private static func error(_ code: Int, _ message: String) -> JSONValue {
        .object(["error": .object(["code": .number(Double(code)), "message": .string(message)])])
    }

    /// The name the injected script posts under.
    public static let handlerName = "stradHost"

    /// Injected at document start, in the page's own world (it has to replace the page's
    /// `postMessage`). Page → host: a message posted to the page's own window — what a
    /// top-level page posting to `window.parent` does — goes to the native handler instead
    /// of being dispatched back to the page. Host → page: `__stradDeliver(json)` dispatches
    /// a `message` event from the page's own window.
    public static let bridgeScript = """
    (() => {
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(handlerName);
      if (!handler) return;
      const post = (msg) => { try { handler.postMessage(JSON.stringify(msg)); } catch (_) {} };
      try {
        Object.defineProperty(window, "postMessage", { value: (msg) => post(msg), writable: false, configurable: false });
      } catch (_) {
        window.postMessage = (msg) => post(msg);
      }
      Object.defineProperty(window, "__stradDeliver", {
        value: (json) => {
          let data; try { data = JSON.parse(json); } catch (_) { return; }
          window.dispatchEvent(new MessageEvent("message", { data, source: window, origin: "null" }));
        },
        writable: false, configurable: false,
      });
    })();
    """

    /// The JavaScript that delivers one message: the JSON as a JS string literal, so no
    /// byte of it is ever parsed as code.
    public static func deliveryScript(_ json: String) -> String {
        let literal = JSONValue.string(json).jsonString
        return "window.__stradDeliver && window.__stradDeliver(\(literal));"
    }
}
