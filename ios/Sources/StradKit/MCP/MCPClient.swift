import Foundation

/// A tool, as `tools/list` lists it. `raw` is the whole listing entry, kept for the page.
public struct MCPTool: Hashable, Sendable {
    public var name: String
    public var title: String?
    public var meta: JSONValue?
    public var readOnly: Bool
    public var raw: JSONValue

    public init(raw: JSONValue) {
        self.raw = raw
        name = raw["name"]?.stringValue ?? ""
        title = raw["title"]?.stringValue ?? raw["annotations"]?["title"]?.stringValue
        meta = raw["_meta"]
        readOnly = raw["annotations"]?["readOnlyHint"]?.boolValue == true
    }
}

/// One entry of a `resources/read` result.
public struct MCPResourceContent: Hashable, Sendable {
    public var uri: String
    public var mimeType: String?
    public var text: String?
    public var meta: JSONValue?

    public init(raw: JSONValue) {
        uri = raw["uri"]?.stringValue ?? ""
        mimeType = raw["mimeType"]?.stringValue
        text = raw["text"]?.stringValue
        meta = raw["_meta"]
    }
}

/// One entry of a `resources/list` result.
public struct MCPResource: Hashable, Sendable {
    public var uri: String
    public var mimeType: String?
    /// The resource's display name (`title`), when it gives one. Not `name`, which is an
    /// identifier.
    public var title: String?
    public var meta: JSONValue?

    public init(raw: JSONValue) {
        uri = raw["uri"]?.stringValue ?? ""
        mimeType = raw["mimeType"]?.stringValue
        title = raw["title"]?.stringValue
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        meta = raw["_meta"]
    }
}

/// The four MCP calls an app host makes. The app's is `MCPHTTPClient` against strad's
/// `/mcp`; the UI-test fixture and the unit tests answer in memory.
public protocol MCPCaller: Sendable {
    func listTools() async throws -> [MCPTool]
    func listResources() async throws -> [MCPResource]
    func readResource(uri: String) async throws -> [MCPResourceContent]
    func callTool(name: String, arguments: [String: JSONValue]) async throws -> JSONValue
}

