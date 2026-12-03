import Foundation
import StradKit

/// The home screen, as one JSON value in UserDefaults. Nothing secret is in it: titles,
/// slugs and links.
final class UserDefaultsHomeStore: HomeStore, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = "strad.home") {
        self.defaults = defaults
        self.key = key
    }

    func load() -> Data? { defaults.data(forKey: key) }
    func save(_ data: Data) { defaults.set(data, forKey: key) }
}
