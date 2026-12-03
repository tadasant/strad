import Foundation

/// Which screen is on top, worked out from the screens themselves.
///
/// A screen registers its context when it appears, updates it in place as it changes, and
/// removes it when it goes. The one on top is the one registered most recently that is still
/// there: a sheet over the home screen registers after it and is removed before it, so
/// closing the sheet leaves the home screen on top again with no screen knowing about the
/// other. SwiftUI's preferences cannot do this job — a sheet or a full-screen cover is a
/// separate presentation, and a preference does not cross one.
///
/// Keyed by a token each screen instance holds, so two instances of one screen (the same
/// app opened twice in a session) are two entries.
public struct ScreenContextStack: Equatable, Sendable {
    private var entries: [(token: UUID, context: ScreenContext)] = []

    public init() {}

    /// Register, or update in place: an update does not move a screen to the top.
    public mutating func set(_ token: UUID, _ context: ScreenContext) {
        if let i = entries.firstIndex(where: { $0.token == token }) {
            entries[i].context = context
        } else {
            entries.append((token, context))
        }
    }

    public mutating func remove(_ token: UUID) {
        entries.removeAll { $0.token == token }
    }

    public var top: ScreenContext? { entries.last?.context }
    public var topToken: UUID? { entries.last?.token }
    public var count: Int { entries.count }

    public static func == (a: ScreenContextStack, b: ScreenContextStack) -> Bool {
        a.entries.map(\.token) == b.entries.map(\.token) && a.entries.map(\.context) == b.entries.map(\.context)
    }
}
