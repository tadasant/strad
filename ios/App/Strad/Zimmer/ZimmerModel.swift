import Combine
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
    /// The phone's client certificate for Zimmer's edge (Settings → Zimmer client certificate).
    @Published private(set) var certificateState: ClientCertificateState = .none
    /// Settings → "Show the Zimmer button". On by default.
    @Published var showButton: Bool {
        // A fixture run keeps it in memory, so one run's choice never hides the button from
        // the next.
        didSet { if !isFixture { defaults.set(showButton, forKey: Keys.showButton) } }
    }

    let isFixture: Bool
    private let defaults: UserDefaults
    /// Zimmer's OAuth calls (discovery, `/oauth/token`, `/oauth/revoke`) on Zimmer's address,
    /// which asks for no certificate, so this session presents none.
    private let transport: HTTPTransport
    /// The MCP call alone, on its own URLSession. Zimmer's address and its zone-mTLS host are
    /// both under `*.tadasant.com` and both Cloudflare, so one session could coalesce `/mcp`
    /// onto the HTTP/2 connection opened to Zimmer's address without a certificate, and every
    /// call would be the WAF's 403. Sessions never share connections. This one presents the
    /// certificate to `ClientCertificateProfile.hosts` only, and keeps no cookies.
    private let mcpTransport: HTTPTransport
    private let auth: AuthSession
    private let fixture = FixtureZimmer(failing: AppConfiguration.fixtureZimmerFailures, held: AppConfiguration.fixtureZimmerHeld)
    /// The Zimmer button's sends. Held here, not by the composer, so a send outlives the sheet
    /// that made it, and its failure can reopen the sheet from the overlay.
    private(set) var outbox: AskZimmerOutbox!
    /// Fires once per send that fails; the overlay presents it when no sheet is up.
    let sendFailed = PassthroughSubject<Void, Never>()
    /// The composer is being dismissed (Close, or a swipe not yet let go of). A failure is
    /// left for the overlay while it is, and the composer looks again if the swipe springs back.
    @Published var composerLeaving = false
    /// A fixture run's `-StradFixtureZimmerHold` release (see `init`).
    private var fixtureRelease: AnyCancellable?
    /// Zimmer's `/mcp` is reached on its zone-mTLS host (`ZimmerRoute`), whose edge admits this
    /// phone by the client certificate whose key is in its Secure Enclave.
    let certificates: ClientCertificateStore

    private enum Keys {
        static let server = "zimmer.server"
        static let showButton = "zimmer.showButton"
    }

    init(isFixture: Bool = AppConfiguration.isFixture) {
        self.isFixture = isFixture
        self.defaults = isFixture ? UserDefaults(suiteName: "strad.fixture") ?? .standard : .standard
        let certificates: ClientCertificateStore = isFixture
            ? FixtureClientCertificateStore(start: AppConfiguration.fixtureClientCertificate)
            : KeychainClientCertificateStore()
        self.certificates = certificates
        self.transport = URLSessionTransport()
        self.mcpTransport = URLSessionTransport(clientCertificate: ClientCertificatePresenter {
            certificates.credential()
        })
        self.auth = AuthSession(
            store: isFixture ? InMemoryTokenStore() : KeychainTokenStore(account: "zimmer.sign-in"),
            transport: transport,
            client: .zimmer(clientID: AppConfiguration.zimmerClientID ?? ZimmerConnection.builtInClientID),
            locate: OAuthDiscovery.discover
        )
        self.showButton = isFixture ? true : (defaults.object(forKey: Keys.showButton) as? Bool ?? true)
        self.baseURL = ServerURL.parse(defaults.string(forKey: Keys.server)) ?? AppConfiguration.zimmerDefaultBaseURL
        if isFixture {
            baseURL = baseURL ?? FixtureZimmer.origin
            connected = true
        }
        certificateState = certificates.state()
        outbox = AskZimmerOutbox(
            send: { [unowned self] call in try await self.sendInBackground(call) },
            describe: { Self.describe($0) }
        )
        outbox.onChange = { [unowned self] in self.objectWillChange.send() }
        outbox.onFailure = { [unowned self] in self.sendFailed.send() }
        if isFixture, AppConfiguration.fixtureZimmerHeld {
            // `-StradFixtureZimmerHold`: a held send answers when the app is active again after
            // the background, which a UI test does with the Home button and `activate()`.
            // Only after a real `didEnterBackground`, since the launch makes the app active
            // too. On `didBecomeActive`, not `willEnterForeground`: the answer then comes
            // after the overlay's own `didBecomeActive` look for a pending failure, so a
            // failure reopens the sheet through `sendFailed`, the route a person's phone
            // takes. Not a URL: `XCUIApplication.open(_:)` relaunches the app, held send and
            // all. A return with nothing held is kept for the next send (`FixtureZimmer`).
            let fixture = self.fixture
            let center = NotificationCenter.default
            fixtureRelease = center.publisher(for: UIApplication.didEnterBackgroundNotification)
                .flatMap { _ in center.publisher(for: UIApplication.didBecomeActiveNotification).first() }
                .sink { _ in Task { await fixture.answer() } }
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

    /// Discover Zimmer's authorization server, run the sheet as `strad-ios`, keep the tokens.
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

    /// Send `draft` and return at once: the composer moves on, and the outcome comes back
    /// through `outbox`.
    func submit(_ draft: AskZimmerDraft) {
        outbox.submit(draft)
    }

    /// `send`, with time to finish if the person leaves the app while it is out. Without it,
    /// iOS suspends the app mid-call and the send fails as a timeout on return.
    private func sendInBackground(_ call: QuickRouterCall) async throws -> QuickRouterOutcome {
        let time = BackgroundTime()
        time.begin()
        defer { time.end() }
        return try await send(call)
    }

    /// Start a Quick Router session with the person's words and the screen they were on.
    func send(_ call: QuickRouterCall) async throws -> QuickRouterOutcome {
        guard let baseURL else { throw StradError.signIn("Set Zimmer's address first.") }
        let caller: MCPCaller
        var edge = ZimmerEdge.none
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
            // Only the MCP call moves to the zone-mTLS host; the grant, discovery and the
            // session links stay on `baseURL`.
            let route = ZimmerConnection.route(origin: baseURL, mcpOverride: AppConfiguration.zimmerMCPBaseURL)
            edge = route.edge
            // Behind an edge, its refusal gets its own answer whether or not a certificate is
            // installed: the zone-mTLS WAF's 403, or Access's 401, is not Zimmer's. Counted as
            // Zimmer's, it would spend a refresh and ask the person to connect again, which
            // cannot get past the edge. Any other Zimmer has no edge in front, and every 401
            // is its own.
            caller = MCPHTTPClient(url: route.endpoint, transport: mcpTransport, edge: route.edge) { forceRefresh in
                forceRefresh ? try await auth.refresh().accessToken : try await auth.accessToken()
            }
        }
        do {
            let result = try await caller.callTool(name: QuickRouterCall.toolName, arguments: call.arguments())
            return try QuickRouterOutcome.from(result: result, origin: baseURL)
        } catch StradError.unauthorized {
            await refreshConnected()
            throw StradError.signIn("Zimmer no longer accepts this phone's connection. Connect again.")
        } catch let StradError.hostNotAllowed(host) {
            // The edge passed the certificate; Zimmer refused the host it was reached on.
            throw StradError.signIn(ClientCertificateEnrollment.explainUnlistedHost(host))
        } catch let StradError.edgeRefused(status) {
            refreshCertificateState()
            throw StradError.signIn(ClientCertificateEnrollment.explainRefusal(status: status, edge: edge, state: certificateState))
        }
    }

    // MARK: The client certificate

    func refreshCertificateState() {
        certificateState = certificates.state()
    }

    /// A PEM request for a new Secure Enclave key under `commonName`.
    func certificateRequest(commonName: String) throws -> String {
        defer { refreshCertificateState() }
        return try certificates.certificateRequest(commonName: commonName)
    }

    func installCertificate(_ data: Data) throws {
        defer { refreshCertificateState() }
        _ = try certificates.installCertificate(data)
    }

    func importPKCS12(_ data: Data, password: String) throws {
        defer { refreshCertificateState() }
        _ = try certificates.importPKCS12(data, password: password)
    }

    func removeCertificate() {
        certificates.remove()
        refreshCertificateState()
    }

    static func describe(_ error: Error) -> String {
        let text = (error as? StradError)?.description ?? error.localizedDescription
        // StradError speaks of strad; these calls went to Zimmer.
        return text.replacingOccurrences(of: "Couldn't reach strad", with: "Couldn't reach Zimmer")
            .replacingOccurrences(of: "strad answered", with: "Zimmer answered")
            .replacingOccurrences(of: "strad sent", with: "Zimmer sent")
    }
}

/// One stretch of background execution, ended once: by the call finishing or by iOS
/// running out of time, whichever is first.
@MainActor
private final class BackgroundTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    func begin() {
        id = UIApplication.shared.beginBackgroundTask(withName: "Ask Zimmer") { [weak self] in
            self?.end()
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
