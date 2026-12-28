import UIKit
import WebKit
import Capacitor

/**
 * SpatialBridgeViewController — Capacitor 8 Landscape Shell for SpatialPlayer v2 on iOS (WO-12).
 *
 * - Registers local `SpatialPosePlugin` (ARKit headless 6DoF world tracking + >=100Hz CoreMotion IMU + replay/record).
 * - Enforces immersive landscape presentation, hides status bar & home indicator, and keeps screen awake.
 * - Enables `WKWebView.isInspectable = true` in Debug builds so WO-09B webinspector probes can attach directly.
 */
@objc(SpatialBridgeViewController)
public class SpatialBridgeViewController: CAPBridgeViewController {

    public static let orientationModeDefaultsKey = "spatial_display_orientation_mode_v1"

    public static func normalizeOrientationMode(_ raw: String?) -> String {
        let s = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch s {
        case "landscape_left", "left", "flipped", "reverse", "reversed":
            return "landscape_left"
        case "auto", "both", "free", "unlocked":
            return "auto"
        default:
            // Default: phone top/notch on LEFT, phone tail/charging port on RIGHT (UIInterfaceOrientation.landscapeRight)
            return "landscape_right"
        }
    }

    public static var lockedOrientationMode: String {
        get {
            return normalizeOrientationMode(UserDefaults.standard.string(forKey: orientationModeDefaultsKey))
        }
        set {
            let norm = normalizeOrientationMode(newValue)
            UserDefaults.standard.set(norm, forKey: orientationModeDefaultsKey)
        }
    }

    /// The app's own pages (home, create, account) are upright with a status bar; the player keeps its landscape lock.
    /// Starts true unless this launch goes straight to the player. Never stored.
    public private(set) static var menuPage: Bool = processLaunchQuery() == nil

    public static var lockedOrientationMask: UIInterfaceOrientationMask {
        if menuPage { return UIDevice.current.userInterfaceIdiom == .pad ? .all : .portrait }
        switch lockedOrientationMode {
        case "landscape_left":
            return .landscapeLeft
        case "auto":
            return .landscape
        default:
            return .landscapeRight
        }
    }

    private var immersiveEnabled: Bool = true
    private var isProgrammaticOrientationUpdate: Bool = false
    private var lastSyncedInterfaceOrientation: UIInterfaceOrientation = .unknown
    private var pendingGameLoopQuery: String? = nil
    public private(set) var hdrMetalView: SpatialHdrMetalView?
    public private(set) var posePlugin: SpatialPosePlugin?
    public private(set) var displayPlugin: SpatialDisplayPlugin?

    public var isImmersiveModeActive: Bool {
        return immersiveEnabled
    }

    public func setPendingGameLoopQuery(_ query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        pendingGameLoopQuery = trimmed
        Self.menuPage = false
    }

    public func setWebViewTransparentForNativeHdr(_ transparent: Bool) {
        // NOTE: In Capacitor 8 CAPBridgeViewController, `self.view === self.webView`!
        // Never set `view.backgroundColor = .black` here or it overwrites `webView.backgroundColor = .clear`!
        guard let wv = webView else { return }
        wv.isOpaque = !transparent
        wv.backgroundColor = transparent ? .clear : .black
        wv.scrollView.isOpaque = !transparent
        wv.scrollView.backgroundColor = transparent ? .clear : .black
        wv.superview?.backgroundColor = .black
    }

