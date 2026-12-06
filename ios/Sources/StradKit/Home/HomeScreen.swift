import Foundation

/// The home screen: an ordered list of tiles, and every edit a person can make to it.
///
/// A value type with no I/O, so every rule (no duplicate app, what a reorder does, what a
/// fresh install shows, what an unreadable store falls back to) is tested on Linux. The app
/// keeps it in UserDefaults through `HomeStore`.
public struct HomeScreen: Codable, Hashable, Sendable {
    /// The on-disk format. Bump it, and teach `decode` the old one, if a tile's shape changes.
    public static let version = 1

    public var version: Int
    public var tiles: [Tile]

    public init(tiles: [Tile]) {
        self.version = Self.version
        self.tiles = tiles
    }

    /// What a fresh install shows: the console, then one tile per app slug the build was
    /// configured with (`STRAD_DEFAULT_APPS`, read by the app's `AppConfiguration`). Slugs
    /// that are not strad slugs are dropped, and a repeat is shown once.
    public static func seed(apps: [String]) -> HomeScreen {
        var screen = HomeScreen(tiles: [.console()])
        for slug in apps { _ = screen.add(.app(slug)) }
        return screen
    }

    /// The build-setting form of the seed: comma- or space-separated slugs.
    public static func seedSlugs(from raw: String?) -> [String] {
        (raw ?? "")
            .split(whereSeparator: { $0 == "," || $0 == " " || $0 == "\n" })
            .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
            .filter(Tile.isValidSlug)
    }

    public func contains(slug: String) -> Bool {
        tiles.contains { $0.slug == slug }
    }

    public func tile(id: String) -> Tile? {
        tiles.first { $0.id == id }
    }

    public func tile(slug: String) -> Tile? {
        tiles.first { $0.slug == slug }
    }

    /// Add a tile at the end. An app already on the screen, or a tile whose id is taken, is
    /// not added twice; the answer says whether anything changed.
    @discardableResult
    public mutating func add(_ tile: Tile) -> Bool {
        if let slug = tile.slug, contains(slug: slug) { return false }
        if tiles.contains(where: { $0.id == tile.id }) { return false }
        if let slug = tile.slug, !Tile.isValidSlug(slug) { return false }
        tiles.append(tile)
        return true
    }

    public mutating func remove(id: String) {
        tiles.removeAll { $0.id == id }
    }

    public mutating func remove(atOffsets offsets: IndexSet) {
        for index in offsets.sorted(by: >) where tiles.indices.contains(index) {
            tiles.remove(at: index)
        }
    }

    /// SwiftUI's `onMove` contract: `destination` is an index in the list BEFORE the move.
    public mutating func move(fromOffsets source: IndexSet, toOffset destination: Int) {
        let moving = source.sorted().filter { tiles.indices.contains($0) }.map { tiles[$0] }
        guard !moving.isEmpty else { return }
        let before = source.filter { $0 < destination }.count
        for index in source.sorted(by: >) where tiles.indices.contains(index) {
            tiles.remove(at: index)
        }
        let at = max(0, min(tiles.count, destination - before))
        tiles.insert(contentsOf: moving, at: at)
    }

    public mutating func rename(id: String, to title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let index = tiles.firstIndex(where: { $0.id == id }) else { return }
        tiles[index].title = trimmed
    }

    /// A tile still named after its slug or its app's opening tool takes the app's own
    /// name (`MCPApp.isDerivedTitle`). A name the person chose stays. Returns the tile's
    /// title afterwards, or nil when there is no such tile.
    @discardableResult
    public mutating func adoptAppTitle(id: String, app: MCPApp) -> String? {
        guard let index = tiles.firstIndex(where: { $0.id == id }) else { return nil }
        if let name = app.title, app.isDerivedTitle(tiles[index].title) { rename(id: id, to: name) }
        return tiles[index].title
    }

    // MARK: Persistence

    public func encoded() -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return (try? encoder.encode(self)) ?? Data()
    }

    /// The stored screen, or nil when there is none or it cannot be read — a newer format,
    /// a damaged write. The caller falls back to the seed rather than to an empty screen,
    /// and does not overwrite the stored bytes until the person edits something.
    ///
    /// One unreadable TILE does not lose the others: tiles are decoded one at a time and a
    /// bad one is skipped.
    public static func decode(_ data: Data?) -> HomeScreen? {
        guard let data, !data.isEmpty else { return nil }
        struct Envelope: Decodable {
            let version: Int
            let tiles: [Lossy]
        }
        struct Lossy: Decodable {
            let tile: Tile?
            init(from decoder: Decoder) throws { tile = try? Tile(from: decoder) }
        }
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: data),
              envelope.version <= Self.version
        else { return nil }
        var screen = HomeScreen(tiles: [])
        for tile in envelope.tiles.compactMap(\.tile) { screen.add(tile) }
        return screen
    }
}

/// Where the home screen lives between launches. The app's is UserDefaults; tests use memory.
public protocol HomeStore: Sendable {
    func load() -> Data?
    func save(_ data: Data)
}

public final class InMemoryHomeStore: HomeStore, @unchecked Sendable {
    private let lock = NSLock()
    private var data: Data?
    public init(_ data: Data? = nil) { self.data = data }
    public func load() -> Data? { lock.withLock { data } }
    public func save(_ data: Data) { lock.withLock { self.data = data } }
}
