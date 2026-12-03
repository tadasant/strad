import Foundation

/// An in-memory Zimmer, for the UI tests and the screenshots: the debug fixture
/// (`-StradFixture`) starts connected to it, and its `quick_router` answers the way
/// Zimmer's does, in the same markdown, so a fixture run drives the same parsing a real one
/// does. It keeps the last arguments it was sent, so a test can see what left the phone.
public actor FixtureZimmer: MCPCaller {
    public static let origin = URL(string: "https://zimmer.invalid")!
    private var nextID = 4_200
    public private(set) var lastArguments: [String: JSONValue]?

    public init() {}

    public func listTools() async throws -> [MCPTool] {
        [MCPTool(raw: .object(["name": .string(QuickRouterCall.toolName)]))]
    }

    public func listResources() async throws -> [MCPResource] { [] }
    public func readResource(uri: String) async throws -> [MCPResourceContent] { [] }

    public func callTool(name: String, arguments: [String: JSONValue]) async throws -> JSONValue {
        guard name == QuickRouterCall.toolName else {
            throw StradError.rpc(code: -32602, message: "Unknown tool: \(name)")
        }
        lastArguments = arguments
        nextID += 1
        let text = """
        ## Quick Router session started

        - **ID:** \(nextID)
        - **URL:** \(ZimmerConnection.sessionURL(origin: Self.origin, id: nextID).absoluteString)
        - **Status:** waiting

        The router is working on it in the background.
        """
        return .object(["content": .array([.object(["type": .string("text"), "text": .string(text)])])])
    }
}
