import StradKit
import SwiftUI

/// Settings → Zimmer: the address, connect and disconnect, and whether the button shows.
struct ZimmerSettingsSection: View {
    @ObservedObject private var zimmer = ZimmerModel.shared
    @State private var address = ""
    @State private var addressError: String?

    var body: some View {
        Section {
            TextField("https://zimmer.example.ts.net", text: $address)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("zimmer-settings-server")
                .onSubmit(save)
            if let addressError { Text(addressError).foregroundStyle(.red).font(.footnote) }
            if ServerURL.parse(address) != zimmer.baseURL {
                Button("Use this address", action: save)
            }
            if zimmer.connected {
                Label("Connected", systemImage: "checkmark.seal").foregroundStyle(.green)
                    .accessibilityIdentifier("zimmer-connected")
                Button("Disconnect Zimmer", role: .destructive) { Task { await zimmer.disconnect() } }
                    .accessibilityIdentifier("zimmer-disconnect")
            } else {
                Button(zimmer.connecting ? "Connecting…" : "Connect Zimmer") { Task { await zimmer.connect() } }
                    .disabled(zimmer.baseURL == nil || zimmer.connecting)
                    .accessibilityIdentifier("zimmer-settings-connect")
                if let error = zimmer.connectError {
                    Text(error).foregroundStyle(.red).font(.footnote)
                }
            }
            Toggle("Show the Zimmer button", isOn: $zimmer.showButton)
                .accessibilityIdentifier("zimmer-show-button")
        } header: {
            Text("Zimmer")
        } footer: {
            Text("The Zimmer button sends what you ask, with what's on the screen, to your Zimmer's Quick Router. Zimmer is reached over your tailnet. Disconnecting revokes this phone's connection at Zimmer.")
        }
        .onAppear { address = zimmer.baseURL?.absoluteString ?? "" }
    }

    private func save() {
        if zimmer.setServer(address) {
            addressError = nil
        } else {
            addressError = "Enter an https address, like https://zimmer.example.ts.net."
        }
    }
}
