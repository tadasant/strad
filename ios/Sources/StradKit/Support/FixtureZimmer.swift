import Foundation

/// An in-memory Zimmer, for the UI tests and the screenshots: the debug fixture
/// (`-StradFixture`) starts connected to it, and its `quick_router` answers the way
/// Zimmer's does, in the same markdown, so a fixture run drives the same parsing a real one
/// does. It keeps the last arguments it was sent, so a test can see what left the phone.
///
/// `failing` makes its first that-many `quick_router` calls fail as an unreachable Zimmer
/// would (`-StradFixtureZimmerFail`). `held` keeps every answer back until `answer()` lets
/// one go (`-StradFixtureZimmerHold`, released each time the app is active again after the background),
/// so a test decides WHEN a send comes back — with its sheet still up, or after it was
/// closed — rather than racing a clock. A wall-clock delay cannot do that on a CI
/// simulator, where one UI-test step can take half a minute (#586, #588).
public actor FixtureZimmer: MCPCaller {
    public static let origin = URL(string: "https://zimmer.invalid")!
    public static let unreachable = "The Internet connection appears to be offline."
    private var nextID = 4_200
    private var failing: Int
    private let held: Bool
    /// Calls waiting for `answer()`, oldest first.
    private var waiting: [CheckedContinuation<Void, Never>] = []
    /// `answer()`s that came before the call they were meant for.
    private var released = 0
    public private(set) var lastArguments: [String: JSONValue]?

    public init(failing: Int = 0, held: Bool = false) {
        self.failing = failing
        self.held = held
    }

    /// Let the oldest held call answer. One that has not arrived yet answers as it arrives.
    public func answer() {
        if waiting.isEmpty {
            released += 1
        } else {
            waiting.removeFirst().resume()
        }
    }

    /// How many calls are being held back.
    public var heldCalls: Int { waiting.count }

    private func hold() async {
        guard held else { return }
        if released > 0 {
            released -= 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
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
        await hold()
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
