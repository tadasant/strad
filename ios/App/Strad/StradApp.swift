import AppIntents
import StradKit
import SwiftUI
import UIKit

@main
struct StradApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            HomeView()
                .environmentObject(model)
                .onOpenURL { model.handle(url: $0) }
                .onReceive(NotificationCenter.default.publisher(for: .stradOpenLink)) { note in
                    if let url = note.object as? URL { model.handle(url: url) }
                }
                .onAppear {
                    if let url = PendingLink.take() { model.handle(url: url) }
                    #if DEBUG
                    if let slug = AppConfiguration.fixtureOpen { model.open(.app(slug: slug)) }
                    #endif
                }
                .onChange(of: model.home) { _, home in QuickActions.publish(home) }
                .task { QuickActions.publish(model.home) }
        }
    }
}

extension Notification.Name {
    static let stradOpenLink = Notification.Name("strad.openLink")
}

/// A link that arrived before the window was up (a quick action at cold launch, a Shortcut).
@MainActor
enum PendingLink {
    private static var url: URL?
    static func set(_ url: URL) {
        Self.url = url
        NotificationCenter.default.post(name: .stradOpenLink, object: url)
    }
    static func take() -> URL? {
        defer { url = nil }
        return url
    }
}

/// Home-screen quick actions: the first four tiles, each a `strad://tile/<id>` link.
@MainActor
enum QuickActions {
    static func publish(_ home: HomeScreen) {
        UIApplication.shared.shortcutItems = home.tiles.prefix(4).map { tile in
            UIApplicationShortcutItem(
                type: "strad.tile",
                localizedTitle: tile.title,
                localizedSubtitle: tile.slug,
                icon: UIApplicationShortcutIcon(systemImageName: tile.symbolName),
                userInfo: ["url": StradLink.tile(id: tile.id).url.absoluteString as NSString]
            )
        }
    }

    static func url(of item: UIApplicationShortcutItem) -> URL? {
        (item.userInfo?["url"] as? String).flatMap(URL.init(string:))
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        if let item = options.shortcutItem, let url = QuickActions.url(of: item) {
            PendingLink.set(url)
        }
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    /// The Zimmer button's window, over every screen (`ZimmerOverlay`). SwiftUI still makes
    /// the app's own window for this scene; this adds one above it.
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        ZimmerOverlay.install(in: windowScene)
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem) async -> Bool {
        guard let url = QuickActions.url(of: shortcutItem) else { return false }
        PendingLink.set(url)
        return true
    }
}

/// "Open strad app" in Shortcuts and Siri: opens the app with that slug.
struct OpenStradAppIntent: AppIntent {
    static let title: LocalizedStringResource = "Open strad app"
    static var description: IntentDescription { IntentDescription("Opens a strad app by its slug, like trip-board.") }
    static var openAppWhenRun: Bool { true }

    @Parameter(title: "App slug")
    var slug: String

    @MainActor
    func perform() async throws -> some IntentResult {
        let cleaned = slug.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard Tile.isValidSlug(cleaned) else {
            throw StradError.signIn("\(slug) is not a strad slug.")
        }
        PendingLink.set(StradLink.app(slug: cleaned).url)
        return .result()
    }
}

struct StradShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: OpenStradAppIntent(), phrases: ["Open \(.applicationName) app"], shortTitle: "Open strad app", systemImageName: "square.grid.2x2")
    }
}
