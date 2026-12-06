import Foundation

/// A Zimmer session's page, as a link the Zimmer iOS app opens.
///
/// The Zimmer app handles no https links, so "Open in Zimmer" asks for its own scheme:
/// `zimmer://open?url=<the https session URL, percent-encoded>`. That shape is the Zimmer
/// app's contract. The whole https URL is the value, with every character outside RFC 3986's
/// unreserved set encoded, so `:`, `/`, `?`, `&`, `=` and `#` in it reach the app as part of
/// the one `url` value and never as the link's own structure.
///
/// The phone may not have the Zimmer app, or may have a build without the scheme. The caller
/// opens this link first and, when nothing accepts it, the https URL itself.
public enum ZimmerAppLink {
    public static let scheme = "zimmer"

    /// RFC 3986 unreserved: `ALPHA / DIGIT / "-" / "." / "_" / "~"`. Everything else is encoded.
    private static let unreserved = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// `zimmer://open?url=…` for `sessionURL`.
    public static func url(for sessionURL: URL) -> URL? {
        guard let encoded = sessionURL.absoluteString.addingPercentEncoding(withAllowedCharacters: unreserved) else {
            return nil
        }
        return URL(string: "\(scheme)://open?url=\(encoded)")
    }
}
