import Foundation

/// The Zimmer button's one call: Zimmer's `quick_router` MCP tool, which starts a Quick
/// Router session from a request in plain words, and the screen the person was on.
///
/// The screen goes as `quick_router`'s structured `screen_context` argument (Zimmer's
/// contract: docs "Asking Zimmer from a native app"), `{source_app, screen_id,
/// screen_title, deep_link, contents}` (`ScreenContextBlock.json`). Zimmer renders it in a
/// fenced, untrusted block ahead of the person's `prompt`, which carries only their words.
/// The call and the sheet's preview are built from the one `sanitized()` context, so what
/// the person is shown is what is sent.
public struct QuickRouterCall: Sendable {
    public static let toolName = "quick_router"
    public static let contextArgument = "screen_context"

    public var prompt: String
    public var context: ScreenContext?
    /// One per send, so a retry after a timeout returns the session the first try started.
    public var idempotencyKey: String

    public init(prompt: String, context: ScreenContext?, idempotencyKey: String = UUID().uuidString.lowercased()) {
        self.prompt = prompt
        self.context = context
        self.idempotencyKey = idempotencyKey
    }

    /// The `tools/call` arguments.
    public func arguments() -> [String: JSONValue] {
        var args: [String: JSONValue] = [
            "prompt": .string(prompt.trimmingCharacters(in: .whitespacesAndNewlines)),
            "idempotency_key": .string("strad-ios-" + idempotencyKey),
        ]
        if let context { args[Self.contextArgument] = ScreenContextBlock.json(context.sanitized()) }
        return args
    }

    /// What the person sees before sending: exactly the `screen_context` the call carries.
    public static func preview(_ context: ScreenContext) -> String {
        ScreenContextBlock.json(context.sanitized()).prettyString
    }
}

/// The screen context as Zimmer's `screen_context`. Built from a `sanitized()` context.
public enum ScreenContextBlock {
    public static let sourceApp = "strad-ios"

    /// `contents` is the screen's fields, in order. A screen with any `.secret` field sends
    /// no `contents` at all — Zimmer's recommendation for a screen that shows secrets — and
    /// lets `screen_id` and `deep_link` say where the person was. (`sanitized()` keeps a
    /// `.secret` field whatever the budget, so a long field before it cannot hide it.)
    public static func json(_ context: ScreenContext) -> JSONValue {
        var object: [String: JSONValue] = [
            "source_app": .string(sourceApp),
            "screen_id": .string(context.screenID),
            "screen_title": .string(context.title),
        ]
        if let link = context.deepLink { object["deep_link"] = .string(link) }
        if !context.fields.isEmpty, context.fields.allSatisfy({ $0.value != nil }) {
            object["contents"] = .array(context.fields.map { field in
                .object(["label": .string(field.label), "value": .string(field.value ?? "")])
            })
        }
        return .object(object)
    }
}

/// What `quick_router` answered: the session it started (or returned, on a retry).
public struct QuickRouterOutcome: Hashable, Sendable {
    public var sessionID: Int?
    public var sessionURL: URL?
    public var reused: Bool
    public var text: String

    /// Read from the tool result. `quick_router` answers in markdown ("- **ID:** 123",
    /// "- **URL:** https://…"); the session's URL is taken from it, and built from the id
    /// and the Zimmer address when only the id is there. An `isError` result is thrown.
    public static func from(result: JSONValue, origin: URL?) throws -> QuickRouterOutcome {
        let text = (result["content"]?.arrayValue ?? [])
            .compactMap { $0["type"]?.stringValue == "text" ? $0["text"]?.stringValue : nil }
            .joined(separator: "\n")
        if result["isError"]?.boolValue == true {
            throw StradError.rpc(code: -32000, message: text.isEmpty ? "Zimmer refused the request." : text)
        }
        let id = firstMatch(#"\*\*ID:\*\*\s*#?(\d+)"#, in: text).flatMap { Int($0) }
        var url = firstMatch(#"\*\*URL:\*\*\s*<?(https?://[^\s>)]+)"#, in: text).flatMap(URL.init(string:))
        // Only a link to the Zimmer the call went to is opened as-is; anything else is
        // rebuilt from the id.
        if let found = url, let origin, ServerURL.origin(of: found) != ServerURL.origin(of: origin) { url = nil }
        if url == nil, let id, let origin { url = ZimmerConnection.sessionURL(origin: origin, id: id) }
        if id == nil, url == nil {
            throw StradError.decoding("a quick_router answer without a session")
        }
        return QuickRouterOutcome(sessionID: id, sessionURL: url, reused: text.contains("Existing Quick Router session"), text: text)
    }

    private static func firstMatch(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1, let range = Range(match.range(at: 1), in: text)
        else { return nil }
        return String(text[range])
    }
}
