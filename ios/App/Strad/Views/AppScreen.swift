import StradKit
import SwiftUI
import WebKit

/// One open app: a thin bar, then the app's own page, rendered by `AppWebView`.
struct AppScreen: View {
    let tile: Tile
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var state: LoadState = .loading
    /// A link the app opened, shown ON TOP of it, so leaving for a page and coming back
    /// keeps the app where it was.
    @State private var link: OpenedLink?
    /// Automatic reloads after the page's process died, this time the app was opened.
    @State private var crashReloads = 0
    /// Reads the page's visible text when the Zimmer button opens.
    @State private var probe = ScreenContentProbe()
    /// The tile's name, once the open app has given it its own (`adoptAppTitle`). `tile`
    /// is the copy taken when the screen opened.
    @State private var adoptedTitle: String?

    struct OpenedLink: Identifiable {
        let url: URL
        var id: String { url.absoluteString }
    }

    enum LoadState {
        case loading
        case ready(MCPApp, MCPCaller)
        case failed(String, signIn: Bool)
    }

    var body: some View {
        NavigationStack {
            Group {
                switch state {
                case .loading:
                    ProgressView("Opening \(name)…").frame(maxWidth: .infinity, maxHeight: .infinity)
                case let .ready(app, caller):
                    AppWebView(
                        app: app,
                        caller: caller,
                        theme: colorScheme == .dark ? "dark" : "light",
                        probe: probe,
                        openLink: { url in show(url) },
                        onTerminate: {
                            // One automatic reload. A page that kills its process every time it
                            // loads would otherwise reload, and re-run its opening tool, forever.
                            if crashReloads < 1 {
                                crashReloads += 1
                                Task { await load() }
                            } else {
                                state = .failed("\(name) stopped responding. Try again, or open it in the browser.", signIn: false)
                            }
                        }
                    )
                    .ignoresSafeArea(edges: .bottom)
                    .accessibilityIdentifier("app-web-view")
                case let .failed(message, signIn):
                    VStack(spacing: 14) {
                        Image(systemName: "exclamationmark.triangle").font(.largeTitle).foregroundStyle(Theme.muted)
                        Text(message).multilineTextAlignment(.center).foregroundStyle(Theme.ink)
                        if signIn {
                            Button("Sign in") { Task { await model.signIn(); await load() } }.buttonStyle(.borderedProminent)
                        } else {
                            Button("Try again") { Task { await load() } }
                        }
                        if let url = tile.webURL(base: model.serverURL) {
                            Button("Open in the browser") { show(url) }
                        }
                    }
                    .padding(32)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Theme.ground.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("close-app")
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button { Task { await load() } } label: { Label("Reload", systemImage: "arrow.clockwise") }
                        if let url = tile.webURL(base: model.serverURL) {
                            Button { UIApplication.shared.open(url) } label: { Label("Open in Safari", systemImage: "safari") }
                        }
                    } label: { Image(systemName: "ellipsis.circle") }
                }
            }
        }
        .task { await load() }
        .screenContext(screenContext, probe: probe)
        .sheet(item: $link) { opened in
            SafariView(url: opened.url).ignoresSafeArea().screenContext(.web(opened.url, base: model.serverURL))
        }
    }

    /// For the Zimmer button: which app, and how far it got. The page's own text is read by
    /// `probe` when the button opens.
    private var screenContext: ScreenContext {
        let status: String
        switch state {
        case .loading: status = "opening"
        case let .ready(app, _): status = "open" + (app.title.map { ", the app calls itself \"\($0)\"" } ?? "")
        case let .failed(message, _): status = "failed: \(message)"
        }
        return ScreenContext(screenID: "app:\(tile.slug ?? tile.id)", title: title, fields: [
            .text("View", "AppScreen (ios/App/Strad/Views/AppScreen.swift), hosting the MCP App that the strad server \(tile.slug ?? "?") ships (its ui:// page, in a sandboxed web view)"),
            .text("App slug", tile.slug ?? "?"),
            .text("Status", status),
        ], deepLink: tile.slug.map { StradLink.app(slug: $0).url.absoluteString })
    }

    /// One link at a time, and none while one is up: a page cannot stack browsers on the
    /// person, whatever it asks for.
    private func show(_ url: URL) {
        guard link == nil else { return }
        if model.openWebInSafari {
            UIApplication.shared.open(url)
        } else {
            link = OpenedLink(url: url)
        }
    }

    /// The tile's name as it stands now.
    private var name: String { adoptedTitle ?? tile.title }

    private var title: String {
        if case let .ready(app, _) = state, let title = app.title, app.isDerivedTitle(name) { return title }
        return name
    }

    private func load() async {
        guard let slug = tile.slug else { return }
        guard model.signedIn else {
            state = .failed("Sign in to strad to open \(name).", signIn: true)
            return
        }
        guard let caller = model.caller(for: slug) else {
            state = .failed(StradError.noServer.description, signIn: false)
            return
        }
        state = .loading
        do {
            let app = try await MCPApp.load(slug: slug, from: caller)
            state = .ready(app, caller)
            // A tile named after the slug or the opening tool takes the app's own name, on
            // the home screen too. A name the person chose is theirs and stays.
            var adopted: String?
            model.edit { adopted = $0.adoptAppTitle(id: tile.id, app: app) }
            if let adopted { adoptedTitle = adopted }
        } catch StradError.unauthorized {
            model.noteUnauthorized()
            state = .failed(StradError.unauthorized.description, signIn: true)
        } catch {
            state = .failed((error as? StradError)?.description ?? error.localizedDescription, signIn: false)
        }
    }
}

