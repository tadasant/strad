import Foundation

/// Everything that can go wrong talking to strad, in words a person can act on.
public enum StradError: Error, Equatable, Sendable, CustomStringConvertible {
    /// No sign-in, or the grant is gone (revoked, expired, refused on refresh).
    case unauthorized
    /// The sign-in sheet or its callback said no, in these words.
    case signIn(String)
    /// The server could not be reached at all.
    case transport(String)
    /// An HTTP status the caller did not expect, with the server's words when it gave any.
    case http(status: Int, message: String?)
    /// A body that did not have the shape it should.
    case decoding(String)
    /// A JSON-RPC error from `/mcp`, or a refusal the app host made itself.
    case rpc(code: Int, message: String)
    /// strad answered `424`: this sign-in is not entitled to the slug.
    case notEntitled(slug: String)
    /// The slug ships no MCP App (no tool declares a `ui://` page, and none is listed).
    case noApp(slug: String)
    /// No strad address is configured.
    case noServer
    /// An edge in front of the server (Cloudflare, in front of Zimmer's `/mcp`: Access, or the
    /// zone-mTLS WAF) turned the request away before the server saw it: not a sign-in problem.
    case edgeRefused(status: Int)
    /// The server refused the host it was reached on (Rails' host allow-list): a server
    /// setting, not this client's credentials.
    case hostNotAllowed(host: String)

    public var description: String {
        switch self {
        case .unauthorized: return "Sign in to strad to continue."
        case let .signIn(message): return message
        case let .transport(message): return "Couldn't reach strad: \(message)"
        case let .http(status, message): return message.map { "strad answered \(status): \($0)" } ?? "strad answered \(status)."
        case let .decoding(what): return "strad sent something unexpected (\(what))."
        case let .rpc(_, message): return message
        case let .notEntitled(slug): return "This sign-in does not reach \(slug). Sign in again and leave it ticked."
        case let .noApp(slug): return "\(slug) ships no app."
        case .noServer: return "Set the address of your strad in Settings."
        case let .edgeRefused(status): return "The server's edge turned the request away (\(status))."
        case let .hostNotAllowed(host): return ClientCertificateEnrollment.explainUnlistedHost(host)
        }
    }
}
