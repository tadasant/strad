import Foundation

/// Takes credential-shaped text out of what the Zimmer button sends.
///
/// The second of two layers. The first is structural: a screen marks a field `.secret`, and
/// its value is never read at all (`ScreenContext.Field`). This one is for text the app does
/// not control — an app page's visible text, a title, a URL — and removes anything that
/// LOOKS like a credential, whether or not it is one. It is deliberately over-eager: a
/// redacted identifier costs the agent a lookup, a leaked token costs a rotation.
///
/// What it removes:
/// - PEM blocks (`-----BEGIN … KEY-----` to `-----END …-----`).
/// - JWTs, `Bearer …`, and the prefixes of tokens the fleet handles (Zimmer's `zmr_`,
///   GitHub's `ghp_` / `github_pat_`, Slack's `xox?-`, OpenAI-style `sk-`, AWS `AKIA`,
///   Google `AIza`, 1Password `ops_`).
/// - The value of any `name=value` / `name: value` whose name says secret, token,
///   password or credential, or ends in `key`.
/// - The query string of every URL (signed URLs carry their credential there), and any
///   `user:password@` in one.
/// - Any run of 24 or more base64/hex-alphabet characters that mixes letters and digits —
///   the shape of almost every random credential — unless it is lower-case kebab-case (a
///   slug, a UUID, a date).
public enum SecretRedactor {
    public static let marker = "[redacted]"

    // Compiled once and only ever read; `NSRegularExpression` is immutable.
    nonisolated(unsafe) private static let rules: [(NSRegularExpression, String)] = [
        (#"-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(-----END [A-Z0-9 ]+-----|$)"#, marker),
        (#"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}"#, marker),
        (#"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{6,}"#, "Bearer \(marker)"),
        (#"\b(zmr_[a-z]+_|zmc_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|sk-|sk_live_|sk_test_|rk_live_|AKIA|ASIA|AIza|ops_|glpat-|npm_)[A-Za-z0-9_\-]{6,}"#, marker),
        (#"(?i)\b((?:[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|passphrase|credential)[A-Za-z0-9_.-]*)|(?:[A-Za-z0-9_.-]*key))(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)"#, "$1$2\(marker)"),
        (#"(?i)\b(https?://)[^\s/@:]+:[^\s/@]+@"#, "$1\(marker)@"),
        (#"(?i)\b(https?://[^\s?#]+)\?[^\s#]*"#, "$1?\(marker)"),
        // A kebab-case run (a slug, a UUID, a date) is a name, not a credential.
        (#"(?<![A-Za-z0-9+/_=-])(?![a-z0-9]+(?:-[a-z0-9]+)+(?![A-Za-z0-9+/_=-]))(?=[A-Za-z0-9+/_=-]*[0-9])(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{24,}"#, marker),
    ].map { pattern, template in
        (try! NSRegularExpression(pattern: pattern), template)
    }

    public static func redact(_ text: String) -> String {
        var out = text
        for (regex, template) in rules {
            let range = NSRange(out.startIndex..., in: out)
            out = regex.stringByReplacingMatches(in: out, range: range, withTemplate: template)
        }
        return out
    }
}
