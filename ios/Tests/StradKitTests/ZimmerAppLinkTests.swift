import XCTest
@testable import StradKit

final class ZimmerAppLinkTests: XCTestCase {
    func test_a_session_url_becomes_the_zimmer_apps_open_link() {
        let session = URL(string: "https://zimmer.tadasant.com/sessions/123")!
        XCTAssertEqual(
            ZimmerAppLink.url(for: session)?.absoluteString,
            "zimmer://open?url=https%3A%2F%2Fzimmer.tadasant.com%2Fsessions%2F123"
        )
    }

    func test_the_link_is_built_from_the_session_url_zimmer_connection_makes() {
        let session = ZimmerConnection.sessionURL(origin: URL(string: "https://zimmer.example.ts.net")!, id: 42)
        XCTAssertEqual(
            ZimmerAppLink.url(for: session)?.absoluteString,
            "zimmer://open?url=https%3A%2F%2Fzimmer.example.ts.net%2Fsessions%2F42"
        )
    }

    func test_query_and_fragment_characters_stay_inside_the_one_url_value() {
        let session = URL(string: "https://zimmer.example.ts.net:8443/sessions/7?tab=log&x=a+b#end")!
        let link = ZimmerAppLink.url(for: session)!
        XCTAssertEqual(
            link.absoluteString,
            "zimmer://open?url=https%3A%2F%2Fzimmer.example.ts.net%3A8443%2Fsessions%2F7%3Ftab%3Dlog%26x%3Da%2Bb%23end"
        )
        XCTAssertNil(link.fragment)
        let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(items?.count, 1)
        XCTAssertEqual(items?.first?.name, "url")
        // `+` is not a space here: it was encoded, so the round trip is exact.
        XCTAssertEqual(items?.first?.value, session.absoluteString)
    }

    func test_the_link_is_the_zimmer_scheme_and_the_open_host() {
        let link = ZimmerAppLink.url(for: URL(string: "https://zimmer.invalid/sessions/1")!)!
        XCTAssertEqual(link.scheme, ZimmerAppLink.scheme)
        XCTAssertEqual(link.host, "open")
    }
}