    public func syncHdrMetalViewGeometry() {
        guard let mv = hdrMetalView, let wv = webView, let host = wv.superview, host !== wv else { return }
        if mv.superview !== host {
            mv.removeFromSuperview()
            host.insertSubview(mv, belowSubview: wv)
        } else {
            let mvIdx = host.subviews.firstIndex(of: mv) ?? Int.max
            let wvIdx = host.subviews.firstIndex(of: wv) ?? 0
            if mvIdx > wvIdx {
                host.insertSubview(mv, belowSubview: wv)
            }
        }
        // CRITICAL: On UIKit orientation changes, rootViewController.view (=== webView in Capacitor 8)
        // carries a non-identity rotation transform + landscape bounds + window center.
        // Setting `mv.frame = wv.frame` when `transform != .identity` produces corrupted Metal bounds/rotation!
        // Sync explicit transform + bounds + center so Metal & WebView stay 100% locked together!
        mv.autoresizingMask = []
        if mv.transform != wv.transform {
            mv.transform = wv.transform
        }
        if mv.bounds != wv.bounds {
            mv.bounds = wv.bounds
        }
        if mv.center != wv.center {
            mv.center = wv.center
        }
        mv.resumeDisplayLinkIfNeeded()
    }

    @discardableResult
    public func ensureHdrMetalViewMounted() -> SpatialHdrMetalView? {
        if hdrMetalView == nil {
            hdrMetalView = SpatialHdrMetalView(frame: webView?.bounds ?? UIScreen.main.bounds)
        }
        guard let mv = hdrMetalView, let wv = webView else { return hdrMetalView }
        // CRITICAL: In Capacitor 8, `self.view === self.webView`.
        // `hdrMetalView` MUST be inserted into `wv.superview` (UIWindow/container) strictly BELOW `wv`,
        // NEVER as a subview of `wv` itself (which would cover WebGL2 + HTML UI with an opaque Metal layer!).
        guard let host = wv.superview, host !== wv else { return mv }
        if mv.superview !== host {
            mv.removeFromSuperview()
            host.insertSubview(mv, belowSubview: wv)
        } else {
            let mvIdx = host.subviews.firstIndex(of: mv) ?? Int.max
            let wvIdx = host.subviews.firstIndex(of: wv) ?? 0
            if mvIdx > wvIdx {
                host.insertSubview(mv, belowSubview: wv)
            }
        }
        syncHdrMetalViewGeometry()
        return mv
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        _ = ensureHdrMetalViewMounted()
        requestLockedOrientationGeometryIfNeeded()
        posePlugin?.refreshInterfaceOrientationNow()
        if let ori = view.window?.windowScene?.interfaceOrientation, ori != .unknown {
            lastSyncedInterfaceOrientation = ori
        }
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        syncHdrMetalViewGeometry()
        posePlugin?.refreshInterfaceOrientationNow()
    }

