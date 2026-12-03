import Foundation

/// Which deployment a build was made for, as a label rather than as a hostname — the
/// Zimmer app's `BuildEnvironment`, unchanged in meaning.
///
/// Unlabelled means production, the direction that never puts a "this is disposable" badge
/// over the real thing.
public enum BuildEnvironment: String, Hashable, Sendable, CaseIterable {
    case production
    case staging
    case development

    public init(label: String?) {
        let trimmed = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self = BuildEnvironment(rawValue: trimmed) ?? .production
    }

    /// The strip's text; nil for production.
    public var badge: String? {
        switch self {
        case .production: return nil
        case .staging: return "STAGING"
        case .development: return "DEV"
        }
    }
}
