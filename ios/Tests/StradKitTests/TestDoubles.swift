import Foundation
@testable import StradKit

/// A transport that answers from a script and records what it was sent.
final class ScriptedTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (HTTPRequest) throws -> HTTPResponse
    private(set) var sent: [HTTPRequest] = []

    init(_ handler: @escaping (HTTPRequest) throws -> HTTPResponse) {
        self.handler = handler
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let handler = lock.withLock { () -> (HTTPRequest) throws -> HTTPResponse in
            sent.append(request)
            return self.handler
        }
        return try handler(request)
    }

    var requests: [HTTPRequest] { lock.withLock { sent } }
}

func json(_ status: Int, _ body: String, headers: [String: String] = ["content-type": "application/json"]) -> HTTPResponse {
    HTTPResponse(statusCode: status, headers: headers, body: Data(body.utf8))
}

func form(_ request: HTTPRequest) -> [String: String] {
    let body = String(decoding: request.body ?? Data(), as: UTF8.self)
    var out: [String: String] = [:]
    for pair in body.split(separator: "&") {
        let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
        out[parts[0]] = parts.count > 1 ? parts[1].removingPercentEncoding : ""
    }
    return out
}

func query(_ url: URL) -> [String: String] {
    Dictionary((URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
}

let origin = URL(string: "https://strad.example.com")!

/// Records what the bridge delivered to the page.
actor Delivered {
    var messages: [JSONValue] = []
    var links: [URL] = []
    func add(_ json: String) { if let v = JSONValue.parse(json) { messages.append(v) } }
    func open(_ url: URL) { links.append(url) }
}

/// An MCPCaller whose tools are given, recording calls.
actor StubCaller: MCPCaller {
    var tools: [MCPTool]
    var resources: [MCPResource]
    var contents: [String: [MCPResourceContent]]
    var called: [String] = []
    /// `resources/list` fails, as a slug's listing can.
    var resourcesFail: Bool

    init(tools: [MCPTool], resources: [MCPResource] = [], contents: [String: [MCPResourceContent]] = [:], resourcesFail: Bool = false) {
        self.tools = tools
        self.resources = resources
        self.contents = contents
        self.resourcesFail = resourcesFail
    }

    func listTools() async throws -> [MCPTool] { tools }
    func listResources() async throws -> [MCPResource] {
        if resourcesFail { throw StradError.rpc(code: -32603, message: "listing failed") }
        return resources
    }
    func readResource(uri: String) async throws -> [MCPResourceContent] { contents[uri] ?? [] }
    func callTool(name: String, arguments: [String: JSONValue]) async throws -> JSONValue {
        called.append(name)
        return .object(["content": .array([]), "structuredContent": .object(["tool": .string(name)])])
    }
}

func tool(_ name: String, readOnly: Bool = false, resourceUri: String? = nil, visibility: [String]? = nil, title: String? = nil) -> MCPTool {
    var ui: [String: JSONValue] = [:]
    if let resourceUri { ui["resourceUri"] = .string(resourceUri) }
    if let visibility { ui["visibility"] = .array(visibility.map(JSONValue.string)) }
    var raw: [String: JSONValue] = ["name": .string(name)]
    if let title { raw["title"] = .string(title) }
    if readOnly { raw["annotations"] = .object(["readOnlyHint": .bool(true)]) }
    if !ui.isEmpty { raw["_meta"] = .object(["ui": .object(ui)]) }
    return MCPTool(raw: .object(raw))
}