    public override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.syncHdrMetalViewGeometry()
        }, completion: { [weak self] _ in
            guard let self = self else { return }
            self.syncHdrMetalViewGeometry()
            self.posePlugin?.refreshInterfaceOrientationNow()
            let newOri = self.view.window?.windowScene?.interfaceOrientation ?? .unknown
            if newOri != .unknown && newOri != self.lastSyncedInterfaceOrientation {
                let hadPrev = (self.lastSyncedInterfaceOrientation != .unknown)
                self.lastSyncedInterfaceOrientation = newOri
                if hadPrev && !Self.menuPage {
                    // Cleanly re-anchor ARKit/IMU 6DoF origin for the new interface orientation while preserving tuned offset
                    self.hdrMetalView?.recenterOriginPreservingManualOffset()
                    let activeStr = (newOri == .landscapeLeft) ? "landscape_left" : "landscape_right"
                    self.displayPlugin?.notifyDisplayOrientationChanged(
                        mode: Self.lockedOrientationMode,
                        activeOrientation: activeStr
                    )
                }
            }
        })
    }

    public override var prefersStatusBarHidden: Bool {
        return !Self.menuPage
    }

    public override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        return immersiveEnabled ? .all : []
    }

    public override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        return Self.lockedOrientationMask
    }

    public override var preferredInterfaceOrientationForPresentation: UIInterfaceOrientation {
        if Self.menuPage { return .portrait }
        return Self.lockedOrientationMode == "landscape_left" ? .landscapeLeft : .landscapeRight
    }

    public override var shouldAutorotate: Bool {
        return isProgrammaticOrientationUpdate || Self.menuPage || Self.lockedOrientationMode == "auto"
    }

    private func requestLockedOrientationGeometryIfNeeded() {
        let mask = Self.lockedOrientationMask
        isProgrammaticOrientationUpdate = true
        if #available(iOS 16.0, *) {
            setNeedsUpdateOfSupportedInterfaceOrientations()
            if let winScene = view.window?.windowScene
                ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
                let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mask)
                winScene.requestGeometryUpdate(prefs) { [weak self] _ in
                    DispatchQueue.main.async {
                        self?.syncHdrMetalViewGeometry()
                        self?.posePlugin?.refreshInterfaceOrientationNow()
                    }
                }
            }
        } else {
            let target: UIInterfaceOrientation = Self.menuPage ? .portrait : (Self.lockedOrientationMode == "landscape_left") ? .landscapeLeft : .landscapeRight
            UIDevice.current.setValue(target.rawValue, forKey: "orientation")
            UIViewController.attemptRotationToDeviceOrientation()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.48) { [weak self] in
            self?.isProgrammaticOrientationUpdate = false
        }
    }

    @discardableResult
    public func setLandscapeOrientationMode(_ mode: String) -> [String: Any] {
        let norm = Self.normalizeOrientationMode(mode)
        Self.lockedOrientationMode = norm
        if Self.menuPage { setMenuPage(false) } // only the player asks for a landscape side
        requestLockedOrientationGeometryIfNeeded()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.38) { [weak self] in
            guard let self = self else { return }
            self.syncHdrMetalViewGeometry()
            self.posePlugin?.refreshInterfaceOrientationNow()
            let curOri = self.view.window?.windowScene?.interfaceOrientation ?? .unknown
            if curOri != .unknown && curOri != self.lastSyncedInterfaceOrientation {
                let hadPrev = (self.lastSyncedInterfaceOrientation != .unknown)
                self.lastSyncedInterfaceOrientation = curOri
                if hadPrev && !Self.menuPage {
                    self.hdrMetalView?.recenterOriginPreservingManualOffset()
                    let activeStr = (curOri == .landscapeLeft) ? "landscape_left" : "landscape_right"
                    self.displayPlugin?.notifyDisplayOrientationChanged(
                        mode: Self.lockedOrientationMode,
                        activeOrientation: activeStr
                    )
                }
            }
        }
        let activeOri = view.window?.windowScene?.interfaceOrientation
        let activeStr: String
        switch activeOri {
        case .landscapeLeft: activeStr = "landscape_left"
        case .landscapeRight: activeStr = "landscape_right"
        default: activeStr = norm
        }
        return [
            "ok": true,
            "mode": norm,
            "activeOrientation": activeStr
        ]
    }

    /// Upright pages of the app (true) or the player (false).
    public func setMenuPage(_ menu: Bool) {
        let changed = Self.menuPage != menu
        Self.menuPage = menu
        applyImmersiveMode(enabled: !menu, lockLandscape: true, keepScreenOn: !menu)
        if changed { requestLockedOrientationGeometryIfNeeded() }
    }

    public func applyImmersiveMode(enabled: Bool, lockLandscape: Bool, keepScreenOn: Bool) {
        immersiveEnabled = enabled
        UIApplication.shared.isIdleTimerDisabled = keepScreenOn || enabled
        // Note: `CAPBridgeViewController` (Capacitor 8 SystemBars.swift) owns `prefersHomeIndicatorAutoHidden`
        // via `CAPSystemBarsPlugin.hideHomeIndicator` (default hidden=true in capacitor.config.json).
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
        if #available(iOS 16.0, *), lockLandscape {
            setNeedsUpdateOfSupportedInterfaceOrientations()
        }
    }

    public override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let config = super.webViewConfiguration(for: instanceConfiguration)
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        if #available(iOS 14.0, *) {
            config.limitsNavigationsToAppBoundDomains = false
        }
        return config
    }

    public override func capacitorDidLoad() {
        super.capacitorDidLoad()
        let pose = SpatialPosePlugin()
        let display = SpatialDisplayPlugin()
        self.posePlugin = pose
        self.displayPlugin = display
        bridge?.registerPluginInstance(pose)
        bridge?.registerPluginInstance(display)
        bridge?.registerPluginInstance(JobNoticePlugin())
        UIApplication.shared.isIdleTimerDisabled = !Self.menuPage

        if let wv = webView {
            // Instantiate Metal view early so `isMetalReady` is known for `getDisplayMetrics()`,
            // but mount it into `wv.superview` strictly below `wv` once attached to the window hierarchy!
            if self.hdrMetalView == nil {
                let metalView = SpatialHdrMetalView(frame: UIScreen.main.bounds)
                metalView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                self.hdrMetalView = metalView
            }
            if let mv = self.hdrMetalView {
                pose.nativePoseConsumer = mv
                display.attachNativeDependencies(metalView: mv, posePlugin: pose)
            }

            wv.backgroundColor = .black
            wv.scrollView.backgroundColor = .black
            wv.scrollView.contentInsetAdjustmentBehavior = .never
            wv.scrollView.isScrollEnabled = false
            wv.scrollView.bounces = false
            wv.scrollView.bouncesZoom = false
            wv.scrollView.pinchGestureRecognizer?.isEnabled = false
            #if DEBUG
            if #available(iOS 16.4, *) {
                wv.isInspectable = true
            }
            #endif
        }

        applySpatialLaunchQuery()
    }

    private func resolveSpatialLaunchQuery() -> String? {
        if let gameLoopQ = pendingGameLoopQuery?.trimmingCharacters(in: .whitespacesAndNewlines),
           !gameLoopQ.isEmpty {
            return gameLoopQ
        }
        return Self.processLaunchQuery()
    }

    private static func processLaunchQuery() -> String? {
        let procInfo = ProcessInfo.processInfo
        if let rawB64 = procInfo.environment["SPATIAL_QUERY_B64"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawB64.isEmpty,
           let data = Data(base64Encoded: rawB64),
           let decoded = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !decoded.isEmpty {
            return decoded
        }

        let args = procInfo.arguments
        for i in 0..<args.count {
            let arg = args[i]
            if arg.hasPrefix("--spatial-query-b64=") {
                let rawB64 = String(arg.dropFirst("--spatial-query-b64=".count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawB64.isEmpty,
                   let data = Data(base64Encoded: rawB64),
                   let decoded = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !decoded.isEmpty {
                    return decoded
                }
            } else if arg == "--spatial-query-b64", i + 1 < args.count {
                let rawB64 = args[i + 1].trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawB64.isEmpty,
                   let data = Data(base64Encoded: rawB64),
                   let decoded = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !decoded.isEmpty {
                    return decoded
                }
            }
        }

        if let rawQuery = procInfo.environment["SPATIAL_QUERY"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawQuery.isEmpty {
            return rawQuery
        }

        return nil
    }

    private func applySpatialLaunchQuery() {
        guard let rawQuery = resolveSpatialLaunchQuery(), let wv = self.webView else { return }
        let normalizedQuery = rawQuery.hasPrefix("?") ? rawQuery : "?\(rawQuery)"
        guard let encodedJson = try? JSONSerialization.data(withJSONObject: [normalizedQuery], options: []),
              let jsonArrStr = String(data: encodedJson, encoding: .utf8),
              jsonArrStr.count >= 4 else {
            return
        }
        // Extract the JSON-escaped string literal from `["?..."]`
        let jsStringLiteral = String(jsonArrStr.dropFirst().dropLast())
        let bootstrapJs = """
        (function() {
          var q = \(jsStringLiteral);
          window.__SPATIAL_NATIVE_LAUNCH_QUERY = q;
          try {
            if (!window.location.search && !window.sessionStorage.getItem('__spatial_launch_q_applied')) {
              window.sessionStorage.setItem('__spatial_launch_q_applied', '1');
              var p = window.location.pathname || '/';
              window.history.replaceState(null, '', p + q);
            }
          } catch (e) {}
        })();
        """
        let userScript = WKUserScript(
            source: bootstrapJs,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        wv.configuration.userContentController.addUserScript(userScript)
    }
}
