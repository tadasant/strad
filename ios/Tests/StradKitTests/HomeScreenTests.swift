import XCTest
@testable import StradKit

final class HomeScreenTests: XCTestCase {
    func test_a_fresh_install_shows_the_console_then_the_configured_apps() {
        let screen = HomeScreen.seed(apps: HomeScreen.seedSlugs(from: "trip-board"))
        XCTAssertEqual(screen.tiles.map(\.id), ["console:/connectors", "app:trip-board"])
        XCTAssertEqual(screen.tiles[0].kind, .console(path: "/connectors"))
        XCTAssertEqual(screen.tiles[1].kind, .app(slug: "trip-board"))
    }

    func test_the_seed_setting_drops_what_is_not_a_slug_and_repeats() {
        XCTAssertEqual(HomeScreen.seedSlugs(from: " a-b, c ,Bad_Slug,,a-b x"), ["a-b", "c", "a-b", "x"])
        XCTAssertEqual(HomeScreen.seed(apps: ["a-b", "a-b", "../etc"]).tiles.count, 2)
        XCTAssertEqual(HomeScreen.seedSlugs(from: nil), [])
    }

    func test_an_app_is_on_the_screen_once() {
        var screen = HomeScreen.seed(apps: [])
        XCTAssertTrue(screen.add(.app("granola")))
        XCTAssertFalse(screen.add(.app("granola")))
        XCTAssertFalse(screen.add(Tile(title: "Granola again", kind: .app(slug: "granola"))))
        XCTAssertFalse(screen.add(Tile(title: "bad", kind: .app(slug: "Not A Slug"))))
        XCTAssertEqual(screen.tiles.count, 2)
    }

    func test_a_move_follows_swiftuis_onMove_contract() {
        var screen = HomeScreen(tiles: ["a", "b", "c", "d"].map { Tile.app($0) })
        screen.move(fromOffsets: IndexSet(integer: 0), toOffset: 4)
        XCTAssertEqual(screen.tiles.compactMap(\.slug), ["b", "c", "d", "a"])
        screen.move(fromOffsets: IndexSet(integer: 3), toOffset: 0)
        XCTAssertEqual(screen.tiles.compactMap(\.slug), ["a", "b", "c", "d"])
        screen.move(fromOffsets: IndexSet([0, 2]), toOffset: 4)
        XCTAssertEqual(screen.tiles.compactMap(\.slug), ["b", "d", "a", "c"])
        screen.move(fromOffsets: IndexSet(integer: 9), toOffset: 0)
        XCTAssertEqual(screen.tiles.compactMap(\.slug), ["b", "d", "a", "c"])
    }

    func test_remove_and_rename() {
        var screen = HomeScreen.seed(apps: ["x", "y"])
        screen.remove(id: "app:x")
        screen.rename(id: "app:y", to: "  Why  ")
        screen.rename(id: "app:y", to: "   ")
        XCTAssertEqual(screen.tiles.map(\.title), ["strad console", "Why"])
        screen.remove(atOffsets: IndexSet(integer: 0))
        XCTAssertEqual(screen.tiles.map(\.id), ["app:y"])
    }

    func test_it_round_trips_through_its_stored_form() throws {
        var screen = HomeScreen.seed(apps: ["trip-board"])
        screen.add(Tile(id: "l1", title: "Docs", kind: .link(url: URL(string: "https://docs.example.com/x")!), symbol: "book"))
        let stored = screen.encoded()
        XCTAssertEqual(HomeScreen.decode(stored), screen)
        let text = String(decoding: stored, as: UTF8.self)
        XCTAssertTrue(text.contains(#""type":"app""#), text)
        XCTAssertTrue(text.contains(#""version":1"#), text)
    }

    func test_one_bad_tile_does_not_lose_the_others() {
        let stored = #"""
        {"version":1,"tiles":[
          {"id":"a","title":"A","type":"app","slug":"good"},
          {"id":"b","title":"B","type":"app","slug":"../../etc"},
          {"id":"c","title":"C","type":"link","url":"http://plain.example.com"},
          {"id":"d","title":"D","type":"teleporter"},
          {"id":"e","title":"E","type":"console"}
        ]}
        """#
        let screen = HomeScreen.decode(Data(stored.utf8))
        XCTAssertEqual(screen?.tiles.map(\.id), ["a", "e"])
        XCTAssertEqual(screen?.tiles.last?.kind, .console(path: "/connectors"))
    }

    func test_a_newer_or_damaged_store_reads_as_none_so_the_caller_keeps_its_bytes() {
        XCTAssertNil(HomeScreen.decode(Data(#"{"version":2,"tiles":[]}"#.utf8)))
        XCTAssertNil(HomeScreen.decode(Data("not json".utf8)))
        XCTAssertNil(HomeScreen.decode(nil))
    }

    func test_where_each_kind_of_tile_points() {
        XCTAssertEqual(Tile.console().webURL(base: origin)?.absoluteString, "https://strad.example.com/connectors")
        XCTAssertEqual(Tile.console(path: "/").webURL(base: origin)?.absoluteString, "https://strad.example.com/")
        XCTAssertEqual(Tile.console(path: "/playground/x?y=1").webURL(base: origin)?.absoluteString, "https://strad.example.com/playground/x?y=1")
        XCTAssertNil(Tile.console(path: "//evil.example.com").webURL(base: origin))
        XCTAssertNil(Tile.console().webURL(base: nil))
        XCTAssertEqual(Tile.app("trip-board").webURL(base: origin)?.absoluteString, "https://strad.example.com/apps/trip-board")
        let link = URL(string: "https://elsewhere.example.com/a")!
        XCTAssertEqual(Tile(title: "L", kind: .link(url: link)).webURL(base: nil), link)
    }

    func test_slugs_are_strads_shape() {
        XCTAssertTrue(Tile.isValidSlug("trip-board"))
        for bad in ["", "-x", "A", "a_b", "a/b", "a b", "a.b", String(repeating: "a", count: 65)] {
            XCTAssertFalse(Tile.isValidSlug(bad), bad)
        }
    }
}
