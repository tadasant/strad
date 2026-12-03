import XCTest
@testable import StradKit

final class MCPClientTests: XCTestCase {
    func test_it_reads_an_answer_off_an_sse_stream() throws {
        let stream = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n: keepalive\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\ndata: \"id\":3,\"result\":{\"ok\":true}}\n\n"
        let message = try MCPWire.response(id: 3, contentType: "text/event-stream", body: Data(stream.utf8))
        XCTAssertEqual(message["result"]?["ok"], .bool(true))
        XCTAssertThrowsError(try MCPWire.response(id: 4, contentType: "text/event-stream", body: Data(stream.utf8)))
        let bareCR = "data: {\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{}}\r\r"
        XCTAssertEqual(try MCPWire.response(id: 5, contentType: "text/event-stream", body: Data(bareCR.utf8))["result"], .object([:]))
        let plain = try MCPWire.response(id: 1, contentType: "application/json", body: Data(#"{"jsonrpc":"2.0","id":1,"result":{}}"#.utf8))
        XCTAssertEqual(plain["result"], .object([:]))
    }

    func test_the_endpoint_selects_the_slug_and_nothing_else() {
        XCTAssertEqual(MCPHTTPClient.endpoint(origin: origin, servers: ["trip-board"]).absoluteString, "https://strad.example.com/mcp?servers=trip-board")
        XCTAssertEqual(MCPHTTPClient.endpoint(origin: origin, servers: []).absoluteString, "https://strad.example.com/mcp")
    }

    private func sse(_ body: String) -> HTTPResponse {
        HTTPResponse(statusCode: 200, headers: ["Content-Type": "text/event-stream"], body: Data("event: message\ndata: \(body)\n\n".utf8))
    }

    func test_it_initializes_once_then_lists_with_the_bearer() async throws {
        let transport = ScriptedTransport { request in
            let body = JSONValue.parse(request.body ?? Data())!
            XCTAssertEqual(request.headers["Authorization"], "Bearer T")
            switch body["method"]?.stringValue {
            case "initialize": return self.sse(#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#)
            case "notifications/initialized": return HTTPResponse(statusCode: 202)
            case "tools/list":
                let id = body["id"]!.intValue!
                return self.sse(#"{"jsonrpc":"2.0","id":\#(id),"result":{"tools":[{"name":"x__y","annotations":{"readOnlyHint":true}}]}}"#)
            default: return json(400, "{}")
            }
        }
        let client = MCPHTTPClient(origin: origin, servers: ["x"], transport: transport) { _ in "T" }
        let tools = try await client.listTools()
        _ = try await client.listTools()
        XCTAssertEqual(tools.map(\.name), ["x__y"])
        XCTAssertTrue(tools[0].readOnly)
        let methods = transport.requests.compactMap { JSONValue.parse($0.body ?? Data())?["method"]?.stringValue }
        XCTAssertEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/list"])
    }

    func test_a_401_refreshes_once_and_a_424_says_not_entitled() async throws {
        let count = Counter()
        let transport = ScriptedTransport { request in
            if request.headers["Authorization"] == "Bearer old" { return json(401, "{}") }
            return json(424, #"{"error":{"message":"not entitled"}}"#)
        }
        let client = MCPHTTPClient(origin: origin, servers: ["x"], transport: transport) { force in
            await count.bump()
            return force ? "new" : "old"
        }
        do {
            _ = try await client.listTools()
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .notEntitled(slug: "x"))
        }
        let asked = await count.value
        XCTAssertEqual(asked, 2)
    }

    func test_a_json_rpc_error_is_thrown_with_its_words() async {
        let transport = ScriptedTransport { request in
            let body = JSONValue.parse(request.body ?? Data())!
            guard let id = body["id"]?.intValue else { return HTTPResponse(statusCode: 202) }
            if body["method"]?.stringValue == "initialize" { return json(200, #"{"jsonrpc":"2.0","id":\#(id),"result":{}}"#) }
            return json(200, #"{"jsonrpc":"2.0","id":\#(id),"error":{"code":-32602,"message":"Tool x__z is not allowed"}}"#)
        }
        let client = MCPHTTPClient(origin: origin, servers: ["x"], transport: transport) { _ in "T" }
        do {
            _ = try await client.callTool(name: "x__z", arguments: [:])
            XCTFail()
        } catch {
            XCTAssertEqual(error as? StradError, .rpc(code: -32602, message: "Tool x__z is not allowed"))
        }
    }
}

actor Counter {
    var value = 0
    func bump() { value += 1 }
}
