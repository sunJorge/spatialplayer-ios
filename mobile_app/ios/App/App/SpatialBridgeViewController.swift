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

    private var immersiveEnabled: Bool = true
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

    @discardableResult
    public func ensureHdrMetalViewMounted() -> SpatialHdrMetalView? {
        if hdrMetalView == nil {
            hdrMetalView = SpatialHdrMetalView(frame: webView?.frame ?? UIScreen.main.bounds)
        }
        guard let mv = hdrMetalView, let wv = webView else { return hdrMetalView }
        // CRITICAL: In Capacitor 8, `self.view === self.webView`.
        // `hdrMetalView` MUST be inserted into `wv.superview` (UIWindow/container) strictly BELOW `wv`,
        // NEVER as a subview of `wv` itself (which would cover WebGL2 + HTML UI with an opaque Metal layer!).
        guard let host = wv.superview, host !== wv else { return mv }
        if mv.superview !== host {
            mv.removeFromSuperview()
            mv.frame = wv.frame
            mv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            host.insertSubview(mv, belowSubview: wv)
        } else {
            let mvIdx = host.subviews.firstIndex(of: mv) ?? Int.max
            let wvIdx = host.subviews.firstIndex(of: wv) ?? 0
            if mvIdx > wvIdx {
                host.insertSubview(mv, belowSubview: wv)
            }
            if mv.frame != wv.frame {
                mv.frame = wv.frame
            }
        }
        return mv
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        _ = ensureHdrMetalViewMounted()
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if let mv = hdrMetalView, let wv = webView, let host = wv.superview, mv.superview === host {
            if mv.frame != wv.frame {
                mv.frame = wv.frame
            }
        }
    }

    public override var prefersStatusBarHidden: Bool {
        return true
    }

    public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        return immersiveEnabled ? .all : []
    }

    public override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        return .landscape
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
        UIApplication.shared.isIdleTimerDisabled = true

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
