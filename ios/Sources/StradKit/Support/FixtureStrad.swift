import Foundation

/// An in-memory strad, for the UI tests and the screenshots: an agent cannot complete a
/// Google sign-in, so the app's debug fixture (`-StradFixture`) talks to this instead of
/// `/mcp`. Every slug it is asked about ships the same small app — a page that speaks the
/// real bridge protocol (`ui/initialize`, the initialized notification, the opening
/// tool's result, a `tools/call` on a button) — so a fixture run drives the same host code
/// a real app does.
public actor FixtureStrad: MCPCaller {
    public let slugs: [String]
    private let selected: [String]
    private var calls = 0

    /// `slugs` are every slug the fake grant reaches; `selected` is the `?servers=` of this
    /// client (empty: all of them, as bare `/mcp` is).
    public init(slugs: [String], selected: [String] = []) {
        self.slugs = slugs
        self.selected = selected
    }

    private var inScope: [String] { selected.isEmpty ? slugs : slugs.filter(selected.contains) }

    public func listTools() async throws -> [MCPTool] {
        inScope.flatMap { slug -> [MCPTool] in
            [
                MCPTool(raw: .object([
                    "name": .string("\(slug)__show_board"),
                    "title": .string("Show the board"),
                    "annotations": .object(["readOnlyHint": .bool(true)]),
                    "_meta": .object(["ui": .object(["resourceUri": .string("ui://\(slug)/board")])]),
                ])),
                MCPTool(raw: .object([
                    "name": .string("\(slug)__list_items"),
                    "annotations": .object(["readOnlyHint": .bool(true)]),
                    "_meta": .object(["ui": .object(["visibility": .array([.string("app")])])]),
                ])),
                MCPTool(raw: .object([
                    "name": .string("\(slug)__delete_everything"),
                    "_meta": .object(["ui": .object(["visibility": .array([.string("model")])])]),
                ])),
            ]
        }
    }

    public func listResources() async throws -> [MCPResource] {
        inScope.map { slug in
            MCPResource(raw: .object([
                "uri": .string("ui://\(slug)/board"),
                "name": .string("board"),
                "title": .string(Self.title(for: slug)),
                "mimeType": .string(AppHost.mimeType),
            ]))
        }
    }

    public func readResource(uri: String) async throws -> [MCPResourceContent] {
        guard let slug = inScope.first(where: { uri == "ui://\($0)/board" }) else {
            throw StradError.rpc(code: -32602, message: "no resource \(uri)")
        }
        return [MCPResourceContent(raw: .object([
            "uri": .string(uri),
            "mimeType": .string(AppHost.mimeType),
            "text": .string(Self.page(title: Self.title(for: slug))),
        ]))]
    }

    public func callTool(name: String, arguments: [String: JSONValue]) async throws -> JSONValue {
        calls += 1
        let rows: [JSONValue] = Self.rows.map { row in
            .object(["name": .string(row.0), "detail": .string(row.1), "status": .string(row.2)])
        }
        return .object([
            "content": .array([.object(["type": .string("text"), "text": .string("\(rows.count) items")])]),
            "structuredContent": .object(["items": .array(rows), "call": .number(Double(calls)), "tool": .string(name)]),
        ])
    }

    static func title(for slug: String) -> String {
        slug.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }

    static let rows: [(String, String, String)] = [
        ("Coast trail loop", "9.2 mi · 1,400 ft of climbing", "Yes"),
        ("Ridge overlook", "4.5 mi · 900 ft of climbing", "Maybe"),
        ("Canyon creek", "6.1 mi · 600 ft of climbing", "No"),
        ("Summit spur", "3.0 mi · 1,100 ft of climbing", "Yes"),
    ]

    /// The fixture's app page. Plain HTML and inline script, as a real MCP App ships.
    static func page(title: String) -> String {
        """
        <!doctype html>
        <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>\(title)</title>
        <style>
          body { margin: 0; font: 16px/1.4 -apple-system, sans-serif; background: #f6f5f2; color: #222; }
          header { padding: 18px 18px 6px; } h1 { font-size: 22px; margin: 0; } p.sub { color: #777; margin: 4px 0 0; font-size: 14px; }
          ul { list-style: none; margin: 12px; padding: 0; }
          li { background: #fff; border-radius: 12px; padding: 14px 16px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; box-shadow: 0 1px 0 #e4e1db; }
          .name { font-weight: 600; } .detail { color: #777; font-size: 13px; }
          .pill { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: #e8f3ea; color: #26663a; }
          .pill.Maybe { background: #fbf1dc; color: #8a5a00; } .pill.No { background: #f6e3e1; color: #9b2c1f; }
          button { margin: 0 12px 24px; width: calc(100% - 24px); padding: 12px; border-radius: 12px; border: 0; background: #111; color: #fff; font-size: 16px; font-weight: 600; }
        </style></head>
        <body>
        <header><h1>\(title)</h1><p class="sub" id="status">Connecting to the host…</p></header>
        <ul id="list"></ul>
        <button id="refresh" accessibilityIdentifier="refresh">Refresh</button>
        <script>
          let next = 1; const pending = {};
          const rpc = (method, params) => new Promise((resolve, reject) => {
            const id = next++; pending[id] = { resolve, reject };
            window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
          });
          const render = (result) => {
            const items = (result && result.structuredContent && result.structuredContent.items) || [];
            document.getElementById("list").innerHTML = items.map((i) =>
              `<li><div><div class="name">${i.name}</div><div class="detail">${i.detail}</div></div><span class="pill ${i.status}">${i.status}</span></li>`).join("");
            document.getElementById("status").textContent = items.length + " items · call " + result.structuredContent.call;
          };
          window.addEventListener("message", (e) => {
            if (e.source !== window.parent) return;
            const m = e.data;
            if (m && m.id && pending[m.id]) { (m.error ? pending[m.id].reject : pending[m.id].resolve)(m.error || m.result); delete pending[m.id]; return; }
            if (m && m.method === "ui/notifications/tool-result") render(m.params);
          });
          rpc("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "fixture", version: "1" } }).then((r) => {
            document.getElementById("status").textContent = "Host: " + r.hostInfo.name;
            window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
          });
          document.getElementById("refresh").addEventListener("click", () =>
            rpc("tools/call", { name: "list_items", arguments: {} }).then(render, (err) => {
              document.getElementById("status").textContent = "Refused: " + err.message;
            }));
        </script>
        </body></html>
        """
    }
}