/// The page, in a web view that is a sandbox of its own making:
///
/// - **No origin of strad's.** The page is handed over whole with `loadSimulatedRequest`, at
///   a `.invalid` address nothing is fetched from, and the data store is non-persistent, so
///   it holds no cookie, no storage and no credential. The OAuth token never enters the web
///   view; tool calls go out through the bridge, natively.
/// - **The console's policy, as a header.** The simulated response carries the frame CSP
///   (`AppHost.responseHeaders`): `sandbox` without `allow-same-origin` (an opaque origin),
///   nothing connects, nothing frames, nothing submits, and images, fonts and media come
///   from the resource's declared https origins only. `AppHost.preparedHTML` repeats it as
///   the document's first bytes.
/// - **One document.** Every navigation after the first is refused, except a move to a
///   fragment of it; a link the person taps (or `ui/open-link`) opens on top of the app, in
///   the browser view or Safari.
/// - **The bridge.** `AppBridge.bridgeScript` at document start; the page's messages arrive
///   on `stradHost`, from the main frame only, and replies go back through `__stradDeliver`.
struct AppWebView: UIViewRepresentable {
    let app: MCPApp
    let caller: MCPCaller
    let theme: String
    /// Pointed at this web view, so the Zimmer button can read what the page shows.
    let probe: ScreenContentProbe
    let openLink: @MainActor (URL) -> Void
    /// The page's web content process died: the bridge is closed, so load the app again.
    let onTerminate: @MainActor () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(openLink: openLink, onTerminate: onTerminate) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.dataDetectorTypes = []
        configuration.allowsInlineMediaPlayback = true
        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(source: AppBridge.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.add(WeakMessageHandler(context.coordinator), name: AppBridge.handlerName)
        configuration.userContentController = controller

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        context.coordinator.start(webView: webView, app: app, caller: caller, theme: theme)
        probe.read = { [weak webView] in
            guard let webView else { return [] }
            return await Self.visibleText(of: webView).map { [.text("Text on the app's page", $0)] } ?? []
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    /// The page's rendered text (`innerText`: what is drawn, never what is typed into a
    /// field), at most 4,000 characters. Read from the host in a content world of the app's
    /// own, not through the bridge, so the page neither sees the request nor can answer it
    /// with a getter of its own.
    @MainActor
    static func visibleText(of webView: WKWebView) async -> String? {
        let script = "(document.body ? document.body.innerText : '').slice(0, 4000)"
        // A page whose process is busy must not hold the Zimmer button up: after a second,
        // the sheet opens without the page's text. Whichever answers first wins.
        return await withCheckedContinuation { continuation in
            let answer = FirstAnswer(continuation)
            webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { result in
                let text = (try? result.get() as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                answer.give(text?.isEmpty == false ? text : nil)
            }
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                answer.give(nil)
            }
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: AppBridge.handlerName)
        coordinator.stop()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        private let openLink: @MainActor (URL) -> Void
        private let onTerminate: @MainActor () -> Void
        private let handle = WebViewHandle()
        private var bridge: AppBridge?
        private var document = URL(string: "about:blank")!
        private var firstDocumentRequested = false

        init(openLink: @escaping @MainActor (URL) -> Void, onTerminate: @escaping @MainActor () -> Void) {
            self.openLink = openLink
            self.onTerminate = onTerminate
        }

        func start(webView: WKWebView, app: MCPApp, caller: MCPCaller, theme: String) {
            handle.webView = webView
            let handle = self.handle
            let openLink = self.openLink
            bridge = AppBridge(
                app: app,
                caller: caller,
                theme: theme,
                deliver: { json in await handle.deliver(json) },
                openLink: { url in await MainActor.run { openLink(url) } }
            )
            document = AppHost.documentURL(slug: app.slug)
            let response = HTTPURLResponse(
                url: document,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: AppHost.responseHeaders(domains: app.domains)
            )!
            webView.loadSimulatedRequest(
                URLRequest(url: document),
                response: response,
                responseData: Data(AppHost.preparedHTML(app.html, domains: app.domains).utf8)
            )
        }

        func stop() {
            let bridge = self.bridge
            Task { await bridge?.close() }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let body = message.body as? String, let bridge else { return }
            Task { await bridge.receive(body) }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            let isMain = navigationAction.targetFrame?.isMainFrame ?? false
            let initial = isMain && !firstDocumentRequested
            if AppHost.allowsNavigation(to: navigationAction.request.url, document: document, isMainFrame: isMain, isInitialLoad: initial) {
                if initial { firstDocumentRequested = true }
                return .allow
            }
            // A link the person tapped leaves the app; anything else the page tried is dropped.
            if navigationAction.navigationType == .linkActivated, let url = AppHost.externalLink(navigationAction.request.url?.absoluteString) {
                openLink(url)
            }
            return .cancel
        }

        /// `target="_blank"` (every plain link, by the injected `<base>`) and `window.open`.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            let url = navigationAction.request.url
            // An in-page anchor (`<a href="#x">`, sent here by the injected `<base>`): move
            // the page itself, as a browser would.
            if AppHost.isSameDocument(url, document), let fragment = url?.fragment {
                let literal = JSONValue.string(fragment).jsonString
                webView.evaluateJavaScript("location.hash = \(literal);", completionHandler: nil)
                return nil
            }
            if let url = AppHost.externalLink(url?.absoluteString) {
                openLink(url)
            }
            return nil
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            stop()
            onTerminate()
        }
    }
}

/// Resumes a continuation once, with whichever answer comes first.
@MainActor
final class FirstAnswer {
    private var continuation: CheckedContinuation<String?, Never>?
    init(_ continuation: CheckedContinuation<String?, Never>) { self.continuation = continuation }
    func give(_ value: String?) {
        continuation?.resume(returning: value)
        continuation = nil
    }
}

/// The web view, held weakly, reachable from the bridge's `@Sendable` delivery.
@MainActor
final class WebViewHandle {
    weak var webView: WKWebView?

    func deliver(_ json: String) {
        webView?.evaluateJavaScript(AppBridge.deliveryScript(json), completionHandler: nil)
    }
}

/// `WKUserContentController` retains its handlers; this keeps it from retaining the coordinator.
@MainActor
final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?
    init(_ target: any WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
