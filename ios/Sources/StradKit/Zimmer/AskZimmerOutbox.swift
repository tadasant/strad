import Foundation

/// What the person asked, as the composer held it: enough to send it, and enough to put the
/// composer back exactly as it was if the send does not go through.
public struct AskZimmerDraft: Hashable, Sendable {
    public var prompt: String
    /// The screen the composer was opened on, whether or not it is sent, so a restored
    /// composer still offers it.
    public var context: ScreenContext?
    public var includeScreen: Bool
    /// Kept across a retry, so a retry of a send that DID start a router before failing
    /// returns that router rather than starting a second.
    public var idempotencyKey: String

    public init(prompt: String, context: ScreenContext?, includeScreen: Bool, idempotencyKey: String) {
        self.prompt = prompt
        self.context = context
        self.includeScreen = includeScreen
        self.idempotencyKey = idempotencyKey
    }

    public var call: QuickRouterCall {
        QuickRouterCall(prompt: prompt, context: includeScreen ? context : nil, idempotencyKey: idempotencyKey)
    }
}

/// Where one send stands.
public enum AskZimmerDelivery: Hashable, Sendable {
    case sending
    case sent(QuickRouterOutcome)
    case failed(String)

    /// The session Zimmer started, once it has answered.
    public var outcome: QuickRouterOutcome? {
        if case let .sent(outcome) = self { return outcome }
        return nil
    }
}

/// The Zimmer button's sends, held OUTSIDE the composer.
///
/// Sending is optimistic: the composer hands a draft here and moves straight on to "Zimmer is
/// on it", and the call runs in a task this object owns, so closing the composer does not
/// cancel it. A send that fails becomes a `Failure` — the draft and what went wrong — that
/// waits to be CLAIMED. Whoever shows it claims it, and a failure can be claimed once, so
/// the composer that sent it (if it is still up) and the overlay (if it is not) never both
/// present it.
@MainActor
public final class AskZimmerOutbox {
    public typealias Send = @MainActor (QuickRouterCall) async throws -> QuickRouterOutcome
    public typealias Describe = @MainActor (Error) -> String

    public struct Failure: Hashable, Sendable {
        public var draft: AskZimmerDraft
        public var message: String

        public init(draft: AskZimmerDraft, message: String) {
            self.draft = draft
            self.message = message
        }
    }

    private let send: Send
    private let describe: Describe
    private var deliveries: [String: AskZimmerDelivery] = [:]
    /// Unclaimed failures, oldest first.
    private var failures: [Failure] = []
    private var tasks: [String: Task<Void, Never>] = [:]
    /// Called after every change, on the main actor.
    public var onChange: (() -> Void)?
    /// Called once per send that fails, after `onChange`.
    public var onFailure: (() -> Void)?

    public init(send: @escaping Send, describe: @escaping Describe = { "\($0)" }) {
        self.send = send
        self.describe = describe
    }

    public func delivery(for idempotencyKey: String) -> AskZimmerDelivery? {
        deliveries[idempotencyKey]
    }

    public var pendingFailures: [Failure] { failures }
    public var hasPendingFailure: Bool { !failures.isEmpty }
    public var isSending: Bool { deliveries.values.contains(.sending) }

    /// Start sending `draft` and return at once. A draft whose key is already sending is not
    /// sent twice; a draft whose earlier failure was never claimed replaces it.
    @discardableResult
    public func submit(_ draft: AskZimmerDraft) -> Task<Void, Never>? {
        let key = draft.idempotencyKey
        if deliveries[key] == .sending { return tasks[key] }
        failures.removeAll { $0.draft.idempotencyKey == key }
        deliveries[key] = .sending
        onChange?()
        let call = draft.call
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            let result: Result<QuickRouterOutcome, Error>
            do {
                result = .success(try await self.send(call))
            } catch {
                result = .failure(error)
            }
            self.finish(draft, result)
        }
        tasks[key] = task
        return task
    }

    private func finish(_ draft: AskZimmerDraft, _ result: Result<QuickRouterOutcome, Error>) {
        let key = draft.idempotencyKey
        tasks[key] = nil
        switch result {
        case let .success(outcome):
            deliveries[key] = .sent(outcome)
            onChange?()
        case let .failure(error):
            let message = describe(error)
            deliveries[key] = .failed(message)
            failures.append(Failure(draft: draft, message: message))
            onChange?()
            onFailure?()
        }
    }

    /// Take the oldest unclaimed failure, so the caller is the one that shows it.
    public func claimFailure() -> Failure? {
        guard !failures.isEmpty else { return nil }
        let failure = failures.removeFirst()
        onChange?()
        return failure
    }

    /// Take the unclaimed failure of this one send, if it failed and nobody has shown it.
    public func claimFailure(for idempotencyKey: String) -> Failure? {
        guard let i = failures.firstIndex(where: { $0.draft.idempotencyKey == idempotencyKey }) else { return nil }
        let failure = failures.remove(at: i)
        onChange?()
        return failure
    }
}
