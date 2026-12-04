import Foundation

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One HTTP exchange, as data.
///
/// The seam exists so the OAuth and MCP clients can be tested without a network: StradKit's
/// tests inject a transport that answers from a script. It is also what lets the clients
/// compile on Linux, where `URLSession`'s async API is partial.
public protocol HTTPTransport: Sendable {
    func send(_ request: HTTPRequest) async throws -> HTTPResponse
}

public struct HTTPRequest: Hashable, Sendable {
    public var url: URL
    public var method: String
    public var headers: [String: String]
    public var body: Data?

    public init(url: URL, method: String, headers: [String: String] = [:], body: Data? = nil) {
        self.url = url
        self.method = method
        self.headers = headers
        self.body = body
    }
}

public struct HTTPResponse: Hashable, Sendable {
    public var statusCode: Int
    /// Lower-cased names.
    public var headers: [String: String]
    public var body: Data

    public init(statusCode: Int, headers: [String: String] = [:], body: Data = Data()) {
        self.statusCode = statusCode
        self.headers = Dictionary(headers.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { first, _ in first })
        self.body = body
    }
}

/// The production transport. Follows no redirect: nothing the app calls on strad
/// redirects, and a 302 from `/mcp` would only ever be a proxy in the way.
///
/// `clientCertificate` is how Zimmer's transport answers Cloudflare Access's request for
/// the phone's certificate; it presents only to the hosts its scope admits. Without one, a
/// client-certificate challenge goes on without a certificate, as it always has.
///
/// No cookie is ever stored or sent: no cookie jar at all, not even the ephemeral
/// configuration's in-memory one. Behind Cloudflare Access that is load-bearing, because
/// Access mints a `CF_Authorization` cookie on a request it admits, and a jar that kept it
/// would let later requests through without the certificate.
public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(timeout: TimeInterval = 60, clientCertificate: ClientCertificatePresenter? = nil) {
        self.session = URLSession(
            configuration: Self.configuration(timeout: timeout),
            delegate: TransportDelegate(clientCertificate: clientCertificate),
            delegateQueue: nil
        )
    }

    static func configuration(timeout: TimeInterval) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.httpCookieStorage = nil
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        return configuration
    }

    public func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        var urlRequest = URLRequest(url: request.url)
        urlRequest.httpShouldHandleCookies = false
        urlRequest.httpMethod = request.method
        urlRequest.httpBody = request.body
        for (name, value) in request.headers {
            urlRequest.setValue(value, forHTTPHeaderField: name)
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: urlRequest)
        } catch {
            throw StradError.transport(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw StradError.transport("no HTTP response")
        }
        var headers: [String: String] = [:]
        for (name, value) in http.allHeaderFields {
            if let name = name as? String, let value = value as? String {
                headers[name.lowercased()] = value
            }
        }
        return HTTPResponse(statusCode: http.statusCode, headers: headers, body: data)
    }
}

/// Refuses every redirect, and answers authentication challenges through the presenter.
final class TransportDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    let clientCertificate: ClientCertificatePresenter?

    init(clientCertificate: ClientCertificatePresenter?) {
        self.clientCertificate = clientCertificate
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard let clientCertificate else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let (disposition, credential) = clientCertificate.answer(challenge)
        completionHandler(disposition, credential)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
