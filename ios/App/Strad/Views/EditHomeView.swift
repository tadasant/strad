import StradKit
import SwiftUI

/// Add, remove, rename and reorder tiles. Saved as you go.
struct EditHomeView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false
    @State private var renaming: Tile?
    @State private var newTitle = ""
    @State private var confirmReset = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(model.home.tiles) { tile in
                        Button {
                            newTitle = tile.title
                            renaming = tile
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: tile.symbolName).foregroundStyle(Theme.accent).frame(width: 24)
                                VStack(alignment: .leading) {
                                    Text(tile.title).foregroundStyle(Theme.ink)
                                    Text(tile.slug ?? tile.webURL(base: model.serverURL)?.absoluteString ?? "")
                                        .font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                                }
                            }
                        }
                        .accessibilityIdentifier("edit-\(tile.id)")
                    }
                    .onMove { from, to in model.edit { $0.move(fromOffsets: from, toOffset: to) } }
                    .onDelete { offsets in model.edit { $0.remove(atOffsets: offsets) } }
                } header: {
                    Text("Home screen")
                } footer: {
                    Text("Drag to reorder, swipe to remove, tap to rename. Kept on this phone.")
                }
                Section {
                    Button { adding = true } label: { Label("Add an app or a page", systemImage: "plus") }
                        .accessibilityIdentifier("add-tile-row")
                    Button("Reset to the default tiles", role: .destructive) { confirmReset = true }
                }
            }
            .environment(\.editMode, .constant(.active))
            .screenContext(ScreenContext(screenID: "edit-home", title: "Edit the home screen", fields: [
                .text("View", "EditHomeView (ios/App/Strad/Views/EditHomeView.swift): reorder, remove, rename, add"),
                .list("Tiles, in order", model.home.tiles.map { "\($0.title) (\(TileView.describe($0)))" }),
            ]))
            .navigationTitle("Edit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $adding) { AddTileView() }
            .alert("Rename", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("Title", text: $newTitle)
                Button("Save") {
                    if let tile = renaming { model.edit { $0.rename(id: tile.id, to: newTitle) } }
                    renaming = nil
                }
                Button("Cancel", role: .cancel) { renaming = nil }
            }
            .confirmationDialog("Reset the home screen?", isPresented: $confirmReset, titleVisibility: .visible) {
                Button("Reset", role: .destructive) { model.resetHome() }
            }
        }
    }
}
