import Combine
import StradKit
import SwiftUI
import UIKit

/// The Zimmer button: ONE floating button over every screen of the app, in a window of its
/// own above the app's.
///
/// Its own window, rather than an overlay on the root view, because the app's screens are
/// presentations — an app opens as a full-screen cover, Settings and the editor as sheets,
/// the console in `SFSafariViewController` — and each of those is drawn above the root
/// view's overlays. A window above the app's is above all of them.
///
/// The window passes every touch through except one on the button (or on the sheet it
/// opens), so the app beneath works as if it were not there. The button is UIKit, not
/// SwiftUI, for that reason: a SwiftUI hosting view answers hit tests for its whole frame,
/// and a pass-through window cannot tell its button from its empty space.
@MainActor
enum ZimmerOverlay {
    private static var window: PassThroughWindow?

    /// Once per scene. A scene iOS disconnected and connected again is a new scene, and gets
    /// a new window; the old one goes with the old scene.
    static func install(in scene: UIWindowScene) {
        guard window?.windowScene !== scene else { return }
        window?.isHidden = true
        let window = PassThroughWindow(windowScene: scene)
        window.windowLevel = .normal + 1
        window.backgroundColor = .clear
        window.rootViewController = ZimmerOverlayController()
        window.isHidden = false
        Self.window = window
    }
}

/// A window that is only there where it has something: its button, or a sheet it presented.
final class PassThroughWindow: UIWindow {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        if rootViewController?.presentedViewController != nil { return hit }
        return hit === rootViewController?.view ? nil : hit
    }
}

final class ZimmerOverlayController: UIViewController, UIAdaptivePresentationControllerDelegate {
    private let button = UIButton(type: .custom)
    private var subscriptions: Set<AnyCancellable> = []
    /// Where the button rests: which side, and how far down the safe area (0…1). Kept, so it
    /// is where the person left it next launch.
    private var onRight: Bool
    private var heightFraction: CGFloat
    private var dragging = false
    private var opening = false
    /// The composer is being dismissed (Close, or a swipe that has not been cancelled). A send
    /// that fails meanwhile is shown once it is gone, by a new sheet.
    private var composerLeaving: Bool {
        get { ZimmerModel.shared.composerLeaving }
        set { ZimmerModel.shared.composerLeaving = newValue }
    }
    private static let size: CGFloat = 48
    private static let margin: CGFloat = 10

    private enum Keys {
        static let side = "zimmer.button.right"
        static let height = "zimmer.button.height"
    }

    init() {
        let defaults = UserDefaults.standard
        onRight = defaults.object(forKey: Keys.side) as? Bool ?? true
        heightFraction = CGFloat(defaults.object(forKey: Keys.height) as? Double ?? 0.82)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        view = UIView()
        view.backgroundColor = .clear
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        var configuration = UIButton.Configuration.plain()
        configuration.image = Self.mark()
        configuration.contentInsets = .zero
        button.configuration = configuration
        button.imageView?.contentMode = .scaleAspectFill
        button.clipsToBounds = true
        button.layer.cornerRadius = Self.size / 2
        button.layer.borderWidth = 1.5
        button.layer.borderColor = UIColor.white.withAlphaComponent(0.85).cgColor
        button.backgroundColor = .black
        button.frame = CGRect(x: 0, y: 0, width: Self.size, height: Self.size)
        button.accessibilityLabel = "Ask Zimmer about this screen"
        button.accessibilityIdentifier = "zimmer-button"
        button.addTarget(self, action: #selector(open), for: .touchUpInside)
        button.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(drag(_:))))
        // The shadow sits on a container: a view that clips its image cannot also cast one.
        let shadow = UIView(frame: button.frame)
        shadow.layer.shadowColor = UIColor.black.cgColor
        shadow.layer.shadowOpacity = 0.25
        shadow.layer.shadowRadius = 6
        shadow.layer.shadowOffset = CGSize(width: 0, height: 3)
        shadow.layer.shadowPath = UIBezierPath(ovalIn: button.bounds).cgPath
        shadow.addSubview(button)
        view.addSubview(shadow)

