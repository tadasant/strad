import Foundation

/// An in-memory Zimmer, for the UI tests and the screenshots: the debug fixture
/// (`-StradFixture`) starts connected to it, and its `quick_router` answers the way
/// Zimmer's does, in the same markdown, so a fixture run drives the same parsing a real one
/// does. It keeps the last arguments it was sent, so a test can see what left the phone.
///
/// `failing` makes its first that-many `quick_router` calls fail as an unreachable Zimmer
/// would, and `delay` holds every answer back, so a test can close the composer while a send
/// is still out and see its failure come back (`-StradFixtureZimmerFail`, `-StradFixtureZimmerDelay`).
public actor FixtureZimmer: MCPCaller {
    public static let origin = URL(string: "https://zimmer.invalid")!
    public static let unreachable = "The Internet connection appears to be offline."
    private var nextID = 4_200
    private var failing: Int
    private let delay: Duration
    public private(set) var lastArguments: [String: JSONValue]?

    public init(failing: Int = 0, delay: Duration = .zero) {
        self.failing = failing
        self.delay = delay
    }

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
        if delay > .zero { try await Task.sleep(for: delay) }
        if failing > 0 {
            failing -= 1
            throw StradError.transport(Self.unreachable)
        }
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
