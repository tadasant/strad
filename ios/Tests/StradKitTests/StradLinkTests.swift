import XCTest
@testable import StradKit

final class StradLinkTests: XCTestCase {
    func test_it_reads_the_three_links() {
        XCTAssertEqual(StradLink(url: URL(string: "strad://app/trip-board")!), .app(slug: "trip-board"))
        XCTAssertEqual(StradLink(url: URL(string: "strad://console")!), .console(path: "/connectors"))
        XCTAssertEqual(StradLink(url: URL(string: "strad://console/playground/x?a=1")!), .console(path: "/playground/x?a=1"))
        XCTAssertEqual(StradLink(url: URL(string: "strad://tile/abc")!), .tile(id: "abc"))
    }

    func test_it_refuses_what_is_not_one() {
        for raw in ["strad://app/", "strad://app/Bad_Slug", "strad://app/a/b", "https://app/x", "com.tadasant.strad:/oauth/callback?code=x", "strad://elsewhere/x"] {
            XCTAssertNil(StradLink(url: URL(string: raw)!), raw)
        }
    }

    func test_round_trip_and_what_a_link_opens() {
        for link in [StradLink.app(slug: "x-1"), .console(path: "/connectors"), .tile(id: "app:x-1")] {
            XCTAssertEqual(StradLink(url: link.url), link, link.url.absoluteString)
        }
        let screen = HomeScreen.seed(apps: ["x-1"])
        XCTAssertEqual(StradLink.app(slug: "x-1").tile(on: screen)?.id, "app:x-1")
        XCTAssertEqual(StradLink.app(slug: "not-here").tile(on: screen)?.slug, "not-here")
        XCTAssertNil(StradLink.tile(id: "missing").tile(on: screen))
    }
}
