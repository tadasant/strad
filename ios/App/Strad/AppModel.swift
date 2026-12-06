import Foundation
import StradKit
import StradPlatform
import SwiftUI

/// What is on screen, and the one place the app's state changes. Screens read it and call
/// it; the rules it applies live in StradKit, where they are tested on Linux.
@MainActor
final class AppModel: ObservableObject {
    /// What a tap opened.
    enum Presented: Identifiable, Equatable {
        case app(Tile)
        case web(URL)

        var id: String {
            switch self {
            case let .app(tile): return "app:\(tile.id)"
            case let .web(url): return "web:\(url.absoluteString)"
            }
        }
    }

    @Published private(set) var home: HomeScreen
    @Published private(set) var serverURL: URL?
    @Published private(set) var signedIn = false
    @Published var presented: Presented?
    @Published var signInError: String?
    @Published private(set) var signingIn = false
    /// Open the console and links in Safari itself rather than in the app's browser view.
    @Published var openWebInSafari: Bool {
        didSet { defaults.set(openWebInSafari, forKey: Keys.openInSafari) }
    }

    let isFixture: Bool
    private let homeStore: HomeStore
    private let defaults: UserDefaults
    private let auth: AuthSession
    private let transport: HTTPTransport
    private let fixtureSlugs: [String]

    private enum Keys {
        static let server = "strad.server"
        static let openInSafari = "strad.openWebInSafari"
    }

    init(isFixture: Bool = AppConfiguration.isFixture) {
        self.isFixture = isFixture
        self.homeStore = isFixture ? InMemoryHomeStore() : UserDefaultsHomeStore()
        self.defaults = isFixture ? UserDefaults(suiteName: "strad.fixture") ?? .standard : .standard
        self.transport = URLSessionTransport()
        self.fixtureSlugs = AppConfiguration.fixtureSlugs
        self.auth = AuthSession(
            store: isFixture ? InMemoryTokenStore() : KeychainTokenStore(),
            transport: transport
        )
        self.home = HomeScreen.decode(homeStore.load()) ?? HomeScreen.seed(apps: Self.seedApps)
        self.serverURL = ServerURL.parse(defaults.string(forKey: Keys.server)) ?? AppConfiguration.defaultBaseURL
        self.openWebInSafari = defaults.bool(forKey: Keys.openInSafari)
        if isFixture {
            serverURL = serverURL ?? URL(string: "https://strad.invalid")
            signedIn = true
        }
        Task { await refreshSignedIn() }
    }

    // MARK: Home screen

    private static var seedApps: [String] {
        AppConfiguration.fixtureSeed ?? AppConfiguration.defaultApps
    }

    /// Every edit goes through here, so it is saved exactly when a person changed something.
    func edit(_ change: (inout HomeScreen) -> Void) {
        var copy = home
        change(&copy)
        guard copy != home else { return }
        home = copy
        homeStore.save(copy.encoded())
    }

    func resetHome() {
        edit { $0 = HomeScreen.seed(apps: Self.seedApps) }
    }

    // MARK: Opening

    func open(_ tile: Tile) {
        switch tile.kind {
        case .app:
            presented = .app(tile)
        case .console, .link:
            guard let url = tile.webURL(base: serverURL) else {
                signInError = StradError.noServer.description
                return
            }
            openWeb(url)
        }
    }

    func openWeb(_ url: URL) {
        if openWebInSafari {
            UIApplication.shared.open(url)
        } else {
            presented = .web(url)
        }
    }

    func open(_ link: StradLink) {
        guard let tile = link.tile(on: home) else { return }
        presented = nil
        // A new cover on the next turn, so one that is up is dismissed first.
        Task { @MainActor in self.open(tile) }
    }

    func handle(url: URL) {
        if isFixture, url.absoluteString == Self.fixtureZimmerAnswer {
            ZimmerModel.shared.answerHeldFixtureCall()
            return
        }
        if let link = StradLink(url: url) { open(link) }
    }

    /// A fixture run's UI tests open this to let the fixture Zimmer's held send answer
    /// (`-StradFixtureZimmerHold`). Not a `StradLink`: it names no screen.
    static let fixtureZimmerAnswer = "strad://fixture/zimmer/answer"

    // MARK: Server and sign-in

    func setServer(_ raw: String) -> Bool {
        guard let url = ServerURL.parse(raw) else { return false }
        defaults.set(url.absoluteString, forKey: Keys.server)
        serverURL = url
        Task { await refreshSignedIn() }
        return true
    }

    func refreshSignedIn() async {
        if isFixture { signedIn = true; return }
        guard let serverURL else { signedIn = false; return }
        signedIn = await auth.isSignedIn(to: serverURL)
    }

    func signIn() async {
        guard let serverURL else { signInError = StradError.noServer.description; return }
        if isFixture { signedIn = true; return }
        signingIn = true
        defer { signingIn = false }
        do {
            try await auth.signIn(origin: serverURL) { url in
                try await WebAuthPresenter.shared.present(url)
            }
            signInError = nil
        } catch {
            signInError = (error as? StradError)?.description ?? error.localizedDescription
        }
        await refreshSignedIn()
    }

    func signOut() async {
        await auth.signOut()
        await refreshSignedIn()
    }

    // MARK: MCP

    /// The MCP client for one app's slug, or for every slug the grant reaches (`nil`).
    func caller(for slug: String?) -> MCPCaller? {
        caller(servers: slug.map { [$0] } ?? [])
    }

    /// A caller scoped to `servers` (`?servers=`); empty is bare `/mcp`, every entitled slug.
    func caller(servers: [String]) -> MCPCaller? {
        if isFixture { return FixtureStrad(slugs: fixtureSlugs, selected: servers) }
        guard let serverURL else { return nil }
        let auth = self.auth
        return MCPHTTPClient(origin: serverURL, servers: servers, transport: transport) { forceRefresh in
            forceRefresh ? try await auth.refresh().accessToken : try await auth.accessToken()
        }
    }

    /// Every app the grant reaches: one `tools/list` over bare `/mcp`, which strad answers
    /// for every entitled slug at once.
    func discoverApps() async throws -> [DiscoveredApp] {
        guard let caller = caller(for: nil) else { throw StradError.noServer }
        do {
            let tools = try await caller.listTools()
            let found = DiscoveredApp.from(tools: tools)
            // The names come from the apps' own resource listings, asked of those slugs
            // only. They are a nicety: a listing that fails leaves the picker on slugs.
            guard !found.isEmpty, let scoped = self.caller(servers: found.map(\.slug)) else { return found }
            let resources = (try? await scoped.listResources()) ?? []
            return DiscoveredApp.from(tools: tools, resources: resources)
        } catch StradError.unauthorized {
            await refreshSignedIn()
            throw StradError.unauthorized
        }
    }

    /// The model's view of a sign-in that just failed mid-call.
    func noteUnauthorized() {
        Task { await refreshSignedIn() }
    }
}
