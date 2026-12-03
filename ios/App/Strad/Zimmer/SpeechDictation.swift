import AVFoundation
import Speech
import SwiftUI

/// The Zimmer button's mic: speech to text ON THE DEVICE ONLY.
///
/// `requiresOnDeviceRecognition` is set on every request, so no audio leaves the phone; where
/// the device or language has no on-device model, the mic says so and stays off rather than
/// falling back to Apple's servers. The keyboard's own dictation key is still there for
/// anyone who wants that instead.
@MainActor
final class SpeechDictation: ObservableObject {
    enum State: Equatable {
        case idle
        case listening
        case unavailable(String)
    }

    @Published private(set) var state: State = .idle
    /// What has been heard so far in this take.
    @Published private(set) var transcript = ""

    private let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    /// Bumped per take, so a late callback from an earlier take changes nothing.
    private var take = 0
    /// The audio session as it was before a take, put back after it, so a page that plays
    /// sound in an app still can.
    private var savedSession: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?

    var isListening: Bool { state == .listening }

    /// Ask for both permissions, then listen. Each take starts a fresh transcript.
    func start() async {
        guard state != .listening else { return }
        guard let recognizer, recognizer.supportsOnDeviceRecognition else {
            state = .unavailable("On-device dictation isn't available for this language on this iPhone.")
            return
        }
        guard await Self.speechAuthorized() else {
            state = .unavailable("Speech recognition is off for strad. Turn it on in Settings › strad.")
            return
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            state = .unavailable("The microphone is off for strad. Turn it on in Settings › strad.")
            return
        }
        do {
            try begin(with: recognizer)
            state = .listening
        } catch {
            stop()
            state = .unavailable("Couldn't start listening: \(error.localizedDescription)")
        }
    }

    /// End the take. What was heard so far stays in `transcript`; anything the recogniser
    /// says after this is ignored.
    func stop() {
        take += 1
        guard request != nil || savedSession != nil else {
            if state == .listening { state = .idle }
            return
        }
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let saved = savedSession {
            try? session.setCategory(saved.category, mode: saved.mode, options: saved.options)
            savedSession = nil
        }
        if state == .listening { state = .idle }
    }

    private func begin(with recognizer: SFSpeechRecognizer) throws {
        transcript = ""
        take += 1
        let current = take
        let session = AVAudioSession.sharedInstance()
        savedSession = (session.category, session.mode, session.categoryOptions)
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        self.request = request

        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(feeding: request))
        engine.prepare()
        try engine.start()

        task = recognizer.recognitionTask(with: request, resultHandler: Self.handler { [weak self] text, done in
            guard let self, self.take == current else { return }
            if let text { self.transcript = text }
            if done { self.stop() }
        })
    }

    // The audio tap runs on the audio thread and the result handler on the recogniser's
    // queue. Built outside the main actor so neither closure is main-actor isolated: Swift 6
    // checks that at run time and would stop the app on the first buffer.
    private nonisolated static func tap(feeding request: SFSpeechAudioBufferRecognitionRequest) -> AVAudioNodeTapBlock {
        nonisolated(unsafe) let request = request
        return { buffer, _ in request.append(buffer) }
    }

    private nonisolated static func handler(
        _ deliver: @escaping @MainActor (String?, Bool) -> Void
    ) -> @Sendable (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            let text = result?.bestTranscription.formattedString
            let done = error != nil || (result?.isFinal ?? false)
            Task { @MainActor in deliver(text, done) }
        }
    }

    // Nonisolated for the same reason: the authorization callback arrives off the main thread.
    private nonisolated static func speechAuthorized() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
            }
        default: return false
        }
    }
}
