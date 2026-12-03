import XCTest

/// The Zimmer button against the debug fixture, which starts connected to an in-memory
/// Zimmer (`FixtureZimmer`) whose `quick_router` answers the way Zimmer's does. An agent
/// cannot approve a real Zimmer connection on its consent page, so this drives everything
/// after it: the button over every screen, the screen's context in the sheet, the send,
/// and the session it links to.
final class ZimmerButtonUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-StradFixture",
            "-StradFixtureSeed", "trip-board",
            "-StradFixtureApps", "trip-board,recipe-box",
        ]
        app.launch()
        return app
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
        XCTAssertTrue(app.buttons["zimmer-open-session"].exists || app.links["zimmer-open-session"].exists)
        photograph("zimmer-sent")
        app.buttons["zimmer-close"].tap()
        XCTAssertTrue(app.buttons["tile-app:trip-board"].waitForExistence(timeout: 5))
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
}
