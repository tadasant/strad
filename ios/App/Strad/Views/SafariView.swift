import SafariServices
import SwiftUI

/// The console, and any web tile, in `SFSafariViewController`.
///
/// Not a `WKWebView`: the console signs in with Google, and Google refuses OAuth inside an
/// embedded web view. `SFSafariViewController` is Safari itself, out of the app's process —
/// Google admits it, the app cannot read the page or its cookies, and its cookie jar is the
/// app's own and persists, so the console's Google sign-in happens once on this phone and
/// lasts as long as the console session does. Settings → "Open web pages in Safari" sends
/// them to Safari instead, which shares Safari's own sign-in.
struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.barCollapsingEnabled = true
        let controller = SFSafariViewController(url: url, configuration: configuration)
        controller.dismissButtonStyle = .done
        return controller
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
