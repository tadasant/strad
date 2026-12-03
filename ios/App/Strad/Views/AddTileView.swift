import StradKit
import SwiftUI

/// Add a tile: an app strad serves (found, or by slug), a console page, or any https page.
struct AddTileView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var discovered: [DiscoveredApp] = []
    @State private var discovering = false
    @State private var discoverError: String?
    @State private var slug = ""
    @State private var linkTitle = ""
    @State private var linkURL = ""
    @State private var consolePath = "/"

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if !model.signedIn {
                        Text("Sign in to list the apps your strad serves.").foregroundStyle(Theme.muted)
                    } else if discovering {
                        HStack { ProgressView(); Text("Asking strad for its apps…").foregroundStyle(Theme.muted) }
                    } else if let discoverError {
                        Text(discoverError).foregroundStyle(.red)
                        Button("Try again") { Task { await discover() } }
                    } else if discovered.isEmpty {
                        Text("No app found on the servers this sign-in reaches.").foregroundStyle(Theme.muted)
                    }
                    ForEach(discovered) { app in
                        let added = model.home.contains(slug: app.slug)
                        Button {
                            model.edit { $0.add(.app(app.slug, title: app.title)) }
                        } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(app.title ?? app.slug).foregroundStyle(Theme.ink)
                                    Text(app.slug).font(.caption).foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                Image(systemName: added ? "checkmark.circle.fill" : "plus.circle")
                                    .foregroundStyle(added ? Color.green : Theme.accent)
                            }
                        }
                        .disabled(added)
                        .accessibilityIdentifier("discovered-\(app.slug)")
                    }
                } header: {
                    Text("Apps on strad")
                } footer: {
                    Text("Every server this sign-in reaches that ships an MCP App.")
                }

                Section("An app by slug") {
                    TextField("trip-board", text: $slug)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("slug-field")
                    Button("Add app") {
                        let cleaned = slug.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        model.edit { $0.add(.app(cleaned)) }
                        slug = ""
                    }
                    .disabled(!Tile.isValidSlug(slug.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()))
                }

                Section("A console page") {
                    TextField("/playground/granola", text: $consolePath)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Add console page") {
                        let path = consolePath.hasPrefix("/") ? consolePath : "/" + consolePath
                        model.edit { $0.add(Tile(id: "console:\(path)", title: path == "/" ? "strad console" : path, kind: .console(path: path))) }
                    }
                    .disabled(consolePath.hasPrefix("//"))
                }

                Section("A web page") {
                    TextField("Title", text: $linkTitle)
                    TextField("https://…", text: $linkURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Add page") {
                        if let url = URL(string: linkURL.trimmingCharacters(in: .whitespacesAndNewlines)) {
                            model.edit { $0.add(Tile(title: linkTitle.isEmpty ? (url.host ?? "Link") : linkTitle, kind: .link(url: url))) }
                            linkTitle = ""; linkURL = ""
                        }
                    }
                    .disabled(!isHTTPS(linkURL))
                }
            }
            .screenContext(ScreenContext(screenID: "add-tile", title: "Add a tile", fields: [
                .text("View", "AddTileView (ios/App/Strad/Views/AddTileView.swift)"),
                .text("Sections", "Apps on strad, An app by slug, A console page, A web page"),
                .list("Apps found on strad", discovered.map { "\($0.title ?? $0.slug) (\($0.slug))\(model.home.contains(slug: $0.slug) ? ", already on the home screen" : "")" }),
                .text("Discovery", discovering ? "asking strad" : (discoverError ?? (model.signedIn ? "done" : "signed out"))),
            ]))
            .navigationTitle("Add")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await discover() }
        }
    }

    private func isHTTPS(_ raw: String) -> Bool {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        return url.scheme?.lowercased() == "https" && url.host != nil
    }

    private func discover() async {
        guard model.signedIn else { return }
        discovering = true
        discoverError = nil
        defer { discovering = false }
        do {
            discovered = try await model.discoverApps()
        } catch {
            discoverError = (error as? StradError)?.description ?? error.localizedDescription
        }
    }
}
