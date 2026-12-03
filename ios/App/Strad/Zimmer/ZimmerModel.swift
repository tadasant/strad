import Foundation
import StradKit
import StradPlatform
import SwiftUI

/// The Zimmer button's state: where Zimmer is, whether the app is connected to it, whether
/// the button shows, and the one call it makes.
///
/// One instance for the process (`shared`), because two windows read it: the app's own and
/// the overlay window the button lives in (`ZimmerOverlay`), which is not under the app's
/// view tree. The logic it applies — discovery, the sign-in, the call, the context — is
/// StradKit's, tested on Linux.
@MainActor
final class ZimmerModel: ObservableObject {
    static let shared = ZimmerModel()

    @Published private(set) var baseURL: URL?
    @Published private(set) var connected = false
    @Published private(set) var connecting = false
    @Published var connectError: String?
    /// Settings → "Show the Zimmer button". On by default.
    @Published var showButton: Bool {
        // A fixture run keeps it in memory, so one run's choice never hides the button from
        // the next.
        didSet { if !isFixture { defaults.set(showButton, forKey: Keys.showButton) } }
    }

    let isFixture: Bool
    private let defaults: UserDefaults
    private let transport: HTTPTransport
    private let auth: AuthSession
    private let fixture = FixtureZimmer()

    private enum Keys {
        static let server = "zimmer.server"
        static let showButton = "zimmer.showButton"
    }

    init(isFixture: Bool = AppConfiguration.isFixture) {
        self.isFixture = isFixture
        self.defaults = isFixture ? UserDefaults(suiteName: "strad.fixture") ?? .standard : .standard
        self.transport = URLSessionTransport()
        self.auth = AuthSession(
            store: isFixture ? InMemoryTokenStore() : KeychainTokenStore(account: "zimmer.sign-in"),
            transport: transport,
            client: .zimmer(fixedClientID: AppConfiguration.zimmerClientID ?? ZimmerConnection.builtInClientID),
            locate: OAuthDiscovery.discover
        )
        self.showButton = isFixture ? true : (defaults.object(forKey: Keys.showButton) as? Bool ?? true)
        self.baseURL = ServerURL.parse(defaults.string(forKey: Keys.server)) ?? AppConfiguration.zimmerDefaultBaseURL
        if isFixture {
            baseURL = baseURL ?? FixtureZimmer.origin
            connected = true
        }
        Task { await refreshConnected() }
    }

    /// A new address ends the connection to the old one, revoked there (best effort), so a
    /// grant is never left behind on a Zimmer the phone no longer talks to.
    func setServer(_ raw: String) -> Bool {
        guard let url = ServerURL.parse(raw) else { return false }
        let previous = baseURL
        defaults.set(url.absoluteString, forKey: Keys.server)
        baseURL = url
        connected = isFixture
        Task {
            if !isFixture, previous != url {
                let held = await auth.signIn
                if let held, held.origin != url { await auth.signOut() }
            }
            await refreshConnected()
        }
        return true
    }

    func refreshConnected() async {
        if isFixture { connected = true; return }
        guard let baseURL else { connected = false; return }
        connected = await auth.isSignedIn(to: baseURL)
    }

    /// Discover Zimmer's authorization server, register, run the sheet, keep the tokens.
    func connect() async {
        guard let baseURL else { connectError = "Set Zimmer's address first."; return }
        if isFixture { connected = true; return }
        connecting = true
        defer { connecting = false }
        do {
            try await auth.signIn(origin: baseURL) { url in
                try await WebAuthPresenter.shared.present(url)
            }
            connectError = nil
        } catch {
            connectError = Self.describe(error)
        }
        await refreshConnected()
    }

    /// Revoke the grant at Zimmer (best effort) and forget it on this phone.
    func disconnect() async {
        await auth.signOut()
        await refreshConnected()
    }

    /// Start a Quick Router session with the person's words and the screen they were on.
    func send(_ call: QuickRouterCall) async throws -> QuickRouterOutcome {
        guard let baseURL else { throw StradError.signIn("Set Zimmer's address first.") }
        let caller: MCPCaller
        if isFixture {
            caller = fixture
        } else {
            // The stored grant must be for THIS address: right after the address changes,
            // the old Zimmer's token would otherwise go to the new one.
            guard await auth.isSignedIn(to: baseURL) else {
                await refreshConnected()
                throw StradError.signIn("Connect this phone to \(baseURL.host ?? "Zimmer") first.")
            }
            let auth = self.auth
            caller = MCPHTTPClient(url: ZimmerConnection.endpoint(origin: baseURL), transport: transport) { forceRefresh in
                forceRefresh ? try await auth.refresh().accessToken : try await auth.accessToken()
            }
        }
        do {
            let result = try await caller.callTool(name: QuickRouterCall.toolName, arguments: call.arguments())
            return try QuickRouterOutcome.from(result: result, origin: baseURL)
        } catch StradError.unauthorized {
            await refreshConnected()
            throw StradError.signIn("Zimmer no longer accepts this phone's connection. Connect again.")
        }
    }

    static func describe(_ error: Error) -> String {
        let text = (error as? StradError)?.description ?? error.localizedDescription
        // StradError speaks of strad; these calls went to Zimmer.
        return text.replacingOccurrences(of: "Couldn't reach strad", with: "Couldn't reach Zimmer")
            .replacingOccurrences(of: "strad answered", with: "Zimmer answered")
            .replacingOccurrences(of: "strad sent", with: "Zimmer sent")
    }
}
