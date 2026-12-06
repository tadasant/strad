import XCTest

/// The Zimmer button against the debug fixture, which starts connected to an in-memory
/// Zimmer (`FixtureZimmer`) whose `quick_router` answers the way Zimmer's does. An agent
/// cannot approve a real Zimmer connection on its consent page, so this drives everything
/// after it: the button over every screen, the screen's context in the sheet, the send,
/// and the session it links to.
final class ZimmerButtonUITests: XCTestCase {
    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-StradFixture",
            "-StradFixtureSeed", "trip-board",
            "-StradFixtureApps", "trip-board,recipe-box",
        ] + extra
        app.launch()
        return app
    }

    /// Open the sheet from the home screen and type `text` into the prompt.
    private func ask(_ app: XCUIApplication, _ text: String) {
        let button = app.buttons["zimmer-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        button.tap()
        let prompt = app.textViews["zimmer-prompt"]
        XCTAssertTrue(prompt.waitForExistence(timeout: 5))
        for _ in 0..<3 where !app.keyboards.firstMatch.exists {
            prompt.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        }
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the prompt took focus")
        prompt.typeText(text)
        let done = app.buttons["zimmer-keyboard-done"]
        if done.waitForExistence(timeout: 3) { done.tap() }
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func photograph(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func test_the_button_sends_what_was_asked_with_the_home_screen_and_links_the_session() {
        let app = launch()
        let button = app.buttons["zimmer-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["tile-app:trip-board"].exists)
        photograph("zimmer-button-home")

        button.tap()
        XCTAssertTrue(app.staticTexts["strad home screen"].waitForExistence(timeout: 5), "the sheet names the screen it was opened on")
        let prompt = app.textViews["zimmer-prompt"]
        XCTAssertTrue(prompt.waitForExistence(timeout: 5))
        // The sheet is still settling when it first appears, and a tap then can land before
        // the field takes focus. Tap until the keyboard is up, then type.
        for _ in 0..<3 where !app.keyboards.firstMatch.exists {
            prompt.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        }
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the prompt took focus")
        prompt.typeText("Make the tiles two per row on a phone")
        let done = app.buttons["zimmer-keyboard-done"]
        if done.waitForExistence(timeout: 3) { done.tap() }
        let preview = app.staticTexts["zimmer-preview"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        XCTAssertTrue(preview.label.contains(#""screen_id" : "home""#), preview.label)
        XCTAssertTrue(preview.label.contains("Trip board") || preview.label.contains("trip-board"))
        photograph("zimmer-sheet-home")

        app.buttons["zimmer-send"].tap()
        XCTAssertTrue(app.staticTexts["zimmer-session"].waitForExistence(timeout: 10))
        let open = app.buttons["zimmer-open-session"]
        XCTAssertTrue(open.exists)
        photograph("zimmer-sent")
        // The simulator has no Zimmer app, so nothing takes `zimmer://open?url=…` and the
        // button falls back to the session's https page, in Safari.
        open.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 60), "Open in Zimmer fell back to the web page")
        photograph("zimmer-open-session-web-fallback")
        // Leave no Safari on `zimmer.invalid` behind for a later test.
        safari.terminate()
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 60), "and came back")
        XCTAssertTrue(app.buttons["zimmer-close"].waitForExistence(timeout: 10))
        app.buttons["zimmer-close"].tap()
        XCTAssertTrue(app.buttons["tile-app:trip-board"].waitForExistence(timeout: 5))
    }

    /// Let the fixture Zimmer's held send answer (`-StradFixtureZimmerHold`), which it does
    /// when the app is active again after the background. The test, not a clock, decides when a send
    /// comes back: on a CI simulator one step (a tap, a snapshot) has taken 28 s, so any fixed
    /// delay can land with the sheet up, mid-close or after it, and each of those is a
    /// different, correct, behaviour of the app. `activate()` resumes the app; a URL opened
    /// with `open(_:)` would relaunch it and lose the send.
    private func answer(_ app: XCUIApplication) {
        // `app.state` is no witness here: it went on reading `.runningForeground` for 15 s with
        // the home screen up. The springboard's own icon is.
        XCUIDevice.shared.press(.home)
        // Not `isHittable`: the springboard never reported an icon hittable on CI's simulator.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        XCTAssertTrue(springboard.icons.firstMatch.waitForExistence(timeout: 15), "the app went to the background")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30), "and came back")
    }

    /// Sending is optimistic: the sheet moves on before Zimmer answers, and can be closed. A
    /// send that then fails comes back as a new sheet over whatever is on screen, holding the
    /// request as it was sent and what went wrong, and one tap sends it again.
    func test_a_send_that_fails_after_the_sheet_closed_comes_back_with_the_request() {
        let app = launch(["-StradFixtureZimmerFail", "1", "-StradFixtureZimmerHold"])
        ask(app, "Sort the tiles by name")
        app.buttons["zimmer-send"].tap()
        XCTAssertTrue(element(app, "zimmer-sending").waitForExistence(timeout: 15), "the next screen shows before Zimmer answers")
        photograph("zimmer-sending")
        app.buttons["zimmer-close"].tap()
        XCTAssertTrue(app.buttons["tile-app:trip-board"].waitForExistence(timeout: 15))
        // The prompt field, not a whole-screen query: snapshotting every element of the home
        // screen can time out on a busy simulator.
        XCTAssertTrue(app.textViews["zimmer-prompt"].waitForNonExistence(timeout: 15), "the sheet really closed")

        // The send comes back, failed, only after the sheet is gone.
        answer(app)
        let error = element(app, "zimmer-error")
        XCTAssertTrue(error.waitForExistence(timeout: 60), "the failure reopens the sheet")
        XCTAssertTrue(error.label.contains("didn't reach Zimmer"), error.label)
        let prompt = app.textViews["zimmer-prompt"]
        XCTAssertTrue(prompt.exists)
        XCTAssertEqual(prompt.value as? String, "Sort the tiles by name", "the request comes back as it was sent")
        XCTAssertTrue(app.staticTexts["strad home screen"].exists, "and the screen it was about")
        photograph("zimmer-send-failed-restored")

        app.buttons["zimmer-send"].tap()
        XCTAssertTrue(element(app, "zimmer-sending").waitForExistence(timeout: 15), "sent again, it is out")
        answer(app)
        XCTAssertTrue(app.staticTexts["zimmer-session"].waitForExistence(timeout: 60), "sent again, it goes through")
        photograph("zimmer-sent-after-retry")
        app.buttons["zimmer-close"].tap()
        XCTAssertTrue(app.buttons["tile-app:trip-board"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.textViews["zimmer-prompt"].waitForNonExistence(timeout: 15))
        XCTAssertFalse(app.textViews["zimmer-prompt"].waitForExistence(timeout: 3), "a failure is shown once")
    }

    /// A send that fails while its sheet is still up turns that sheet back to the draft.
    func test_a_send_that_fails_with_the_sheet_up_returns_to_the_draft_in_place() {
        let app = launch(["-StradFixtureZimmerFail", "1", "-StradFixtureZimmerHold"])
        ask(app, "Make the tiles two per row")
        app.buttons["zimmer-send"].tap()
        XCTAssertTrue(element(app, "zimmer-sending").waitForExistence(timeout: 15))
        answer(app)
        XCTAssertTrue(element(app, "zimmer-error").waitForExistence(timeout: 60))
        XCTAssertEqual(app.textViews["zimmer-prompt"].value as? String, "Make the tiles two per row")
        XCTAssertTrue(app.buttons["zimmer-send"].label.contains("Send again"))
        photograph("zimmer-send-failed-in-place")
    }

    func test_the_button_is_over_an_open_app_and_reads_that_app() {
        let app = launch()
        let tile = app.buttons["tile-app:trip-board"]
        XCTAssertTrue(tile.waitForExistence(timeout: 15))
        tile.tap()
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["Coast trail loop"].waitForExistence(timeout: 15))
        let button = app.buttons["zimmer-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 5), "the button is over a full-screen cover too")
        photograph("zimmer-button-app")

        button.tap()
        let preview = app.staticTexts["zimmer-preview"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        XCTAssertTrue(preview.label.contains(#""screen_id" : "app:trip-board""#), preview.label)
        XCTAssertTrue(preview.label.contains("strad://app/trip-board"), "the app's deep link: \(preview.label)")
        XCTAssertTrue(preview.label.contains("Coast trail loop"), "the page's own text is read: \(preview.label)")
        photograph("zimmer-sheet-app")
        app.buttons["zimmer-close"].tap()
        XCTAssertTrue(app.buttons["close-app"].waitForExistence(timeout: 5), "closing the sheet leaves the app where it was")
    }

    func test_settings_has_the_zimmer_section_and_can_hide_the_button() {
        let app = launch()
        XCTAssertTrue(app.buttons["settings"].waitForExistence(timeout: 15))
        app.buttons["settings"].tap()
        let toggle = app.switches["zimmer-show-button"]
        let found = toggle.waitForExistence(timeout: 2) || {
            app.swipeUp()
            return toggle.waitForExistence(timeout: 5)
        }()
        XCTAssertTrue(found)
        XCTAssertTrue(app.staticTexts["Connected"].exists || app.descendants(matching: .any)["zimmer-connected"].exists)
        photograph("zimmer-settings")
        // The switch itself: a tap on the row's label does not flip it, and a tap at the row's
        // trailing edge can land on the Zimmer button floating there.
        let flip = { (toggle.switches.firstMatch.exists ? toggle.switches.firstMatch : toggle).tap() }
        flip()
        XCTAssertTrue(app.buttons["zimmer-button"].waitForNonExistence(timeout: 5), "hidden from Settings")
        flip()
        XCTAssertTrue(app.buttons["zimmer-button"].waitForExistence(timeout: 5))
    }

    /// Whether any element shows `text`, in its label or its value, optionally under the
    /// accessibility identifier `id`. SwiftUI hands one identifier to a row and to the views
    /// inside it, and a `LabeledContent`'s value is not always its own static text, so an
    /// exact single-element query is the wrong tool here.
    private func shows(_ app: XCUIApplication, _ text: String, id: String? = nil) -> Bool {
        let format = "(label CONTAINS[c] %@ OR value CONTAINS[c] %@)" + (id == nil ? "" : " AND identifier == %@")
        let arguments: [Any] = id.map { [text, text, $0] } ?? [text, text]
        return app.descendants(matching: .any).matching(NSPredicate(format: format, argumentArray: arguments)).firstMatch.exists
    }

    private func openCertificateSection(_ app: XCUIApplication, waitingFor element: XCUIElement) -> Bool {
        XCTAssertTrue(app.buttons["settings"].waitForExistence(timeout: 15))
        app.buttons["settings"].tap()
        for _ in 0..<4 {
            if element.waitForExistence(timeout: 2), element.isHittable { return true }
            app.swipeUp()
        }
        return element.exists
    }

    /// The fixture has no Secure Enclave (a simulator has none), so its key is a fixed point
    /// and its request's signature a placeholder; what this drives is the screen: a name is
    /// built from the person and the device, a request is made, shown and shareable, and the
    /// phone waits for the signed certificate.
    func test_settings_makes_a_certificate_request_for_zimmer() {
        let app = launch()
        let person = app.textFields["client-cert-person"]
        XCTAssertTrue(openCertificateSection(app, waitingFor: person))
        XCTAssertTrue(shows(app, "No certificate", id: "client-cert-status"))
        person.tap()
        person.typeText("Alex")
        XCTAssertTrue(element(app, "client-cert-request-name").waitForExistence(timeout: 5))
        XCTAssertTrue(shows(app, "strad-ios-alex-"))
        let generate = app.buttons["client-cert-generate"]
        if !generate.isHittable { app.swipeUp() }
        generate.tap()
        let request = app.staticTexts["client-cert-request"]
        XCTAssertTrue(request.waitForExistence(timeout: 5))
        XCTAssertTrue(request.label.contains("BEGIN CERTIFICATE REQUEST"), request.label)
        XCTAssertTrue(element(app, "client-cert-share").exists)
        XCTAssertTrue(element(app, "client-cert-pending").exists, "the phone now waits for the certificate")
        XCTAssertTrue(app.buttons["client-cert-paste"].exists, "a certificate can be pasted once there is a request")
        photograph("zimmer-client-certificate-request")
    }

    func test_settings_shows_the_installed_certificate_and_removes_it() {
        let app = XCUIApplication()
        app.launchArguments = ["-StradFixture", "-StradFixtureClientCertificate", "installed"]
        app.launch()
        let name = element(app, "client-cert-cn")
        XCTAssertTrue(openCertificateSection(app, waitingFor: name))
        XCTAssertTrue(shows(app, "strad-ios-fixture-iphone-"))
        XCTAssertTrue(element(app, "client-cert-expiry").exists)
        XCTAssertTrue(shows(app, "Secure Enclave"))
        XCTAssertFalse(element(app, "client-cert-renew-warning").exists)
        photograph("zimmer-client-certificate-installed")

        let remove = app.buttons["client-cert-remove"]
        if !remove.isHittable { app.swipeUp() }
        remove.tap()
        let confirm = app.sheets.buttons["Remove"].exists ? app.sheets.buttons["Remove"] : app.buttons["Remove"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(name.waitForNonExistence(timeout: 5))
        XCTAssertTrue(shows(app, "No certificate", id: "client-cert-status"))
    }

    func test_settings_warns_30_days_before_the_certificate_expires() {
        let app = XCUIApplication()
        app.launchArguments = ["-StradFixture", "-StradFixtureClientCertificate", "expiring"]
        app.launch()
        let warning = element(app, "client-cert-renew-warning")
        XCTAssertTrue(openCertificateSection(app, waitingFor: warning))
        XCTAssertTrue(shows(app, "expires soon", id: "client-cert-status"))
        XCTAssertTrue(app.buttons["client-cert-generate"].label.contains("Renew"))
        photograph("zimmer-client-certificate-expiring")
    }
}
