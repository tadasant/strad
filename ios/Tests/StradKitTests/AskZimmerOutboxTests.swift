import XCTest
@testable import StradKit

/// The Zimmer button's optimistic send: the composer moves on at once, the call outlives it,
/// and a failure waits, once, for whoever shows it.
@MainActor
final class AskZimmerOutboxTests: XCTestCase {
    let screen = ScreenContext(screenID: "home", title: "Home", fields: [.text("Note", "hello")])

    func draft(_ key: String = "k1", prompt: String = "make the tiles bigger", includeScreen: Bool = true) -> AskZimmerDraft {
        AskZimmerDraft(prompt: prompt, context: screen, includeScreen: includeScreen, idempotencyKey: key)
    }

    /// A send the test finishes by hand, so it can look at the outbox while the call is out.
    @MainActor
    final class Gate {
        var calls: [QuickRouterCall] = []
        var continuations: [CheckedContinuation<QuickRouterOutcome, Error>] = []

        func send(_ call: QuickRouterCall) async throws -> QuickRouterOutcome {
            calls.append(call)
            return try await withCheckedThrowingContinuation { continuations.append($0) }
        }

        func waitForCall(_ n: Int = 1) async {
            for _ in 0..<1_000 where continuations.count < n { await Task.yield() }
        }
    }

    func settle(_ task: Task<Void, Never>?) async {
        if let task { await task.value }
    }

    let outcome = QuickRouterOutcome(sessionID: 42, sessionURL: URL(string: "https://zimmer.example/sessions/42"), reused: false, text: "")

    func test_submit_returns_at_once_and_reads_as_sending_until_the_answer() async {
        let gate = Gate()
        let outbox = AskZimmerOutbox(send: gate.send)
        var changes = 0
        outbox.onChange = { changes += 1 }
        let task = outbox.submit(draft())
        XCTAssertEqual(outbox.delivery(for: "k1"), .sending, "the composer moves on before the call answers")
        XCTAssertTrue(outbox.isSending)
        await gate.waitForCall()
        XCTAssertEqual(gate.calls.first?.prompt, "make the tiles bigger")
        XCTAssertEqual(gate.calls.first?.idempotencyKey, "k1")
        XCTAssertNotNil(gate.calls.first?.context)
        gate.continuations[0].resume(returning: outcome)
        await settle(task)
        XCTAssertEqual(outbox.delivery(for: "k1"), AskZimmerDelivery.sent(outcome))
        XCTAssertEqual(outbox.delivery(for: "k1")?.outcome, outcome)
        XCTAssertNil(AskZimmerDelivery.sending.outcome)
        XCTAssertFalse(outbox.hasPendingFailure)
        XCTAssertGreaterThanOrEqual(changes, 2)
    }

    func test_a_screen_left_out_is_not_sent_but_is_kept_in_the_draft() {
        XCTAssertNil(draft(includeScreen: false).call.context)
        XCTAssertEqual(draft(includeScreen: false).context, screen)
    }

    func test_a_failure_keeps_the_whole_draft_and_is_claimed_once() async {
        let outbox = AskZimmerOutbox(send: { _ in throw StradError.transport("offline") }, describe: { "didn't go: \($0)" })
        var failures = 0
        outbox.onFailure = { failures += 1 }
        let sent = draft(includeScreen: false)
        await settle(outbox.submit(sent))
        XCTAssertEqual(failures, 1)
        XCTAssertEqual(outbox.delivery(for: "k1"), .failed("didn't go: Couldn't reach strad: offline"))
        XCTAssertTrue(outbox.hasPendingFailure)

        let claimed = outbox.claimFailure(for: "k1")
        XCTAssertEqual(claimed?.draft, sent, "the prompt, the screen, the toggle and the key all come back")
        XCTAssertEqual(claimed?.message, "didn't go: Couldn't reach strad: offline")
        XCTAssertNil(outbox.claimFailure(for: "k1"), "a second presenter gets nothing")
        XCTAssertNil(outbox.claimFailure())
        XCTAssertFalse(outbox.hasPendingFailure)
    }

    func test_the_call_outlives_whoever_submitted_it() async {
        let gate = Gate()
        let outbox = AskZimmerOutbox(send: gate.send)
        var task: Task<Void, Never>?
        do {
            // A composer's scope, gone before the answer comes.
            task = outbox.submit(draft())
        }
        await gate.waitForCall()
        gate.continuations[0].resume(throwing: StradError.transport("timed out"))
        await settle(task)
        XCTAssertEqual(outbox.claimFailure()?.draft.prompt, "make the tiles bigger")
    }

