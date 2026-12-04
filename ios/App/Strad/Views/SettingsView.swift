import StradKit
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @ObservedObject private var zimmer = ZimmerModel.shared
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var addressError: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://strad.example.com", text: $address)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("server-field")
                        .onSubmit(save)
                    if let addressError { Text(addressError).foregroundStyle(.red).font(.footnote) }
                    Button("Use this address", action: save)
                        .disabled(ServerURL.parse(address) == model.serverURL)
                } header: {
                    Text("Your strad")
                } footer: {
                    Text("The gateway's https address. Apps and the console are opened on it.")
                }

                Section("Sign-in") {
                    if model.signedIn {
                        Label("Signed in", systemImage: "checkmark.seal").foregroundStyle(.green)
                            .accessibilityIdentifier("signed-in")
                        Button("Sign out", role: .destructive) { Task { await model.signOut() } }
                    } else {
                        Button(model.signingIn ? "Signing in…" : "Sign in") { Task { await model.signIn() } }
                            .disabled(model.serverURL == nil || model.signingIn)
                    }
                }

                ZimmerSettingsSection()

                ZimmerClientCertificateSection()

                Section {
                    Toggle("Open web pages in Safari", isOn: $model.openWebInSafari)
                } footer: {
                    Text("Off: the console and links open inside the app, signed in once. On: they open in Safari, with Safari's sign-in.")
                }

                Section("This build") {
                    LabeledContent("Version", value: AppConfiguration.version)
                    LabeledContent("Environment", value: AppConfiguration.environment.rawValue)
                        .accessibilityIdentifier("build-environment")
                    LabeledContent("Server", value: model.serverURL?.host ?? "none")
                        .accessibilityIdentifier("build-server")
                    if model.isFixture { LabeledContent("Data", value: "fixture") }
                }
            }
            .screenContext(ScreenContext(screenID: "settings", title: "Settings", fields: [
                .text("View", "SettingsView (ios/App/Strad/Views/SettingsView.swift)"),
                .text("Sections", "Your strad, Sign-in, Zimmer, Zimmer client certificate, Open web pages in Safari, This build"),
                .text("strad gateway", model.serverURL?.host ?? "none set"),
                .text("Signed in to strad", model.signedIn ? "yes" : "no"),
                .text("Zimmer", zimmer.connected ? "connected to \(zimmer.baseURL?.host ?? "")" : "not connected"),
                .text("Zimmer button shown", zimmer.showButton ? "yes" : "no"),
                .text("Zimmer client certificate", Self.describe(zimmer.certificateState)),
                .text("Open web pages in Safari", model.openWebInSafari ? "on" : "off"),
                .text("Build", "\(AppConfiguration.version), \(AppConfiguration.environment.rawValue)"),
            ]))
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .onAppear { address = model.serverURL?.absoluteString ?? "" }
        }
    }

    private static func describe(_ state: ClientCertificateState) -> String {
        var parts: [String] = []
        if let certificate = state.installed {
            parts.append("installed: \(certificate.commonName ?? "no name"), expires \(certificate.notAfter.formatted(date: .abbreviated, time: .omitted))")
        }
        if let pending = state.pendingCommonName { parts.append("request pending for \(pending)") }
        return parts.isEmpty ? "none" : parts.joined(separator: "; ")
    }

    private func save() {
        if model.setServer(address) {
            addressError = nil
        } else {
            addressError = "Enter an https address, like https://strad.example.com."
        }
    }
}
