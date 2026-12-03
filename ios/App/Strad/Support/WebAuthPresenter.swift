import AuthenticationServices
import StradKit
import UIKit

/// Opens strad's `/oauth/authorize` in the system sign-in sheet and returns the
/// `com.tadasant.strad:` callback it ended on.
///
/// The sheet is a real browser, which is the whole reason it is used: Google refuses to sign
/// anyone in inside an embedded web view (`disallowed_useragent`). Not ephemeral, so it
/// shares Safari's cookies and a Google session already there makes sign-in a tap.
@MainActor
final class WebAuthPresenter: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = WebAuthPresenter()
    private var current: ASWebAuthenticationSession?

    func present(_ url: URL) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: OAuthFlow.callbackScheme) { callback, error in
                if let callback {
                    continuation.resume(returning: callback)
                } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                    continuation.resume(throwing: StradError.signIn("Sign-in was cancelled."))
                } else {
                    continuation.resume(throwing: StradError.signIn(error?.localizedDescription ?? "The sign-in sheet closed without an answer."))
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            current = session
            if !session.start() {
                continuation.resume(throwing: StradError.signIn("The sign-in sheet could not open."))
            }
        }
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            return windows.first(where: \.isKeyWindow) ?? windows.first ?? ASPresentationAnchor()
        }
    }
}
