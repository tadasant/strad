import StradKit
import SwiftUI

/// The home screen: a grid of tiles, one tap to open each.
struct HomeView: View {
    @EnvironmentObject private var model: AppModel
    @State private var editing = false
    @State private var settings = false

    private let columns = [GridItem(.adaptive(minimum: 150), spacing: 14)]

    var body: some View {
        NavigationStack {
            ScrollView {
                if let badge = AppConfiguration.environment.badge {
                    Text(badge)
                        .font(.caption2.weight(.bold)).tracking(1.2)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Capsule().fill(Color.orange.opacity(0.18)))
                        .foregroundStyle(.orange)
                        .accessibilityIdentifier("environment-badge")
                }
                if !model.signedIn {
                    SignInCard()
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                }
                LazyVGrid(columns: columns, spacing: 14) {
                    ForEach(model.home.tiles) { tile in
                        Button { model.open(tile) } label: { TileView(tile: tile) }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("tile-\(tile.id)")
                            .contextMenu {
                                Button("Open") { model.open(tile) }
                                if let url = tile.webURL(base: model.serverURL) {
                                    Button("Open in Safari") { UIApplication.shared.open(url) }
                                }
                                Button("Remove", role: .destructive) { model.edit { $0.remove(id: tile.id) } }
                            }
                    }
                    Button { editing = true } label: { AddTileButton() }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("add-tile")
                }
                .padding(16)
                if model.home.tiles.isEmpty {
                    Text("Nothing here yet. Tap + to add an app or a page.")
                        .font(.footnote).foregroundStyle(Theme.muted)
                        .padding()
                }
            }
            .background(Theme.ground.ignoresSafeArea())
            .navigationTitle("strad")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Edit") { editing = true }.accessibilityIdentifier("edit-home")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { settings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                        .accessibilityIdentifier("settings")
                }
            }
            .screenContext(screenContext)
            .sheet(isPresented: $editing) { EditHomeView() }
            .sheet(isPresented: $settings) { SettingsView() }
            .fullScreenCover(item: $model.presented) { presented in
                switch presented {
                case let .app(tile): AppScreen(tile: tile)
                case let .web(url): SafariView(url: url).ignoresSafeArea().screenContext(.web(url, base: model.serverURL))
                }
            }
            .alert("strad", isPresented: Binding(get: { model.signInError != nil }, set: { if !$0 { model.signInError = nil } })) {
                Button("OK", role: .cancel) { model.signInError = nil }
            } message: {
                Text(model.signInError ?? "")
            }
        }
    }
}

extension HomeView {
    /// For the Zimmer button: the tiles in order, and whether strad is signed in.
    private var screenContext: ScreenContext {
        ScreenContext(screenID: "home", title: "strad home screen", fields: [
            .text("View", "HomeView (ios/App/Strad/Views/HomeView.swift): a grid of tiles, then an Add tile"),
            .text("Signed in to strad", model.signedIn ? "yes" : "no"),
            .text("Gateway", model.serverURL?.host ?? "none set"),
            .list("Tiles, in order", model.home.tiles.map { "\($0.title) (\(TileView.describe($0)))" }),
        ])
    }
}

extension ScreenContext {
    /// A console page or a web page, open in the in-app browser. The app cannot read the
    /// page (`SFSafariViewController` is out of process), so this is only where it is.
    static func web(_ url: URL, base: URL?) -> ScreenContext {
        let isConsole = base.map { ServerURL.origin(of: $0) == ServerURL.origin(of: url) } ?? false
        return ScreenContext(screenID: isConsole ? "console:\(url.path.isEmpty ? "/" : url.path)" : "web", title: isConsole ? "strad console" : (url.host ?? "Web page"), fields: [
            .text("View", "SafariView (ios/App/Strad/Views/SafariView.swift), an in-app browser the app cannot read"),
            .text(isConsole ? "Console page" : "Page", isConsole ? (url.path.isEmpty ? "/" : url.path) : "\(url.host ?? "")\(url.path)"),
        ], deepLink: isConsole ? StradLink.console(path: url.path.isEmpty ? "/" : url.path).url.absoluteString : nil)
    }
}

struct TileView: View {
    let tile: Tile

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Image(systemName: tile.symbolName)
                .font(.title2)
                .foregroundStyle(Theme.accent)
                .frame(width: 44, height: 44)
                .background(RoundedRectangle(cornerRadius: 12).fill(Theme.accent.opacity(0.12)))
            Spacer(minLength: 0)
            Text(tile.title)
                .font(.headline)
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 132, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 18).fill(Theme.card))
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Theme.hairline))
    }

    private var subtitle: String { Self.describe(tile) }

    static func describe(_ tile: Tile) -> String {
        switch tile.kind {
        case let .app(slug): return slug
        case let .console(path): return "console · \(path)"
        case let .link(url): return url.host ?? url.absoluteString
        }
    }
}

struct AddTileButton: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "plus").font(.title2)
            Text("Add").font(.subheadline)
        }
        .foregroundStyle(Theme.muted)
        .frame(maxWidth: .infinity, minHeight: 132)
        .background(RoundedRectangle(cornerRadius: 18).strokeBorder(Theme.hairline, style: StrokeStyle(lineWidth: 1.5, dash: [6, 5])))
    }
}

struct SignInCard: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Sign in to open apps").font(.headline).foregroundStyle(Theme.ink)
            Text(model.serverURL.map { "Apps run as you, over \($0.host ?? "")'s /mcp. The console opens without this." }
                 ?? "Set your strad's address in Settings first.")
                .font(.footnote).foregroundStyle(Theme.muted)
            Button {
                Task { await model.signIn() }
            } label: {
                Text(model.signingIn ? "Signing in…" : "Sign in with strad")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.serverURL == nil || model.signingIn)
            .accessibilityIdentifier("sign-in")
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 18).fill(Theme.card))
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Theme.hairline))
    }
}
