import Foundation

/// A strad gateway, as the app accepts one: an https origin and nothing else.
///
/// https only, because the access token travels on every request; no path, because every
/// route the app calls (`/mcp`, `/oauth/*`, the console) is absolute from the origin. The
/// same rule `ios/bin/build-app` applies to `--base-url`, so a build and a typed-in value
/// cannot disagree. As in the Zimmer app's `ServerURL`.
public enum ServerURL {
    public static func parse(_ raw: String?) -> URL? {
        let trimmed = clean(raw)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/"
        else { return nil }
        components.scheme = "https"
        components.host = host.lowercased()
        components.path = ""
        return components.url
    }

    /// What a person typed or pasted, with whitespace and invisible format characters out.
    public static func clean(_ raw: String?) -> String {
        String((raw ?? "").unicodeScalars.filter { scalar in
            if CharacterSet.whitespacesAndNewlines.contains(scalar) { return false }
            if scalar == "\u{200C}" || scalar == "\u{200D}" { return true }
            return scalar.properties.generalCategory != .format
        })
    }

    /// `base` + `path`, with exactly one slash between every segment and no query.
    public static func join(_ base: URL, _ path: String) -> URL {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let segments = (components.percentEncodedPath + "/" + path).split(separator: "/", omittingEmptySubsequences: true)
        components.percentEncodedPath = "/" + segments.joined(separator: "/")
        components.query = nil
        components.fragment = nil
        return components.url!
    }

    /// `scheme://host[:port]`, lower-cased, for comparing an `iss` against the origin.
    public static func origin(of url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
        return url.port.map { "\(scheme)://\(host):\($0)" } ?? "\(scheme)://\(host)"
    }
}