/// MCP over Streamable HTTP, against strad's `/mcp`, with the signed-in Bearer token.
///
/// strad's `/mcp` is STATELESS (`src/gateway/router.ts`): every POST builds a fresh server
/// for (token, `?servers=`), so there is no session to keep. A request still opens with
/// `initialize` once per client, as the protocol has it, and carries an `Mcp-Session-Id`
/// back if one is ever issued. The answer to a request is a JSON body or an SSE stream
/// whose events carry JSON-RPC messages; both are read (`MCPWire.response`).
///
/// `servers` is the `?servers=` selection: one slug for an app, none for the app picker,
/// which asks every slug the grant reaches at once.
public actor MCPHTTPClient: MCPCaller {
    public typealias TokenSource = @Sendable (_ forceRefresh: Bool) async throws -> String

    private let url: URL
    private let servers: [String]
    private let transport: HTTPTransport
    private let token: TokenSource
    private var nextID = 1
    private var initialized = false
    private var sessionID: String?
    private let edge: ZimmerEdge

    public static let protocolVersion = "2025-06-18"

    public init(origin: URL, servers: [String], transport: HTTPTransport, token: @escaping TokenSource) {
        self.init(url: Self.endpoint(origin: origin, servers: servers), servers: servers, transport: transport, token: token)
    }

    /// Any MCP endpoint, as is — Zimmer's `/mcp?tool_groups=…` for the Zimmer button.
    /// `servers` only names what a `424` was about.
    ///
    /// `edge`: the edge in front of `url`. Behind one, an answer that is the edge's refusal
    /// rather than the server's (`ClientCertificateEnrollment.isEdgeRefusal(_:edge:)`: Access's
    /// 401, 403 or redirect; the zone-mTLS WAF's 403) is `StradError.edgeRefused` rather than a
    /// token refresh and "sign in again". `.none` (the default, and strad's own client): every
    /// 401 refreshes once.
    public init(
        url: URL, servers: [String] = [], transport: HTTPTransport,
        edge: ZimmerEdge = .none, token: @escaping TokenSource
    ) {
        self.url = url
        self.servers = servers
        self.transport = transport
        self.edge = edge
        self.token = token
    }

    public static func endpoint(origin: URL, servers: [String]) -> URL {
        let base = ServerURL.join(origin, "mcp")
        guard !servers.isEmpty, var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return base }
        components.queryItems = [URLQueryItem(name: "servers", value: servers.joined(separator: ","))]
        return components.url ?? base
    }

    public func listTools() async throws -> [MCPTool] {
        var tools: [MCPTool] = []
        var cursor: String?
        repeat {
            let params: JSONValue = cursor.map { .object(["cursor": .string($0)]) } ?? .object([:])
            let result = try await request("tools/list", params: params)
            tools += (result["tools"]?.arrayValue ?? []).map(MCPTool.init(raw:))
            cursor = result["nextCursor"]?.stringValue
        } while cursor != nil && tools.count < 10_000
        return tools
    }

    public func listResources() async throws -> [MCPResource] {
        let result = try await request("resources/list", params: .object([:]))
        return (result["resources"]?.arrayValue ?? []).map(MCPResource.init(raw:))
    }

    public func readResource(uri: String) async throws -> [MCPResourceContent] {
        let result = try await request("resources/read", params: .object(["uri": .string(uri)]))
        return (result["contents"]?.arrayValue ?? []).map(MCPResourceContent.init(raw:))
    }

    public func callTool(name: String, arguments: [String: JSONValue]) async throws -> JSONValue {
        try await request("tools/call", params: .object(["name": .string(name), "arguments": .object(arguments)]))
    }

    private func request(_ method: String, params: JSONValue) async throws -> JSONValue {
        if !initialized {
            _ = try await send(method: "initialize", params: .object([
                "protocolVersion": .string(Self.protocolVersion),
                "capabilities": .object([:]),
                "clientInfo": .object(["name": .string("strad-ios"), "version": .string("1")]),
            ]))
            try await notify("notifications/initialized")
            initialized = true
        }
        return try await send(method: method, params: params)
    }

    private func notify(_ method: String) async throws {
        let body = JSONValue.object(["jsonrpc": .string("2.0"), "method": .string(method)])
        _ = try await post(body, expectingID: nil)
    }

    private func send(method: String, params: JSONValue) async throws -> JSONValue {
        let id = nextID
        nextID += 1
        let body = JSONValue.object([
            "jsonrpc": .string("2.0"),
            "id": .number(Double(id)),
            "method": .string(method),
            "params": params,
        ])
        guard let message = try await post(body, expectingID: id) else {
            throw StradError.decoding("no answer to \(method)")
        }
        if let error = message["error"] {
            throw StradError.rpc(code: error["code"]?.intValue ?? -32603,
                                 message: error["message"]?.stringValue ?? "\(method) failed")
        }
        return message["result"] ?? .object([:])
    }

    /// POST one message; refresh the token once on a 401.
    private func post(_ body: JSONValue, expectingID id: Int?) async throws -> JSONValue? {
        var retried = false
        while true {
            let bearer = try await token(retried)
            var headers = [
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "Authorization": "Bearer \(bearer)",
                "MCP-Protocol-Version": Self.protocolVersion,
            ]
            if let sessionID { headers["Mcp-Session-Id"] = sessionID }
            let request = HTTPRequest(
                url: url,
                method: "POST",
                headers: headers,
                body: Data(body.jsonString.utf8)
            )
            let response = try await transport.send(request)
            if ClientCertificateEnrollment.isEdgeRefusal(response, edge: edge) {
                throw StradError.edgeRefused(status: response.statusCode)
            }
            // Behind zone mTLS the edge passed the certificate, and Zimmer refused the Host it
            // was reached on. A `Bearer` challenge would make it a token problem instead.
            if edge == .zoneMTLS, ClientCertificateEnrollment.isUnlistedHostRefusal(response),
               !(response.headers["www-authenticate"] ?? "").lowercased().contains("bearer") {
                throw StradError.hostNotAllowed(host: url.host ?? "its MCP host")
            }
            if response.statusCode == 401, !retried {
                retried = true
                continue
            }
            if response.statusCode == 401 { throw StradError.unauthorized }
            if response.statusCode == 424 {
                throw StradError.notEntitled(slug: servers.joined(separator: ", "))
            }
            if let issued = response.headers["mcp-session-id"] { sessionID = issued }
            guard (200..<300).contains(response.statusCode) else {
                let message = JSONValue.parse(response.body)?["error"]?["message"]?.stringValue
                    ?? JSONValue.parse(response.body)?["error_description"]?.stringValue
                throw StradError.http(status: response.statusCode, message: message)
            }
            guard let id else { return nil }
            return try MCPWire.response(id: id, contentType: response.headers["content-type"], body: response.body)
        }
    }
}

/// Reading an answer off the wire.
public enum MCPWire {
    /// The JSON-RPC response with this `id`, from a JSON body or an SSE stream.
    public static func response(id: Int, contentType: String?, body: Data) throws -> JSONValue {
        let messages: [JSONValue]
        if (contentType ?? "").lowercased().contains("text/event-stream") {
            messages = sseMessages(String(decoding: body, as: UTF8.self))
        } else if let value = JSONValue.parse(body) {
            messages = value.arrayValue ?? [value]
        } else {
            throw StradError.decoding("an /mcp answer that is not JSON")
        }
        for message in messages {
            if case let .number(n)? = message["id"], Int(n) == id { return message }
        }
        throw StradError.decoding("an /mcp answer without the response")
    }

    /// The JSON payload of every `message` event in an SSE stream (`data:` lines joined).
    public static func sseMessages(_ text: String) -> [JSONValue] {
        var out: [JSONValue] = []
        var data: [String] = []
        var event = "message"
        func flush() {
            if !data.isEmpty, event == "message", let value = JSONValue.parse(data.joined(separator: "\n")) {
                out.append(value)
            }
            data = []
            event = "message"
        }
        for rawLine in text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine)
            if line.isEmpty { flush(); continue }
            if line.hasPrefix(":") { continue }
            let field: String
            var value: String
            if let colon = line.firstIndex(of: ":") {
                field = String(line[..<colon])
                value = String(line[line.index(after: colon)...])
                if value.hasPrefix(" ") { value.removeFirst() }
            } else {
                field = line
                value = ""
            }
            switch field {
            case "data": data.append(value)
            case "event": event = value
            default: break
            }
        }
        flush()
        return out
    }
}
