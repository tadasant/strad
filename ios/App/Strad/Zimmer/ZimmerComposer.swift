import StradKit
import SwiftUI

/// What the Zimmer button opens: type or say what you want, see what the app will tell
/// Zimmer about this screen, send. Zimmer starts a Quick Router session and the sheet links
/// to it.
///
/// Sending is optimistic. Send hands the draft to `ZimmerModel.outbox` and the sheet moves
/// straight on to "Zimmer is on it"; the session's link fills in when Zimmer answers. If the
/// send fails, the sheet goes back to the draft with what went wrong — this sheet if it is
/// still up, or a new one the overlay opens (`restored`) if it was closed.
struct ZimmerComposer: View {
    /// The screen the person was on when they tapped the button, read once as the sheet
    /// opened, so the sheet itself is never what gets described.
    let context: ScreenContext?
    /// Whether the sheet is on its way out. A failure is only taken by a sheet that is
    /// staying, so one that arrives mid-dismissal is left for the overlay to show.
    let isLeaving: () -> Bool
    let close: () -> Void

    @ObservedObject private var zimmer = ZimmerModel.shared
    @StateObject private var dictation = SpeechDictation()
    @State private var prompt = ""
    /// What was typed before the current take, so dictation appends rather than replaces.
    @State private var beforeDictation = ""
    @State private var includeScreen = true
    /// Sent, and not come back: the sheet shows the send, not the draft.
    @State private var submitted = false
    @State private var sendError: String?
    @State private var address = ""
    /// One per message, kept across retries of it, so a retry never starts a second router.
    @State private var idempotencyKey = UUID().uuidString.lowercased()
    @FocusState private var focused: Bool

    /// A new sheet, or — given `restored` — the draft of a send that failed, as it was sent,
    /// with what went wrong.
    init(context: ScreenContext?, restored: AskZimmerOutbox.Failure? = nil, isLeaving: @escaping () -> Bool = { false }, close: @escaping () -> Void) {
        self.context = restored?.draft.context ?? context
        self.isLeaving = isLeaving
        self.close = close
        if let restored {
            _prompt = State(initialValue: restored.draft.prompt)
            _includeScreen = State(initialValue: restored.draft.includeScreen)
            _idempotencyKey = State(initialValue: restored.draft.idempotencyKey)
            _sendError = State(initialValue: restored.message)
        }
    }

    private var delivery: AskZimmerDelivery? { zimmer.outbox.delivery(for: idempotencyKey) }

    var body: some View {
        NavigationStack {
            Group {
                if !zimmer.connected {
                    connect
                } else if submitted, let delivery {
                    started(delivery)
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
        // This sheet's send failed while it is still up: back to the draft, which it still
        // holds, with what went wrong.
        .onChange(of: delivery) { _, now in
            guard submitted, case .failed = now, !isLeaving(),
                  let failure = zimmer.outbox.claimFailure(for: idempotencyKey) else { return }
            sendError = failure.message
            submitted = false
        }
    }

    // MARK: Compose

    private var compose: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let sendError {
                    failed(sendError)
                }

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
                        send()
                    } label: {
                        Label(sendError == nil ? "Send" : "Send again", systemImage: "paperplane.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("zimmer-send")
                }

                if case let .unavailable(why) = dictation.state {
                    Text(why).font(.footnote).foregroundStyle(Theme.muted)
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

    /// What went wrong with the last send, above the draft it came back with.
    private func failed(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
            VStack(alignment: .leading, spacing: 4) {
                Text("This didn't reach Zimmer").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink)
                Text(message).font(.footnote).foregroundStyle(Theme.ink)
                Text("Your request is below, as you sent it. Send it again when you're ready.")
                    .font(.footnote).foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.red.opacity(0.12)))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.red.opacity(0.35)))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("zimmer-error")
    }

    // MARK: Started

    /// Shown the moment the person sends, before Zimmer has answered: the send is assumed to
    /// go through, and the session's link fills in when it does.
    private func started(_ delivery: AskZimmerDelivery) -> some View {
        let outcome = delivery.outcome
        return VStack(spacing: 16) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 44)).foregroundStyle(.green)
            Text(outcome?.reused == true ? "Zimmer already had this one" : "Zimmer is on it")
                .font(.title3.weight(.semibold)).foregroundStyle(Theme.ink)
            if outcome == nil {
                VStack(spacing: 6) {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Handing it to Zimmer").foregroundStyle(Theme.muted)
                    }
                    Text("You can close this. If it doesn't go through, your request comes back with what went wrong.")
                        .font(.footnote).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("zimmer-sending")
            }
            if let id = outcome?.sessionID {
                Text("Quick Router session #\(String(id))").foregroundStyle(Theme.muted).accessibilityIdentifier("zimmer-session")
            }
            if let url = outcome?.sessionURL {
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
                submitted = false
                sendError = nil
                prompt = ""
                idempotencyKey = UUID().uuidString.lowercased()
            }
            .padding(.top, 8)
            .accessibilityIdentifier("zimmer-ask-again")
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

    /// Optimistic: hand the draft to the outbox and move on at once. The call outlives this
    /// sheet; a failure comes back through `onChange(of: delivery)` or the overlay.
    private func send() {
        dictation.stop()
        focused = false
        sendError = nil
        zimmer.submit(AskZimmerDraft(prompt: prompt, context: context, includeScreen: includeScreen, idempotencyKey: idempotencyKey))
        submitted = true
    }
}
