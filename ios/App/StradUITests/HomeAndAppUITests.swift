import XCTest

/// The app against its debug fixture (`-StradFixture`, an in-memory strad): an agent cannot
/// complete a Google sign-in, so this drives everything after it. The fixture's apps are
/// real MCP App pages speaking the real bridge, so opening one exercises the same host code
/// a real app does — the opening tool's result reaching the page, and a `tools/call` the
/// page makes coming back.
final class HomeAndAppUITests: XCTestCase {
    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-StradFixture",
            "-StradFixtureSeed", "trip-board",
            "-StradFixtureApps", "trip-board,recipe-box,good-eggs",
        ] + extra
        app.launch()
        return app
    }

    private func photograph(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func test_the_seeded_home_screen_shows_the_console_and_the_configured_app() {
        let app = launch()
        XCTAssertTrue(app.buttons["tile-console:/connectors"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["tile-app:trip-board"].exists)
        XCTAssertFalse(app.buttons["sign-in"].exists, "the fixture is signed in")
        photograph("home")
    }

    func test_an_app_opens_with_its_opening_tool_and_its_page_can_call_a_tool() {
        let app = launch()
        let tile = app.buttons["tile-app:trip-board"]
        XCTAssertTrue(tile.waitForExistence(timeout: 15))
        tile.tap()
        let web = app.webViews.firstMatch
        XCTAssertTrue(web.waitForExistence(timeout: 15))
        // The opening tool's result reached the page through the bridge.
        XCTAssertTrue(web.staticTexts["Coast trail loop"].waitForExistence(timeout: 15))
        XCTAssertTrue(web.staticTexts["4 items · call 1"].waitForExistence(timeout: 5))
        photograph("app-open")
        // A tools/call the page makes is answered.
        web.buttons["Refresh"].tap()
        XCTAssertTrue(web.staticTexts["4 items · call 2"].waitForExistence(timeout: 10))
        app.buttons["close-app"].tap()
        XCTAssertTrue(app.buttons["tile-app:trip-board"].waitForExistence(timeout: 5))
    }

    func test_an_app_is_added_from_the_picker_and_lands_on_the_home_screen() {
        let app = launch()
        XCTAssertTrue(app.buttons["add-tile"].waitForExistence(timeout: 15))
        app.buttons["add-tile"].tap()
        let add = app.buttons["add-tile-row"]
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.tap()
        let found = app.buttons["discovered-recipe-box"]
        XCTAssertTrue(found.waitForExistence(timeout: 10))
        photograph("add-app")
        found.tap()
        app.navigationBars["Add"].buttons["Done"].tap()
        app.navigationBars["Edit"].buttons["Done"].tap()
        XCTAssertTrue(app.buttons["tile-app:recipe-box"].waitForExistence(timeout: 5))
    }

    func test_settings_reports_the_build_it_is() {
        let app = launch()
        XCTAssertTrue(app.buttons["settings"].waitForExistence(timeout: 15))
        app.buttons["settings"].tap()
        // `LabeledContent` is one accessibility element, label and value together, so the
        // row is found by what it says rather than as a lone "fixture" text.
        let says = { (word: String) in
            app.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@", word, word))
                .firstMatch
        }
        // "This build" is the last section, several screens down below Zimmer's and the
        // client certificate's, and a Form builds its rows lazily: swipe until it is there.
        for _ in 0..<5 where !says("fixture").waitForExistence(timeout: 2) { app.swipeUp() }
        XCTAssertTrue(says("fixture").waitForExistence(timeout: 5))
        XCTAssertTrue(says("ui-test.invalid").exists || says("strad.invalid").exists, "the build reports the gateway it was given")
        photograph("settings")
    }
}