        ZimmerModel.shared.$showButton
            .receive(on: RunLoop.main)
            .sink { [weak self] show in self?.button.superview?.isHidden = !show }
            .store(in: &subscriptions)
        // A send that failed after its sheet was closed comes back here. Hidden button or
        // not: the failure is the person's request, not the button's.
        ZimmerModel.shared.sendFailed
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.presentPendingFailure() }
            .store(in: &subscriptions)
        NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
            .sink { [weak self] _ in self?.presentPendingFailure() }
            .store(in: &subscriptions)
    }

    /// The status bar is the app's to style, not this window's.
    private var appRoot: UIViewController? {
        view.window?.windowScene?.windows.first { $0 !== view.window && $0.windowLevel == .normal }?.rootViewController
    }

    override var childForStatusBarStyle: UIViewController? { appRoot }
    override var childForStatusBarHidden: UIViewController? { appRoot }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if !dragging { place(animated: false) }
    }

    /// Zimmer's mark, the browser extension's icon, drawn at the button's size. A system
    /// symbol if the asset is ever missing, so the button is never blank.
    private static func mark() -> UIImage? {
        guard let image = UIImage(named: "ZimmerMark") else {
            return UIImage(systemName: "sparkles")?.withTintColor(.white, renderingMode: .alwaysOriginal)
        }
        let rect = CGRect(origin: .zero, size: CGSize(width: size, height: size))
        return UIGraphicsImageRenderer(size: rect.size).image { _ in
            UIBezierPath(ovalIn: rect).addClip()
            image.draw(in: rect.insetBy(dx: -size * 0.06, dy: -size * 0.06))
        }
    }

    private var restingFrame: CGRect {
        let safe = view.bounds.inset(by: view.safeAreaInsets).insetBy(dx: Self.margin, dy: Self.margin)
        let x = onRight ? safe.maxX - Self.size : safe.minX
        let travel = max(0, safe.height - Self.size)
        let y = safe.minY + travel * min(max(heightFraction, 0), 1)
        return CGRect(x: x, y: y, width: Self.size, height: Self.size)
    }

    private func place(animated: Bool) {
        guard let container = button.superview else { return }
        let frame = restingFrame
        if animated {
            UIView.animate(withDuration: 0.25, delay: 0, usingSpringWithDamping: 0.8, initialSpringVelocity: 0.4) {
                container.frame = frame
            }
        } else {
            container.frame = frame
        }
    }

    /// Drag anywhere; let go and it settles against the nearer side.
    @objc private func drag(_ pan: UIPanGestureRecognizer) {
        guard let container = button.superview else { return }
        switch pan.state {
        case .began:
            dragging = true
        case .changed:
            let move = pan.translation(in: view)
            container.center = CGPoint(x: container.center.x + move.x, y: container.center.y + move.y)
            pan.setTranslation(.zero, in: view)
        case .ended, .cancelled, .failed:
            dragging = false
            let safe = view.bounds.inset(by: view.safeAreaInsets).insetBy(dx: Self.margin, dy: Self.margin)
            onRight = container.center.x > view.bounds.midX
            let travel = max(1, safe.height - Self.size)
            heightFraction = min(max((container.frame.minY - safe.minY) / travel, 0), 1)
            UserDefaults.standard.set(onRight, forKey: Keys.side)
            UserDefaults.standard.set(Double(heightFraction), forKey: Keys.height)
            place(animated: true)
        default:
            break
        }
    }

    /// Read the screen underneath, then open the composer over it. A send that failed and
    /// has not been shown yet comes first: the button opens that draft.
    @objc private func open() {
        guard presentedViewController == nil, !opening else { return }
        if presentPendingFailure() { return }
        opening = true
        Task { @MainActor in
            let context = await ScreenContextStore.shared.capture()
            opening = false
            // A send that failed while the screen was being read goes first.
            if presentPendingFailure() { return }
            presentComposer(ZimmerComposer(context: context, close: { [weak self] in self?.closeComposer() }))
        }
    }

    /// Open a sheet holding the oldest failed send nobody has shown, if there is one and
    /// nothing else is up. Claimed, so it is shown once.
    @discardableResult
    private func presentPendingFailure() -> Bool {
        guard view.window != nil, presentedViewController == nil, !opening,
              let failure = ZimmerModel.shared.outbox.claimFailure() else { return false }
        presentComposer(ZimmerComposer(context: failure.draft.context, restored: failure, close: { [weak self] in self?.closeComposer() }))
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        return true
    }

    private func presentComposer(_ root: ZimmerComposer) {
        let composer = UIHostingController(rootView: root)
        composer.presentationController?.delegate = self
        if let sheet = composer.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            // Opens tall, so the prompt, the mic and what will be sent fit above the
            // keyboard; a drag to medium shows the screen being described.
            sheet.selectedDetentIdentifier = .large
            sheet.prefersGrabberVisible = true
        }
        composerLeaving = false
        // The composer types, so its window takes the keyboard while it is up.
        view.window?.makeKey()
        present(composer, animated: true)
    }

    private func closeComposer() {
        composerLeaving = true
        dismiss(animated: true) { [weak self] in self?.composerGone() }
    }

    func presentationControllerWillDismiss(_ presentationController: UIPresentationController) {
        composerLeaving = true
        // A swipe let go of halfway springs back: the sheet is staying after all.
        presentationController.presentedViewController.transitionCoordinator?.animate(alongsideTransition: nil) { [weak self] context in
            if context.isCancelled { self?.composerLeaving = false }
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        composerGone()
    }

    /// The sheet is gone: the keyboard goes back to the app, and a send that failed while it
    /// was up (or on its way out) and was not shown in it gets a sheet of its own.
    private func composerGone() {
        composerLeaving = false
        returnKeyWindow()
        presentPendingFailure()
    }

    /// Hand the keyboard back to the app's own window.
    private func returnKeyWindow() {
        let others = view.window?.windowScene?.windows.filter { $0 !== view.window && !$0.isHidden } ?? []
        others.first(where: { $0.windowLevel == .normal })?.makeKey()
    }
}