    func test_one_key_is_sent_once_at_a_time_and_a_retry_keeps_the_key() async {
        let gate = Gate()
        let outbox = AskZimmerOutbox(send: gate.send)
        let first = outbox.submit(draft())
        _ = outbox.submit(draft())
        await gate.waitForCall()
        for _ in 0..<50 { await Task.yield() }
        XCTAssertEqual(gate.calls.count, 1, "a double tap is one send")
        gate.continuations[0].resume(throwing: StradError.transport("offline"))
        await settle(first)

        // Retried without being claimed (the composer that sent it went straight back to it):
        // the stale failure goes, the key stays.
        let retry = outbox.submit(draft())
        XCTAssertFalse(outbox.hasPendingFailure)
        await gate.waitForCall(2)
        XCTAssertEqual(gate.calls.map(\.idempotencyKey), ["k1", "k1"])
        gate.continuations[1].resume(returning: outcome)
        await settle(retry)
        XCTAssertEqual(outbox.delivery(for: "k1"), AskZimmerDelivery.sent(outcome))
    }

    func test_a_failure_is_recorded_before_anyone_is_told() async {
        let outbox = AskZimmerOutbox(send: { _ in throw StradError.transport("offline") })
        var heard: [String] = []
        outbox.onChange = { heard.append("change") }
        outbox.onFailure = {
            heard.append("failure")
            // Whoever is told can claim it at once.
            XCTAssertNotNil(outbox.claimFailure())
        }
        await settle(outbox.submit(draft()))
        XCTAssertEqual(heard.prefix(3), ["change", "change", "failure"])
        XCTAssertFalse(outbox.hasPendingFailure)
    }

    func test_failures_are_claimed_oldest_first() async {
        let outbox = AskZimmerOutbox(send: { _ in throw StradError.transport("offline") })
        await settle(outbox.submit(draft("a", prompt: "first")))
        await settle(outbox.submit(draft("b", prompt: "second")))
        XCTAssertEqual(outbox.pendingFailures.map(\.draft.prompt), ["first", "second"])
        XCTAssertEqual(outbox.claimFailure(for: "b")?.draft.prompt, "second")
        XCTAssertEqual(outbox.claimFailure()?.draft.prompt, "first")
        XCTAssertNil(outbox.claimFailure())
    }

    func test_the_fixture_fails_as_told_then_answers() async throws {
        let fixture = FixtureZimmer(failing: 1)
        let call = draft().call
        do {
            _ = try await fixture.callTool(name: QuickRouterCall.toolName, arguments: call.arguments())
            XCTFail("the first call fails")
        } catch {
            XCTAssertEqual(error as? StradError, .transport(FixtureZimmer.unreachable))
        }
        let answer = try await fixture.callTool(name: QuickRouterCall.toolName, arguments: call.arguments())
        XCTAssertNotNil(try QuickRouterOutcome.from(result: answer, origin: FixtureZimmer.origin).sessionID)
    }

    /// `-StradFixtureZimmerHold`: a held call answers when `answer()` lets it go, and not
    /// before, so a UI test chooses whether the failure lands with the sheet up or closed.
    func test_a_held_fixture_answers_only_when_let_go() async throws {
        let fixture = FixtureZimmer(failing: 1, held: true)
        let arguments = draft().call.arguments()
        let first = Task { try await fixture.callTool(name: QuickRouterCall.toolName, arguments: arguments) }
        for _ in 0..<10_000 where await fixture.heldCalls == 0 { await Task.yield() }
        let held = await fixture.heldCalls
        XCTAssertEqual(held, 1, "the call is held")
        // Held: nothing comes back while nobody lets it go.
        try await Task.sleep(for: .milliseconds(50))
        let stillHeld = await fixture.heldCalls
        XCTAssertEqual(stillHeld, 1)
        await fixture.answer()
        do {
            _ = try await first.value
            XCTFail("the first call fails")
        } catch {
            XCTAssertEqual(error as? StradError, .transport(FixtureZimmer.unreachable))
        }
        // An answer let go before its call arrives is kept for that call.
        await fixture.answer()
        let answer = try await fixture.callTool(name: QuickRouterCall.toolName, arguments: arguments)
        XCTAssertNotNil(try QuickRouterOutcome.from(result: answer, origin: FixtureZimmer.origin).sessionID)
        let heldAfter = await fixture.heldCalls
        XCTAssertEqual(heldAfter, 0)
    }
}
