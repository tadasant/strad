import StradKit
import SwiftUI

/// Every screen's context, and which one is on top: `ScreenContextStack` (StradKit, tested
/// on Linux), observed. One for the process, because the Zimmer button reads it from its
/// own window.
@MainActor
final class ScreenContextStore: ObservableObject {
    static let shared = ScreenContextStore()

    @Published private(set) var stack = ScreenContextStack()
    /// A screen whose contents are not in its view state (an app's page) reads them when
    /// the button asks, not on every change.
    private var probes: [UUID: ScreenContentProbe] = [:]

    func set(_ token: UUID, _ context: ScreenContext, probe: ScreenContentProbe?) {
        stack.set(token, context)
        probes[token] = probe
    }

    func remove(_ token: UUID) {
        stack.remove(token)
        probes[token] = nil
    }

    /// The top screen's context, with whatever its probe reads now appended.
    func capture() async -> ScreenContext? {
        guard var context = stack.top else { return nil }
        if let token = stack.topToken, let probe = probes[token] {
            context.fields += await probe.read()
        }
        return context
    }
}

/// Reads what a screen shows when the Zimmer button opens, for content that is not in the
/// screen's SwiftUI state. Held by reference so a screen can hand one over once.
@MainActor
final class ScreenContentProbe {
    var read: @MainActor () async -> [ScreenContext.Field]

    init(read: @escaping @MainActor () async -> [ScreenContext.Field] = { [] }) {
        self.read = read
    }
}

extension View {
    /// Declare what this screen is, for the Zimmer button. Every screen calls this once at
    /// its root; the button reads whichever is on top and knows nothing about any of them.
    ///
    /// Describe what is ON the screen in words an agent could act on. A value the screen
    /// shows as a credential goes in as `.secret(label)` and is never read; everything else
    /// is passed through `SecretRedactor` and capped before it leaves the phone.
    func screenContext(_ context: ScreenContext, probe: ScreenContentProbe? = nil) -> some View {
        modifier(ScreenContextModifier(context: context, probe: probe))
    }
}

private struct ScreenContextModifier: ViewModifier {
    let context: ScreenContext
    let probe: ScreenContentProbe?
    @State private var token = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { ScreenContextStore.shared.set(token, context, probe: probe) }
            .onChange(of: context) { _, updated in ScreenContextStore.shared.set(token, updated, probe: probe) }
            .onDisappear { ScreenContextStore.shared.remove(token) }
    }
}
