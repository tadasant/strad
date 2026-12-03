import StradKit
import SwiftUI

/// What the Zimmer button opens: type or say what you want, see what the app will tell
/// Zimmer about this screen, send. Zimmer starts a Quick Router session and the sheet links
/// to it.
struct ZimmerComposer: View {
    /// The screen the person was on when they tapped the button, read once as the sheet
    /// opened, so the sheet itself is never what gets described.
    let context: ScreenContext?
    let close: () -> Void

    @ObservedObject private var zimmer = ZimmerModel.shared
    @StateObject private var dictation = SpeechDictation()
    @State private var prompt = ""
    /// What was typed before the current take, so dictation appends rather than replaces.
    @State private var beforeDictation = ""
    @State private var includeScreen = true
    @State private var sending = false
    @State private var outcome: QuickRouterOutcome?
    @State private var sendError: String?
    @State private var address = ""
    /// One per message, kept across retries of it, so a retry never starts a second router.
    @State private var idempotencyKey = UUID().uuidString.lowercased()
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Group {
                if !zimmer.connected {
                    connect
                } else if let outcome {
                    started(outcome)
                } else {
                    compose
                }
            }
            .background(Theme.ground.ignoresSafeArea())
            .navigationTitle("Ask Zimmer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dictation.stop(); close() }.accessibilityIdentifier("zimmer-close")
                }
            }
        }
        .onAppear { address = zimmer.baseURL?.absoluteString ?? "" }
        // A swipe-down closes the sheet without the Close button; the mic stops either way.
        .onDisappear { dictation.stop() }
        .onChange(of: dictation.transcript) { _, heard in
            let joined = beforeDictation.isEmpty ? heard : beforeDictation + " " + heard
            prompt = joined
        }
    }

    // MARK: Compose

    private var compose: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let context {
                    Label {
                        Text(context.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink)
                    } icon: {
                        Image(systemName: "rectangle.on.rectangle").foregroundStyle(Theme.muted)
                    }
                    .accessibilityIdentifier("zimmer-screen")
                }

                ZStack(alignment: .topLeading) {
                    if prompt.isEmpty {
                        Text("What should change on this screen?")
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 5).padding(.vertical, 8)
                    }
                    TextEditor(text: $prompt)
                        .focused($focused)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 110)
                        .accessibilityIdentifier("zimmer-prompt")
                }
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 14).fill(Theme.card))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.hairline))

                HStack(spacing: 12) {
                    Button {
                        Task { await toggleDictation() }
                    } label: {
                        Label(dictation.isListening ? "Stop" : "Speak", systemImage: dictation.isListening ? "stop.circle.fill" : "mic.fill")
                    }
                    .buttonStyle(.bordered)
                    .tint(dictation.isListening ? .red : Theme.accent)
                    .accessibilityIdentifier("zimmer-mic")

                    Spacer()

                    Button {
                        Task { await send() }
                    } label: {
                        if sending {
                            ProgressView()
                        } else {
                            Label("Send", systemImage: "paperplane.fill")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
                    .accessibilityIdentifier("zimmer-send")
                }

                if case let .unavailable(why) = dictation.state {
                    Text(why).font(.footnote).foregroundStyle(Theme.muted)
                }
                if let sendError {
                    Text(sendError).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("zimmer-error")
                }

                if let context {
                    Toggle("Include this screen", isOn: $includeScreen)
                        .accessibilityIdentifier("zimmer-include-screen")
                    if includeScreen {
                        Text("What Zimmer will see").font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted)
                        ScrollView {
                            Text(QuickRouterCall.preview(context))
                                .font(.caption.monospaced())
                                .foregroundStyle(Theme.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                                .accessibilityIdentifier("zimmer-preview")
                        }
                        .frame(maxHeight: 220)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.card))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.hairline))
                        Text("Values that look like credentials are removed on this phone before anything is sent.")
                            .font(.footnote).foregroundStyle(Theme.muted)
                    }
                }
            }
            .padding(16)
        }
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focused = false }.accessibilityIdentifier("zimmer-keyboard-done")
            }
        }
    }

    // MARK: Started

    private func started(_ outcome: QuickRouterOutcome) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 44)).foregroundStyle(.green)
            Text(outcome.reused ? "Zimmer already had this one" : "Zimmer is on it")
                .font(.title3.weight(.semibold)).foregroundStyle(Theme.ink)
            if let id = outcome.sessionID {
                Text("Quick Router session #\(String(id))").foregroundStyle(Theme.muted).accessibilityIdentifier("zimmer-session")
            }
            if let url = outcome.sessionURL {
                Link(destination: url) {
                    Label("Open in Zimmer", systemImage: "arrow.up.right.square").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("zimmer-open-session")
                Button {
                    UIPasteboard.general.url = url
                } label: {
                    Label("Copy link", systemImage: "doc.on.doc")
                }
            }
            Button("Ask something else") {
                self.outcome = nil
                prompt = ""
                idempotencyKey = UUID().uuidString.lowercased()
            }
            .padding(.top, 8)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Connect

    private var connect: some View {
        Form {
            Section {
                Text("Connect this phone to your Zimmer once. After that, the Zimmer button sends what you ask, with what's on the screen, to Zimmer's Quick Router.")
                    .font(.footnote).foregroundStyle(Theme.muted)
                TextField("https://zimmer.example.ts.net", text: $address)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("zimmer-server-field")
                Button {
                    Task {
                        if ServerURL.parse(address) != zimmer.baseURL, !zimmer.setServer(address) {
                            zimmer.connectError = "Enter an https address, like https://zimmer.example.ts.net."
                            return
                        }
                        await zimmer.connect()
                    }
                } label: {
                    Text(zimmer.connecting ? "Connecting…" : "Connect Zimmer").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(zimmer.connecting || ServerURL.parse(address) == nil)
                .accessibilityIdentifier("zimmer-connect")
                if let error = zimmer.connectError {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
            } footer: {
                Text("Zimmer is reached over your tailnet, so Tailscale has to be on. You approve the connection on Zimmer's own page; disconnect it in Settings.")
            }
        }
    }

    // MARK: Actions

    private func toggleDictation() async {
        if dictation.isListening {
            dictation.stop()
        } else {
            beforeDictation = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            await dictation.start()
        }
    }

    private func send() async {
        dictation.stop()
        sending = true
        sendError = nil
        defer { sending = false }
        let call = QuickRouterCall(prompt: prompt, context: includeScreen ? context : nil, idempotencyKey: idempotencyKey)
        do {
            outcome = try await zimmer.send(call)
        } catch {
            sendError = ZimmerModel.describe(error)
        }
    }
}
