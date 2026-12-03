import Foundation

/// What one screen tells the Zimmer button about itself: a stable id, a human title, and a
/// few labelled fields describing what is on it.
///
/// Every screen declares one (the app's `.screenContext(_:)` modifier); the button reads the
/// top one (`ScreenContextStack`) and knows nothing about any screen. A screen describes
/// itself in words an agent can act on — which tiles, which app, what state — and never
/// hands over a value it shows as a credential: such a field is `.secret`, and its value is
/// not kept at all, only the fact that it is there.
public struct ScreenContext: Hashable, Sendable {
    /// Stable, machine-readable: `home`, `settings`, `app:<slug>`. What an agent greps the
    /// source for.
    public var screenID: String
    /// What the person would call it: "Home", "Diet tracker".
    public var title: String
    public var fields: [Field]
    /// A link that reopens this screen (`strad://app/<slug>`, `strad://console/<path>`), when
    /// there is one.
    public var deepLink: String?

    public init(screenID: String, title: String, fields: [Field] = [], deepLink: String? = nil) {
        self.screenID = screenID
        self.title = title
        self.fields = fields
        self.deepLink = deepLink
    }

    public struct Field: Hashable, Sendable {
        public var label: String
        /// Nil for a `.secret` field: its value is never held, so it can never be sent.
        public var value: String?

        /// A value the person can see that is not a credential. Still passed through
        /// `SecretRedactor` before it leaves the phone.
        public static func text(_ label: String, _ value: String) -> Field {
            Field(label: label, value: value)
        }

        /// A list, one item per line.
        public static func list(_ label: String, _ items: [String]) -> Field {
            Field(label: label, value: items.isEmpty ? "(none)" : items.map { "- \($0)" }.joined(separator: "\n"))
        }

        /// A value shown on screen that IS a credential, or might be. Only its label goes.
        public static func secret(_ label: String) -> Field {
            Field(label: label, value: nil)
        }
    }

    /// The most one field's value may carry, and the most the whole block may.
    public static let fieldLimit = 2_000
    public static let totalLimit = 6_000

    /// The context as it leaves the phone: every value redacted, every field and the whole
    /// capped. The one form both the prompt block and the structured argument are built
    /// from, so the two can never differ in what they reveal.
    public func sanitized() -> ScreenContext {
        var budget = Self.totalLimit
        var out: [Field] = []
        for field in fields {
            let label = Self.clip(SecretRedactor.redact(field.label), 80)
            // A `.secret` field is kept whatever the budget: it carries no value, and its
            // presence is what stops the screen's contents being sent at all.
            guard let raw = field.value else {
                out.append(Field(label: label, value: nil))
                continue
            }
            guard budget > label.count else { continue }
            let value = Self.clip(SecretRedactor.redact(raw), min(Self.fieldLimit, budget - label.count))
            out.append(Field(label: label, value: value))
            budget -= label.count + value.count
        }
        return ScreenContext(
            screenID: Self.clip(SecretRedactor.redact(screenID), 120),
            title: Self.clip(SecretRedactor.redact(title), 120),
            fields: out,
            // A clipped link is a broken one: over Zimmer's 2,048 it is dropped instead.
            deepLink: deepLink.map(SecretRedactor.redact).flatMap { $0.count <= 2_048 ? $0 : nil }
        )
    }

    static let truncation = "… [truncated]"

    static func clip(_ text: String, _ limit: Int) -> String {
        guard limit > 0 else { return "" }
        guard text.count > limit else { return text }
        let keep = max(0, limit - truncation.count)
        return String(text.prefix(keep)) + truncation
    }
}
