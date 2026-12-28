import Foundation
import Darwin
import UIKit
import QuartzCore
import WebKit
import Network
import Metal
import AVFoundation
import ARKit
import CryptoKit
import Capacitor

/**
 * SpatialDisplayPlugin — Capacitor 8 iOS Immersive Fullscreen, Physical Display Metrics &
 * Native Remote Tunnel Loopback Proxy (`?k=` -> `Cookie: cfk=...`) Plugin (G4D-I01).
 *
 * Kept separate from `SpatialPosePlugin` to preserve strict Swift/Kotlin/TS `SpatialPose` contract parity.
 */
@objc(SpatialDisplayPlugin)
public class SpatialDisplayPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "SpatialDisplayPlugin"
    public let jsName = "SpatialDisplay"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setImmersiveMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPageMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setDisplayOrientation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDisplayOrientation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDisplayMetrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPerfCounters", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setHdrMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setScreenBrightness", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureNativeHdrPortal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureNativeHdr3dgs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateNativeHdrFrame", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getNativeHdrTime", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureRemoteServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getRemoteServerStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureNativePlayer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPlaybackState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setViewConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVrOverlayQuads", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetTracking", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureEvalFrame", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCacheStats", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "roomScanControl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "roomScanSaveLocal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "roomScanListLocal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "roomScanRenameLocal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "roomScanDeleteLocal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSceneAvatars", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateAvatarSpeech", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "speakAvatarText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopAvatarSpeech", returnType: CAPPluginReturnPromise)
    ]

    private static let cachedDeviceMachine: String = readDeviceMachineIdentifier()
    private var hdrModeEnabled: Bool = false
    private var brightnessLockActive: Bool = false
    private var lockedBrightnessTarget: CGFloat = 0.62
    private var savedOriginalBrightness: CGFloat? = nil
    private var brightnessObserversInstalled: Bool = false
    private var applyingOwnBrightness: Bool = false

    private let remoteProxy = SpatialRemoteProxy()
    private let spzDiskCache = PersistentSpzDiskCache()
    private let proxyControlQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.display.proxycontrol",
        qos: .userInitiated
    )
    private let cacheControlQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.display.cachecontrol",
        qos: .utility
    )
    private var splatLoadGeneration: UInt64 = 0
    private var activeSplatDownloadTask: URLSessionDataTask? = nil
    private let splatDownloadDelegate = ProxyPrefetchSessionDelegate()
    private var splatDownloadSession: URLSession? = nil
    private weak var boundMetalView: SpatialHdrMetalView?
    private weak var boundPosePlugin: SpatialPosePlugin?
    private let avatarSpeechBridge = SpatialAvatarSpeechBridge()

    public func attachNativeDependencies(metalView: SpatialHdrMetalView, posePlugin: SpatialPosePlugin) {
        self.boundMetalView = metalView
        self.boundPosePlugin = posePlugin
        metalView.onPlayerStateChanged = { [weak self] state in
            self?.notifyListeners("nativePlayerState", data: state)
        }
        metalView.onNativeVrPoseTick = { [weak self] pose in
            self?.notifyListeners("nativeVrPose", data: pose)
        }
        metalView.onGazeAction = { [weak self] action in
            self?.notifyListeners("nativeGazeAction", data: action)
        }
        avatarSpeechBridge.onSpeechFinished = { [weak self] instanceId, reason, speechSeq in
            self?.notifyListeners("avatarSpeechState", data: [
                "active": false,
                "instanceId": instanceId,
                "reason": reason,
                "speechSeq": speechSeq
            ])
        }
        let proxySt = remoteProxy.currentStatus()
        if proxySt.configured {
            metalView.setRemoteAssetBaseUrls([proxySt.proxyBaseUrl, proxySt.remoteOrigin])
        }
    }

    private func syncRemoteAssetBaseUrlsOnMain(metalView: SpatialHdrMetalView, extraMediaUrls: [String] = []) {
        var bases: [String] = []
        let proxySt = remoteProxy.currentStatus()
        if proxySt.configured {
            if !proxySt.proxyBaseUrl.isEmpty { bases.append(proxySt.proxyBaseUrl) }
            if !proxySt.remoteOrigin.isEmpty { bases.append(proxySt.remoteOrigin) }
        }
        for raw in extraMediaUrls {
            guard !raw.isEmpty,
                  let comps = URLComponents(string: raw),
                  let scheme = comps.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = comps.host, !host.isEmpty else { continue }
            let hostPart = (host.contains(":") && !host.hasPrefix("[")) ? "[\(host)]" : host
            let portPart = comps.port.map { ":\($0)" } ?? ""
            bases.append("\(scheme)://\(hostPart)\(portPart)")
        }
        if let wvUrl = bridge?.webView?.url,
           let scheme = wvUrl.scheme?.lowercased(),
           (scheme == "http" || scheme == "https"),
           let host = wvUrl.host, !host.isEmpty {
            let hostPart = (host.contains(":") && !host.hasPrefix("[")) ? "[\(host)]" : host
            let portPart = wvUrl.port.map { ":\($0)" } ?? ""
            bases.append("\(scheme)://\(hostPart)\(portPart)")
        }
        if !bases.isEmpty {
            metalView.setRemoteAssetBaseUrls(bases)
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        activeSplatDownloadTask?.cancel()
        splatDownloadSession?.invalidateAndCancel()
        avatarSpeechBridge.stopAsync()
        remoteProxy.shutdown()
    }

    // MARK: - Device Model & Physical Display Metrics

    private static func readDeviceMachineIdentifier() -> String {
        var sysinfo = utsname()
        uname(&sysinfo)
        let machineMirror = Mirror(reflecting: sysinfo.machine)
        let identifier = machineMirror.children.reduce(into: "") { acc, elem in
            guard let value = elem.value as? Int8, value != 0 else { return }
            acc.append(Character(UnicodeScalar(UInt8(bitPattern: value))))
        }
        return identifier.isEmpty ? "unknown" : identifier
    }

    /// Exact landscape physical display dimensions (widthMm, heightMm) for known iPhone hardware identifiers.
    private static func knownLandscapeDimensionsMm(forMachine model: String) -> (Double, Double)? {
        switch model {
        case "iPhone13,2", "iPhone13,3": // iPhone 12 / 12 Pro (6.1", 460 ppi, 2532x1170)
            return (139.8, 64.6)
        case "iPhone13,1": // iPhone 12 mini (5.4", 476 ppi)
            return (124.9, 57.6)
        case "iPhone13,4": // iPhone 12 Pro Max (6.7", 458 ppi)
            return (154.0, 71.1)
        case "iPhone14,5", "iPhone14,2", "iPhone14,7": // iPhone 13 / 13 Pro / 14 (6.1")
            return (139.8, 64.6)
        case "iPhone14,4": // iPhone 13 mini (5.4")
            return (124.9, 57.6)
        case "iPhone14,3", "iPhone14,8": // iPhone 13 Pro Max / 14 Plus (6.7")
            return (154.0, 71.1)
        case "iPhone15,2", "iPhone15,4", "iPhone16,1", "iPhone17,3": // 14 Pro / 15 / 15 Pro / 16
            return (141.0, 65.1)
        case "iPhone15,3", "iPhone15,5", "iPhone16,2", "iPhone17,4": // 14 Pro Max / 15 Plus / 15 Pro Max / 16 Plus
            return (154.5, 71.3)
        case "iPhone17,1": // iPhone 16 Pro (6.3")
            return (144.8, 66.7)
        case "iPhone17,2": // iPhone 16 Pro Max (6.9")
            return (158.4, 72.9)
        default:
            return nil
        }
    }

    private func activeScreenOnMain() -> UIScreen {
        if let screen = bridge?.viewController?.view.window?.windowScene?.screen {
            return screen
        }
        if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
            return scene.screen
        }
        return UIScreen.main
    }

    private func buildDisplayMetricsDictionaryOnMain(immersiveOverride: Bool?) -> [String: Any] {
        let screen = activeScreenOnMain()
        let nativeBounds = screen.nativeBounds
        let scale = Double(screen.scale > 0 ? screen.scale : 2.0)
        let nativeScale = Double(screen.nativeScale > 0 ? screen.nativeScale : screen.scale)

        let longPxRaw = max(Double(nativeBounds.width), Double(nativeBounds.height))
        let shortPxRaw = min(Double(nativeBounds.width), Double(nativeBounds.height))
        let longPx = longPxRaw > 0 ? longPxRaw : max(Double(screen.bounds.width), Double(screen.bounds.height)) * scale
        let shortPx = shortPxRaw > 0 ? shortPxRaw : min(Double(screen.bounds.width), Double(screen.bounds.height)) * scale

        let widthPx = max(1, Int(longPx.rounded()))
        let heightPx = max(1, Int(shortPx.rounded()))

        let model = SpatialDisplayPlugin.cachedDeviceMachine
        let landscapeWidthMm: Double
        let landscapeHeightMm: Double
        if let known = SpatialDisplayPlugin.knownLandscapeDimensionsMm(forMachine: model) {
            landscapeWidthMm = known.0
            landscapeHeightMm = known.1
        } else {
            let assumedPpi = (max(scale, nativeScale) >= 3.0) ? 460.0 : 326.0
            let rawLongMm = (Double(widthPx) / assumedPpi) * 25.4
            let rawShortMm = (Double(heightPx) / assumedPpi) * 25.4
            landscapeWidthMm = min(max(rawLongMm, 90.0), 340.0)
            landscapeHeightMm = min(max(rawShortMm, 45.0), 260.0)
        }

        let xdpi = (Double(widthPx) / landscapeWidthMm) * 25.4
        let ydpi = (Double(heightPx) / landscapeHeightMm) * 25.4

        let vc = bridge?.viewController as? SpatialBridgeViewController
        let immersive = immersiveOverride ?? vc?.isImmersiveModeActive ?? true
        let wideColorGamut = screen.traitCollection.displayGamut == .P3
        var potentialEdrHeadroom = 1.0
        var currentEdrHeadroom = 1.0
        var hdrSupported = false
        if #available(iOS 16.0, *) {
            potentialEdrHeadroom = Double(screen.potentialEDRHeadroom)
            currentEdrHeadroom = Double(screen.currentEDRHeadroom)
            hdrSupported = potentialEdrHeadroom > 1.1
        } else {
            hdrSupported = SpatialDisplayPlugin.knownLandscapeDimensionsMm(forMachine: model) != nil && wideColorGamut
            if hdrSupported { potentialEdrHeadroom = 2.0 }
        }

        let metalReady = (vc?.hdrMetalView?.isMetalReady ?? false)

        return [
            "ok": true,
            "immersive": immersive,
            "deviceModel": model,
            "widthPx": widthPx,
            "heightPx": heightPx,
            "scale": scale,
            "landscapeWidthMm": landscapeWidthMm,
            "landscapeHeightMm": landscapeHeightMm,
            "screenWidthMm": landscapeWidthMm,
            "screenHeightMm": landscapeHeightMm,
            "xdpi": xdpi,
            "ydpi": ydpi,
            "hdrSupported": hdrSupported,
            "nativeHdrMetalSupported": metalReady,
            "nativeHdr3dgsSupported": metalReady,
            "potentialEdrHeadroom": potentialEdrHeadroom,
            "currentEdrHeadroom": currentEdrHeadroom,
            "screenBrightness": Double(screen.brightness),
            "screenBrightnessLocked": brightnessLockActive,
            "effectiveEdrCap": Double(vc?.hdrMetalView?.currentEffectiveEdrCap() ?? 1.95),
            "wideColorGamut": wideColorGamut,
            "hdrModeEnabled": hdrModeEnabled && hdrSupported,
            "orientationMode": SpatialBridgeViewController.lockedOrientationMode,
            "platform": "ios"
        ]
    }

    private func applyEdrPreferenceOnLayerTree(_ rootLayer: CALayer?, enabled: Bool) {
        guard let layer = rootLayer else { return }
        if #available(iOS 16.0, *) {
            if let metalLayer = layer as? CAMetalLayer {
                metalLayer.wantsExtendedDynamicRangeContent = enabled
            }
        }
        if let subs = layer.sublayers {
            for sub in subs {
                applyEdrPreferenceOnLayerTree(sub, enabled: enabled)
            }
        }
    }

    // MARK: - VR Box Hardware Screen Brightness Lock & Auto-Restore

    private func installBrightnessObserversIfNeededOnMain() {
        guard !brightnessObserversInstalled else { return }
        brightnessObserversInstalled = true
        let nc = NotificationCenter.default
        nc.addObserver(
            self,
            selector: #selector(handleAppWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleAppDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleScreenBrightnessDidChange),
            name: UIScreen.brightnessDidChangeNotification,
            object: nil
        )
    }

    private func applyScreenBrightnessOnMain(_ value: CGFloat) {
        let clamped = min(max(value, 0.15), 1.0)
        let screen = activeScreenOnMain()
        applyingOwnBrightness = true
        screen.brightness = clamped
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            self?.applyingOwnBrightness = false
        }
    }

    @objc private func handleAppWillResignActive() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.brightnessLockActive, let orig = self.savedOriginalBrightness else { return }
            self.applyScreenBrightnessOnMain(orig)
        }
    }

    @objc private func handleAppDidBecomeActive() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.brightnessLockActive else { return }
            let screen = self.activeScreenOnMain()
            self.savedOriginalBrightness = screen.brightness
            self.applyScreenBrightnessOnMain(self.lockedBrightnessTarget)
        }
    }

    @objc private func handleScreenBrightnessDidChange() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  self.brightnessLockActive,
                  !self.applyingOwnBrightness,
                  UIApplication.shared.applicationState == .active else { return }
            let screen = self.activeScreenOnMain()
            if abs(screen.brightness - self.lockedBrightnessTarget) > 0.025 {
                self.applyScreenBrightnessOnMain(self.lockedBrightnessTarget)
            }
        }
    }

    @objc func setScreenBrightness(_ call: CAPPluginCall) {
        let locked = call.getBool("locked", false)
        let brightnessVal = call.getDouble("brightness")
        let restore = call.getBool("restore", true)

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false, "locked": false])
                return
            }
            self.installBrightnessObserversIfNeededOnMain()
            let screen = self.activeScreenOnMain()
            if locked {
                if !self.brightnessLockActive {
                    self.savedOriginalBrightness = screen.brightness
                }
                if let b = brightnessVal, b.isFinite {
                    self.lockedBrightnessTarget = CGFloat(min(max(b, 0.15), 1.0))
                }
                self.brightnessLockActive = true
                self.applyScreenBrightnessOnMain(self.lockedBrightnessTarget)
            } else {
                self.brightnessLockActive = false
                if restore, let orig = self.savedOriginalBrightness {
                    self.savedOriginalBrightness = nil
                    self.applyScreenBrightnessOnMain(orig)
                } else {
                    self.savedOriginalBrightness = nil
                }
            }
            call.resolve([
                "ok": true,
                "locked": self.brightnessLockActive,
                "targetBrightness": Double(self.lockedBrightnessTarget),
                "screenBrightness": Double(screen.brightness)
            ])
        }
    }

    // MARK: - Capacitor Plugin Methods

    @objc func setHdrMode(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false, "hdrModeEnabled": false])
                return
            }
            self.hdrModeEnabled = enabled
            let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: nil)
            let effHdr = (metrics["hdrModeEnabled"] as? Bool) ?? false
            self.applyEdrPreferenceOnLayerTree(self.bridge?.webView?.layer, enabled: effHdr)
            if let vc = self.bridge?.viewController as? SpatialBridgeViewController,
               let metalView = vc.hdrMetalView,
               metalView.isNativeV2Active() {
                metalView.updateViewConfig(
                    viewMode: nil,
                    bulletMode: nil,
                    hdrEnabled: effHdr,
                    ipdMm: nil,
                    lensShift: nil,
                    k1: nil,
                    k2: nil,
                    reliefScale: nil,
                    frameLock: nil
                )
            } else if !effHdr {
                self.splatLoadGeneration &+= 1
                self.activeSplatDownloadTask?.cancel()
                self.activeSplatDownloadTask = nil
                if let vc = self.bridge?.viewController as? SpatialBridgeViewController {
                    vc.hdrMetalView?.stop()
                    vc.setWebViewTransparentForNativeHdr(false)
                }
            }
            call.resolve(metrics)
        }
    }

    private func ensureSplatDownloadSessionOnMain() -> URLSession {
        if let existing = splatDownloadSession {
            return existing
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30.0
        cfg.timeoutIntervalForResource = 120.0
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        let session = URLSession(configuration: cfg, delegate: splatDownloadDelegate, delegateQueue: nil)
        splatDownloadSession = session
        return session
    }

    @objc func configureNativeHdrPortal(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        let url = call.getString("url")
        let isHlg = call.getBool("isHlg", true)
        let playing = call.getBool("playing", true)
        let currentTimeSec = call.getDouble("currentTimeSec", 0.0)
        let muted = call.getBool("muted", false)
        let volume = call.getFloat("volume", 1.0)

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let vc = self.bridge?.viewController as? SpatialBridgeViewController,
                  let metalView = vc.ensureHdrMetalViewMounted() else {
                call.resolve(["ok": false, "active": false, "metalReady": false])
                return
            }
            self.splatLoadGeneration &+= 1
            self.activeSplatDownloadTask?.cancel()
            self.activeSplatDownloadTask = nil
            let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: nil)
            let mountedBelowWebView = (metalView.superview != nil) && (metalView.superview !== vc.webView)
            let canRun = enabled && mountedBelowWebView && metalView.isMetalReady
            if canRun {
                vc.setWebViewTransparentForNativeHdr(true)
                metalView.configure(
                    enabled: true,
                    url: url,
                    isHlg: isHlg,
                    playing: playing,
                    currentTimeSec: currentTimeSec,
                    muted: muted,
                    volume: volume
                )
            } else {
                let lastTime = metalView.currentPlaybackTimeSec()
                metalView.stop()
                vc.setWebViewTransparentForNativeHdr(false)
                call.resolve([
                    "ok": true,
                    "active": false,
                    "metalReady": metalView.isMetalReady,
                    "currentTimeSec": lastTime,
                    "potentialEdrHeadroom": metrics["potentialEdrHeadroom"] ?? 1.0,
                    "currentEdrHeadroom": metrics["currentEdrHeadroom"] ?? 1.0
                ])
                return
            }
            call.resolve([
                "ok": true,
                "active": true,
                "metalReady": metalView.isMetalReady,
                "currentTimeSec": metalView.currentPlaybackTimeSec(),
                "potentialEdrHeadroom": metrics["potentialEdrHeadroom"] ?? 1.0,
                "currentEdrHeadroom": metrics["currentEdrHeadroom"] ?? 1.0
            ])
        }
    }

    @objc func configureNativeHdr3dgs(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        let rawUrl = call.getString("url")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let placementMode = call.getString("placementMode") ?? "full"
        let envId = call.getString("envId") ?? "alpine_terrace"

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let vc = self.bridge?.viewController as? SpatialBridgeViewController,
                  let metalView = vc.ensureHdrMetalViewMounted() else {
                call.resolve([
                    "ok": false,
                    "active": false,
                    "metalReady": false,
                    "error": "Native HDR Metal view unavailable"
                ])
                return
            }

            self.splatLoadGeneration &+= 1
            let myGen = self.splatLoadGeneration
            self.activeSplatDownloadTask?.cancel()
            self.activeSplatDownloadTask = nil

            if !enabled {
                metalView.stop3dgs(keepVideoActive: false)
                if !metalView.isActiveNow() {
                    vc.setWebViewTransparentForNativeHdr(false)
                }
                call.resolve([
                    "ok": true,
                    "active": false,
                    "metalReady": metalView.isMetalReady,
                    "currentTimeSec": metalView.currentPlaybackTimeSec()
                ])
                return
            }

            let mountedBelowWebView = (metalView.superview != nil) && (metalView.superview !== vc.webView)
            guard mountedBelowWebView && metalView.isMetalReady else {
                call.resolve([
                    "ok": false,
                    "active": false,
                    "metalReady": metalView.isMetalReady,
                    "error": "Native Metal renderer unavailable"
                ])
                return
            }

            guard let urlStr = rawUrl, !urlStr.isEmpty, let targetUrl = URL(string: urlStr) else {
                call.resolve([
                    "ok": false,
                    "active": false,
                    "metalReady": metalView.isMetalReady,
                    "error": "Invalid 3DGS SPZ URL"
                ])
                return
            }

            // Instant <1ms re-activation if the exact same .spz is already loaded on GPU
            if let hit = metalView.activateLoaded3dgsIfSameUrl(urlStr, placementMode: placementMode, envId: envId) {
                vc.setWebViewTransparentForNativeHdr(true)
                call.resolve([
                    "ok": true,
                    "active": true,
                    "metalReady": true,
                    "numGaussians": hit.numGaussians,
                    "loadMs": hit.loadMs,
                    "sceneHi": Double(hit.sceneHi),
                    "sceneMid": Double(hit.sceneMid),
                    "currentTimeSec": metalView.currentPlaybackTimeSec()
                ])
                return
            }

            // Cancel any in-flight unpack from a superseded moment before downloading the new .spz
            metalView.cancelPending3dgsLoad()

            var req = URLRequest(url: targetUrl)
            req.httpMethod = "GET"
            req.cachePolicy = .reloadIgnoringLocalCacheData
            req.httpShouldHandleCookies = false
            req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
            if let cookies = HTTPCookieStorage.shared.cookies(for: targetUrl), !cookies.isEmpty {
                for (k, v) in HTTPCookie.requestHeaderFields(with: cookies) {
                    req.setValue(v, forHTTPHeaderField: k)
                }
            }

            let tStart = CACurrentMediaTime()
            let session = self.ensureSplatDownloadSessionOnMain()
            let task = session.dataTask(with: req) { [weak self, weak vc, weak metalView] data, response, error in
                DispatchQueue.main.async {
                    guard let self = self, let vc = vc, let metalView = metalView else {
                        call.resolve([
                            "ok": false,
                            "active": false,
                            "metalReady": false,
                            "error": "SpatialDisplayPlugin deallocated"
                        ])
                        return
                    }
                    guard self.splatLoadGeneration == myGen else {
                        call.resolve([
                            "ok": false,
                            "active": false,
                            "metalReady": metalView.isMetalReady,
                            "cancelled": true,
                            "error": "3DGS load superseded"
                        ])
                        return
                    }
                    self.activeSplatDownloadTask = nil

                    if let err = error {
                        call.resolve([
                            "ok": false,
                            "active": false,
                            "metalReady": metalView.isMetalReady,
                            "error": err.localizedDescription
                        ])
                        return
                    }
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                        let code = (response as? HTTPURLResponse)?.statusCode ?? -1
                        call.resolve([
                            "ok": false,
                            "active": false,
                            "metalReady": metalView.isMetalReady,
                            "error": "SPZ download failed with HTTP \(code)"
                        ])
                        return
                    }
                    guard let spzData = data, !spzData.isEmpty, spzData.count <= 64 * 1024 * 1024 else {
                        call.resolve([
                            "ok": false,
                            "active": false,
                            "metalReady": metalView.isMetalReady,
                            "error": "SPZ payload empty or exceeds 64 MB limit"
                        ])
                        return
                    }

                    metalView.configure3dgs(
                        urlString: urlStr,
                        data: spzData,
                        placementMode: placementMode,
                        envId: envId
                    ) { [weak self, weak vc, weak metalView] result in
                        guard let self = self, let vc = vc, let metalView = metalView else {
                            call.resolve([
                                "ok": false,
                                "active": false,
                                "metalReady": false,
                                "error": "SpatialDisplayPlugin deallocated"
                            ])
                            return
                        }
                        guard self.splatLoadGeneration == myGen else {
                            call.resolve([
                                "ok": false,
                                "active": false,
                                "metalReady": metalView.isMetalReady,
                                "cancelled": true,
                                "error": "3DGS load superseded"
                            ])
                            return
                        }
                        switch result {
                        case .success(let summary):
                            vc.setWebViewTransparentForNativeHdr(true)
                            let totalLoadMs = (CACurrentMediaTime() - tStart) * 1000.0
                            call.resolve([
                                "ok": true,
                                "active": true,
                                "metalReady": true,
                                "numGaussians": summary.numGaussians,
                                "loadMs": totalLoadMs,
                                "sceneHi": Double(summary.sceneHi),
                                "sceneMid": Double(summary.sceneMid),
                                "currentTimeSec": metalView.currentPlaybackTimeSec()
                            ])
                        case .failure(let err):
                            call.resolve([
                                "ok": false,
                                "active": false,
                                "metalReady": metalView.isMetalReady,
                                "error": err.localizedDescription
                            ])
                        }
                    }
                }
            }
            self.activeSplatDownloadTask = task
            task.resume()
        }
    }

    @objc func updateNativeHdrFrame(_ call: CAPPluginCall) {
        let stateObj = call.getObject("state")
        let playing = call.getBool("playing")
        let seekSec = call.getDouble("seekSec")
        let muted = call.getBool("muted")
        let volume = call.getFloat("volume")
        let playbackRate = call.getFloat("playbackRate")

        DispatchQueue.main.async { [weak self] in
            guard let vc = self?.bridge?.viewController as? SpatialBridgeViewController,
                  let metalView = vc.hdrMetalView else {
                call.resolve(["ok": false])
                return
            }
            if let st = stateObj {
                metalView.updateFrameState(st)
            }
            if playing != nil || seekSec != nil || muted != nil || volume != nil || playbackRate != nil {
                metalView.updatePlayback(playing: playing, seekSec: seekSec, muted: muted, volume: volume, playbackRate: playbackRate)
            }
            call.resolve(["ok": true])
        }
    }

    @objc func getNativeHdrTime(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let vc = self.bridge?.viewController as? SpatialBridgeViewController,
                  let metalView = vc.hdrMetalView else {
                call.resolve(["ok": false, "currentTimeSec": 0.0])
                return
            }
            let screen = self.activeScreenOnMain()
            var curHeadroom = 1.0
            if #available(iOS 16.0, *) {
                curHeadroom = Double(screen.currentEDRHeadroom)
            }
            call.resolve([
                "ok": true,
                "currentTimeSec": metalView.currentPlaybackTimeSec(),
                "currentEdrHeadroom": curHeadroom,
                "screenBrightness": Double(screen.brightness),
                "effectiveEdrCap": Double(metalView.currentEffectiveEdrCap()),
                "playerFailed": metalView.isPlayerFailed(),
                "hasFrame": metalView.hasActiveFrame(),
                "renderMode": metalView.currentRenderModeName(),
                "splatCount": metalView.currentSplatCount(),
                "videoDiag": metalView.videoPlaybackDiag()
            ])
        }
    }

    // MARK: - Bridge v2 Unified Native Kernel APIs

    @objc func getCapabilities(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["kernelApiVersion": 2, "minWebBridgeVersion": 1, "platform": "ios", "rendererBackend": "webgl_fallback"])
                return
            }
            let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: nil)
            let vc = self.bridge?.viewController as? SpatialBridgeViewController
            let metalView = vc?.hdrMetalView ?? self.boundMetalView
            let metalReady = metalView?.isMetalReady ?? false
            let supportsEdr = (metrics["hdrSupported"] as? Bool) ?? false
            let dev = MTLCreateSystemDefaultDevice()
            let maxTexSize = (dev != nil) ? 16384 : 4096
            let osMajor = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
            call.resolve([
                "kernelApiVersion": 2,
                "minWebBridgeVersion": 1,
                "platform": "ios",
                "osApi": osMajor,
                "osVersion": UIDevice.current.systemVersion,
                "deviceTier": SpatialHdrMetalView.detectDeviceTier(),
                "rendererBackend": metalReady ? "metal" : "webgl_fallback",
                "maxTextureSize": maxTexSize,
                "supportsHdr10Bit": supportsEdr,
                "supportsEdr": supportsEdr,
                "supportsNative3dgs": metalReady,
                "supportsNativeSbs": metalReady,
                "supportsNative6dof": ARWorldTrackingConfiguration.isSupported,
                "supportsFrameCapture": metalReady,
                "supportsNativeVrOverlay": metalReady
            ])
        }
    }

    @objc func configureNativePlayer(_ call: CAPPluginCall) {
        if SpatialGameLoopRunner.shared.isEvalActive {
            NSLog("[SpatialEval] configureNativePlayer enter mode=%@", call.getString("mode") ?? "?")
        }
        let enabled = call.getBool("enabled", true)
        if !enabled {
            DispatchQueue.main.async { [weak self] in
                guard let self = self else {
                    call.resolve([
                        "ok": true,
                        "active": false,
                        "activeBackend": "webgl_fallback",
                        "usingNativeRenderer": false,
                        "playing": false,
                        "currentTimeSec": 0.0
                    ])
                    return
                }
                self.splatLoadGeneration &+= 1
                self.activeSplatDownloadTask?.cancel()
                self.activeSplatDownloadTask = nil
                let vc = self.bridge?.viewController as? SpatialBridgeViewController
                let metalView = vc?.hdrMetalView ?? self.boundMetalView
                let lastTime = metalView?.currentPlaybackTimeSec() ?? 0.0
                metalView?.cancelPending3dgsLoad()
                metalView?.stop()
                vc?.setWebViewTransparentForNativeHdr(false)
                call.resolve([
                    "ok": true,
                    "active": false,
                    "activeBackend": "webgl_fallback",
                    "usingNativeRenderer": false,
                    "playing": false,
                    "currentTimeSec": lastTime
                ])
            }
            return
        }

        let clipId = (call.getString("clipId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let mode = (call.getString("mode") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clipId.isEmpty else {
            call.reject("clipId is required")
            return
        }
        guard mode == "ldi3" || mode == "splat3dgs" else {
            call.reject("Unsupported native mode: \(mode)")
            return
        }

        let videoUrl = call.getString("videoUrl")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hdrVideoUrl = call.getString("hdrVideoUrl")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let spzUrl = call.getString("spzUrl")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // Mobile rendition of the same clip for a slow-link first play (front end sends it only with an SDR HD stream).
        let mobileVideoUrl = call.getString("mobileVideoUrl")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawClipDurationSec = call.getDouble("clipDurationSec", 0.0)
        let clipDurationSec = (rawClipDurationSec.isFinite && rawClipDurationSec > 0.0) ? rawClipDurationSec : 0.0
        let isHlgStream = call.getBool("isHlgStream", true)
        let viewMode = (call.getString("viewMode") ?? "mono").lowercased() == "sbs" ? "sbs" : "mono"
        let bulletMode = (call.getString("bulletMode") ?? "full").lowercased() == "scene" ? "scene" : "full"
        let momentId = call.getString("momentId")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let environmentId = call.getString("environmentId") ?? "alpine_terrace"
        let spatialMeta = call.getObject("spatialMeta") ?? [:]
        let tierPolicy = call.getString("hardwareTierPolicy")
            ?? (call.getObject("hardwareTierPolicy")?["id"] as? String)
            ?? call.getString("tierPolicy")
            ?? "auto"
        let playing = call.getBool("playing", true)
        let rawStartSec = call.getDouble("currentTimeSec", 0.0)
        let startSec = (rawStartSec.isFinite && rawStartSec >= 0.0) ? rawStartSec : 0.0
        let muted = call.getBool("muted", false)
        let rawVolume = call.getFloat("volume", 1.0)
        let volume = rawVolume.isFinite ? min(max(rawVolume, 0.0), 1.0) : 1.0
        let playbackRate = call.getFloat("playbackRate")
        let videoBgRemoved = call.getBool("videoBgRemoved")
        let trackingEnabled = call.getBool("trackingEnabled", true)

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let vc = self.bridge?.viewController as? SpatialBridgeViewController,
                  let metalView = vc.ensureHdrMetalViewMounted() else {
                call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                return
            }

            if self.boundMetalView !== metalView {
                if let pose = vc.posePlugin ?? self.boundPosePlugin {
                    self.attachNativeDependencies(metalView: metalView, posePlugin: pose)
                } else {
                    self.boundMetalView = metalView
                }
            }
            self.syncRemoteAssetBaseUrlsOnMain(metalView: metalView, extraMediaUrls: [videoUrl, hdrVideoUrl, spzUrl, mobileVideoUrl])

            self.splatLoadGeneration &+= 1
            let myGen = self.splatLoadGeneration
            self.activeSplatDownloadTask?.cancel()
            self.activeSplatDownloadTask = nil

            guard metalView.isMetalReady else {
                vc.setWebViewTransparentForNativeHdr(false)
                call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                return
            }

            let isEvalRun = SpatialGameLoopRunner.shared.isEvalActive
            let clipChanged = (clipId != metalView.currentActiveClipId()) || !metalView.isActiveNow()
            if isEvalRun {
                if clipChanged {
                    self.boundPosePlugin?.resetNativeTracking(reason: "loadClip", mode: "replay")
                    metalView.resetNativeTrackingState(reason: "loadClip", mode: "replay")
                }
            } else if trackingEnabled {
                self.boundPosePlugin?.ensureNativeTracking(mode: "world")
                if clipChanged {
                    metalView.resetNativeTrackingState(reason: "loadClip", mode: "world")
                }
            } else if clipChanged {
                metalView.resetNativeTrackingState(reason: "loadClip", mode: "manual")
            }

            if mode == "ldi3" {
                let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: nil)
                let supportsEdr = (metrics["hdrSupported"] as? Bool) ?? false
                let chosenUrl: String
                let effectiveHlg: Bool
                if isHlgStream && supportsEdr && !hdrVideoUrl.isEmpty {
                    chosenUrl = hdrVideoUrl
                    effectiveHlg = true
                } else if !videoUrl.isEmpty {
                    chosenUrl = videoUrl
                    effectiveHlg = isHlgStream && hdrVideoUrl.isEmpty
                } else {
                    chosenUrl = hdrVideoUrl
                    effectiveHlg = isHlgStream
                }
                guard !chosenUrl.isEmpty else {
                    call.reject("videoUrl or hdrVideoUrl is required for ldi3 mode")
                    return
                }
                metalView.slowLinkMobileUrl = (!effectiveHlg && chosenUrl == videoUrl) ? mobileVideoUrl : ""
                metalView.slowLinkClipDurationSec = clipDurationSec
                vc.setWebViewTransparentForNativeHdr(true)
                let cachedLocalMp4 = ProxyMediaRamCache.lookupCachedLocalMp4Url(forUrlString: chosenUrl)
                if isEvalRun {
                    NSLog("[SpatialEval] configureNativePlayer ldi3 portal begin clip=%@ local=%@", clipId, cachedLocalMp4 == nil ? "no" : "yes")
                }
                let effectiveTime = metalView.configureNativeVideoPortal(
                    clipId: clipId,
                    videoUrl: chosenUrl,
                    isHlg: effectiveHlg,
                    viewMode: viewMode,
                    environmentId: environmentId,
                    spatialMeta: spatialMeta,
                    hardwareTierPolicy: tierPolicy,
                    playing: playing,
                    currentTimeSec: startSec,
                    muted: muted,
                    volume: volume,
                    playbackRate: playbackRate,
                    videoBgRemoved: videoBgRemoved,
                    localFileUrl: cachedLocalMp4
                )
                if isEvalRun {
                    NSLog("[SpatialEval] configureNativePlayer ldi3 portal end active=%@ backend=%@", metalView.isActiveNow() ? "1" : "0", metalView.activeBackendName())
                }
                call.resolve([
                    "ok": true,
                    "active": metalView.isActiveNow(),
                    "activeBackend": metalView.activeBackendName(),
                    "usingNativeRenderer": metalView.isActiveNow(),
                    "playing": playing,
                    "playbackRate": Double(metalView.currentPlaybackRate()),
                    "currentTimeSec": effectiveTime,
                    "duration": metalView.currentDurationSec()
                ])
                return
            }

            guard !spzUrl.isEmpty, let targetUrl = URL(string: spzUrl) else {
                call.reject("spzUrl is required for splat3dgs mode")
                return
            }

            if let hit = metalView.activateLoaded3dgsIfSameUrl(spzUrl, placementMode: bulletMode, envId: environmentId) {
                metalView.applyV2SplatMetadata(
                    clipId: clipId,
                    viewMode: viewMode,
                    bulletMode: bulletMode,
                    environmentId: environmentId,
                    spatialMeta: spatialMeta,
                    hardwareTierPolicy: tierPolicy,
                    momentId: momentId
                )
                metalView.updateViewConfig(viewMode: viewMode, bulletMode: bulletMode, hdrEnabled: nil, ipdMm: nil, lensShift: nil, k1: nil, k2: nil, reliefScale: nil, frameLock: nil)
                vc.setWebViewTransparentForNativeHdr(true)
                call.resolve([
                    "ok": true,
                    "active": metalView.isActiveNow(),
                    "activeBackend": metalView.activeBackendName(),
                    "usingNativeRenderer": metalView.isActiveNow(),
                    "playing": false,
                    "currentTimeSec": metalView.currentPlaybackTimeSec(),
                    "duration": metalView.currentDurationSec(),
                    "bulletMode": bulletMode,
                    "momentId": momentId,
                    "numGaussians": hit.numGaussians,
                    "loadMs": hit.loadMs
                ])
                return
            }

            metalView.cancelPending3dgsLoad()
            let tStart = CACurrentMediaTime()

            let applySpzDataOnMain: (SpatialHdrMetalView, SpatialBridgeViewController, Data) -> Void = { [weak self] mv, vcRef, spzData in
                mv.configureNative3dgsPlayer(
                    clipId: clipId,
                    urlString: spzUrl,
                    data: spzData,
                    viewMode: viewMode,
                    bulletMode: bulletMode,
                    environmentId: environmentId,
                    spatialMeta: spatialMeta,
                    hardwareTierPolicy: tierPolicy,
                    momentId: momentId
                ) { [weak self, weak vcRef, weak mv] result in
                    guard let self = self, let vcRef = vcRef, let mv = mv else {
                        call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                        return
                    }
                    guard self.splatLoadGeneration == myGen else {
                        call.resolve(["ok": false, "activeBackend": mv.activeBackendName(), "usingNativeRenderer": false, "cancelled": true])
                        return
                    }
                    switch result {
                    case .success(let summary):
                        vcRef.setWebViewTransparentForNativeHdr(true)
                        let totalLoadMs = (CACurrentMediaTime() - tStart) * 1000.0
                        call.resolve([
                            "ok": true,
                            "active": mv.isActiveNow(),
                            "activeBackend": mv.activeBackendName(),
                            "usingNativeRenderer": mv.isActiveNow(),
                            "playing": false,
                            "currentTimeSec": mv.currentPlaybackTimeSec(),
                            "duration": mv.currentDurationSec(),
                            "bulletMode": bulletMode,
                            "momentId": momentId,
                            "numGaussians": summary.numGaussians,
                            "loadMs": totalLoadMs
                        ])
                    case .failure(let err):
                        call.resolve([
                            "ok": false,
                            "activeBackend": mv.activeBackendName(),
                            "usingNativeRenderer": false,
                            "error": err.localizedDescription
                        ])
                    }
                }
            }

            let spzCache = self.spzDiskCache
            DispatchQueue.global(qos: .userInitiated).async { [weak self, weak vc, weak metalView] in
                if let cachedSpz = spzCache.loadCachedData(for: targetUrl) {
                    DispatchQueue.main.async {
                        guard let self = self, let vc = vc, let metalView = metalView else {
                            call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                            return
                        }
                        guard self.splatLoadGeneration == myGen else {
                            call.resolve(["ok": false, "activeBackend": metalView.activeBackendName(), "usingNativeRenderer": false, "cancelled": true])
                            return
                        }
                        applySpzDataOnMain(metalView, vc, cachedSpz)
                    }
                    return
                }

                DispatchQueue.main.async {
                    guard let self = self, let vc = vc, let metalView = metalView else {
                        call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                        return
                    }
                    guard self.splatLoadGeneration == myGen else {
                        call.resolve(["ok": false, "activeBackend": metalView.activeBackendName(), "usingNativeRenderer": false, "cancelled": true])
                        return
                    }

                    var req = URLRequest(url: targetUrl)
                    req.httpMethod = "GET"
                    req.cachePolicy = .reloadIgnoringLocalCacheData
                    req.httpShouldHandleCookies = false
                    req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
                    if let cookies = HTTPCookieStorage.shared.cookies(for: targetUrl), !cookies.isEmpty {
                        for (k, v) in HTTPCookie.requestHeaderFields(with: cookies) {
                            req.setValue(v, forHTTPHeaderField: k)
                        }
                    }

                    let session = self.ensureSplatDownloadSessionOnMain()
                    let task = session.dataTask(with: req) { [weak self, weak vc, weak metalView] data, response, error in
                        DispatchQueue.main.async {
                            guard let self = self, let vc = vc, let metalView = metalView else {
                                call.resolve(["ok": false, "activeBackend": "webgl_fallback", "usingNativeRenderer": false])
                                return
                            }
                            guard self.splatLoadGeneration == myGen else {
                                call.resolve(["ok": false, "activeBackend": metalView.activeBackendName(), "usingNativeRenderer": false, "cancelled": true])
                                return
                            }
                            self.activeSplatDownloadTask = nil

                            guard error == nil,
                                  let http = response as? HTTPURLResponse,
                                  http.statusCode == 200,
                                  let spzData = data,
                                  !spzData.isEmpty,
                                  spzData.count <= PersistentSpzDiskCache.maxEntryBytes else {
                                call.resolve([
                                    "ok": false,
                                    "activeBackend": metalView.activeBackendName(),
                                    "usingNativeRenderer": false,
                                    "error": error?.localizedDescription ?? "Failed to download SPZ"
                                ])
                                return
                            }

                            self.spzDiskCache.store(data: spzData, for: targetUrl)
                            applySpzDataOnMain(metalView, vc, spzData)
                        }
                    }
                    self.activeSplatDownloadTask = task
                    task.resume()
                }
            }
        }
    }

    @objc func setPlaybackState(_ call: CAPPluginCall) {
        let playing = call.getBool("playing")
        let currentTimeSec = call.getDouble("currentTimeSec")
        let seekSec = call.getDouble("seekSec")
        let loop = call.getBool("loop")
        let muted = call.getBool("muted")
        let volume = call.getFloat("volume")
        let playbackRate = call.getFloat("playbackRate")

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false])
                return
            }
            metalView.updatePlaybackV2(
                playing: playing,
                currentTimeSec: currentTimeSec,
                seekSec: seekSec,
                loop: loop,
                muted: muted,
                volume: volume,
                playbackRate: playbackRate
            )
            call.resolve([
                "ok": true,
                "playbackRate": Double(metalView.currentPlaybackRate())
            ])
        }
    }

    @objc func setViewConfig(_ call: CAPPluginCall) {
        let viewMode = call.getString("viewMode")
        let bulletMode = call.getString("bulletMode")
        let hdrEnabled = call.getBool("hdrEnabled")
        let ipdMm = call.getFloat("ipdMm")
        let lensShift = call.getFloat("lensShift")
        let k1 = call.getFloat("k1")
        let k2 = call.getFloat("k2")
        let chroma = call.getFloat("chroma")
        let reliefScale = call.getFloat("reliefScale")
        let frameLock = call.getBool("frameLock")
        let showBoxFrame = call.getBool("showBoxFrame")
        let postureMode = call.getString("postureMode")
        let nativeGazeHud = call.getBool("nativeGazeHud")
        let windowDistM = call.getFloat("windowDistM")
        let windowScale = call.getFloat("windowScale")
        let windowDistExplicit = call.getBool("windowDistExplicit")
        let windowScaleExplicit = call.getBool("windowScaleExplicit")
        var smartSceneMatch = call.getObject("smartSceneMatch")
        if let topSubjGain = call.getFloat("subjectRoomGain"), topSubjGain.isFinite {
            var merged = smartSceneMatch ?? [:]
            if merged["subjectRoomGain"] == nil {
                merged["subjectRoomGain"] = NSNumber(value: topSubjGain)
            }
            smartSceneMatch = merged
        }
        if let topSubjWb = call.getArray("subjectWbRgb") {
            let wbNums = topSubjWb.compactMap { $0 as? NSNumber }
            if wbNums.count >= 3 {
                var merged = smartSceneMatch ?? [:]
                if merged["subjectWbRgb"] == nil {
                    merged["subjectWbRgb"] = Array(wbNums.prefix(3))
                }
                smartSceneMatch = merged
            }
        }
        let fovDeg = call.getFloat("fovDeg")
        let lockHalfScreen = call.getBool("lockHalfScreen")
        let immersiveTheater = call.getBool("immersiveTheater")
        let videoBgRemoved = call.getBool("videoBgRemoved")
        let manualHeadPose = call.getObject("manualHeadPose")
        let manualOffset = call.getObject("manualOffset")
        let replayPoseSample = call.getObject("replayPoseSample")
        let replayImuSample = call.getObject("replayImuSample")
        let placementPose = call.getObject("placementPose")
        let hdrTuning = call.getObject("hdrTuning")
        let environmentId = call.getString("environmentId")
        let bulletTransform = call.getObject("bulletTransform")
        let bulletYawDeg = call.getFloat("bulletYawDeg")
        let bulletScale = call.getFloat("bulletScale")
        let bulletYOffsetM = call.getFloat("bulletYOffsetM")
        let bulletOrbitActive = call.getBool("bulletOrbitActive")
        let rawLeverArm = call.getArray("leverArm")
        let leverArmNums: [NSNumber]? = rawLeverArm?.compactMap { $0 as? NSNumber }
        let roomBoxObj = call.getObject("roomBox")
        let envDim = call.getFloat("envDim")
        let showFrustumWalls = call.getBool("showFrustumWalls")
        let showAvatarsInVr = call.getBool("showAvatarsInVr")

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false])
                return
            }
            metalView.updateViewConfig(
                viewMode: viewMode,
                bulletMode: bulletMode,
                hdrEnabled: hdrEnabled,
                ipdMm: ipdMm,
                lensShift: lensShift,
                k1: k1,
                k2: k2,
                chroma: chroma,
                reliefScale: reliefScale,
                frameLock: frameLock,
                windowDistM: windowDistM,
                windowScale: windowScale,
                windowDistExplicit: windowDistExplicit,
                windowScaleExplicit: windowScaleExplicit,
                smartSceneMatch: smartSceneMatch,
                fovDeg: fovDeg,
                lockHalfScreen: lockHalfScreen,
                immersiveTheater: immersiveTheater,
                manualHeadPose: manualHeadPose,
                replayPoseSample: replayPoseSample,
                replayImuSample: replayImuSample,
                placementPose: placementPose,
                hdrTuning: hdrTuning,
                environmentId: environmentId,
                showBoxFrame: showBoxFrame,
                postureMode: postureMode,
                nativeGazeHud: nativeGazeHud,
                manualOffset: manualOffset,
                bulletTransform: bulletTransform,
                bulletYawDeg: bulletYawDeg,
                bulletScale: bulletScale,
                bulletYOffsetM: bulletYOffsetM,
                bulletOrbitActive: bulletOrbitActive,
                videoBgRemoved: videoBgRemoved,
                leverArm: (leverArmNums != nil && leverArmNums!.count >= 3) ? leverArmNums : nil,
                roomBox: roomBoxObj,
                envDim: envDim,
                showFrustumWalls: showFrustumWalls,
                showAvatarsInVr: showAvatarsInVr
            )
            call.resolve([
                "ok": true,
                "poseState": metalView.currentPoseStateSnapshot()
            ])
        }
    }

    @objc func setVrOverlayQuads(_ call: CAPPluginCall) {
        let enabled: Bool
        if let e = call.getBool("enabled") {
            enabled = e
        } else {
            enabled = call.getBool("active", false)
        }
        let rawSurfaces = call.getArray("surfaces") ?? call.getArray("quads") ?? []
        let surfaces = rawSurfaces.compactMap { $0 as? [String: Any] }
        let reticle = call.getObject("reticle")

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false, "active": false])
                return
            }
            metalView.updateVrOverlayQuads(enabled: enabled, surfaces: surfaces, reticle: reticle)
            call.resolve([
                "ok": true,
                "active": enabled
            ])
        }
    }

    @objc func setSceneAvatars(_ call: CAPPluginCall) {
        let showInVr = call.getBool("showInVr") ?? true
        let manifestRev = call.getString("manifestRev") ?? "20261215-v2354"
        let rawAvatars = call.getArray("avatars") ?? []
        let avatars = rawAvatars.compactMap { $0 as? [String: Any] }

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false, "count": 0])
                return
            }
            metalView.updateSceneAvatars(showInVr: showInVr, manifestRev: manifestRev, avatars: avatars)
            call.resolve([
                "ok": true,
                "count": avatars.count,
                "showInVr": showInVr
            ])
        }
    }

    @objc func updateAvatarSpeech(_ call: CAPPluginCall) {
        let active = call.getBool("active", false)
        let instanceId = call.getString("instanceId") ?? ""
        let rawWeights = call.getObject("weights") ?? [:]
        var weights: [String: Float] = [:]
        for (k, v) in rawWeights {
            if let num = v as? NSNumber {
                weights[k] = num.floatValue
            }
        }
        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false])
                return
            }
            metalView.updateAvatarSpeech(active: active, instanceId: instanceId, weights: weights)
            call.resolve(["ok": true])
        }
    }

    @objc func speakAvatarText(_ call: CAPPluginCall) {
        let rawText = (call.getString("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawText.isEmpty else {
            DispatchQueue.main.async { [weak self] in
                self?.avatarSpeechBridge.stopOnMain()
                call.resolve(["ok": false, "error": "empty_text"])
            }
            return
        }
        let hasCjk = rawText.range(of: "[\\u4e00-\\u9fff]", options: .regularExpression) != nil
        let rawLang = (call.getString("lang") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let lang = rawLang.isEmpty ? (hasCjk ? "zh-CN" : "en-US") : rawLang
        let rawRate = Float(call.getDouble("rate") ?? 1.0)
        let rawPitch = Float(call.getDouble("pitch") ?? 1.04)
        let rate: Float = rawRate.isFinite ? rawRate : 1.0
        let pitch: Float = rawPitch.isFinite ? rawPitch : 1.04
        let instanceId = call.getString("instanceId") ?? ""
        let speechSeq = call.getInt("speechSeq") ?? 0

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false])
                return
            }
            let res = self.avatarSpeechBridge.speakOnMain(
                text: rawText,
                lang: lang,
                rate: rate,
                pitch: pitch,
                instanceId: instanceId,
                speechSeq: speechSeq
            )
            call.resolve(res)
        }
    }

    @objc func stopAvatarSpeech(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.avatarSpeechBridge.stopOnMain()
            call.resolve(["ok": true])
        }
    }

    @objc func resetTracking(_ call: CAPPluginCall) {
        let reason = call.getString("reason") ?? "recenter"
        let mode = call.getString("mode")
        let postureMode = call.getString("postureMode")
        let isolateEval = call.getBool("isolateEval", false)
        let preserveManualOffset = call.getBool("preserveManualOffset")

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            let pose = vc?.posePlugin ?? self?.boundPosePlugin
            let metalView = vc?.hdrMetalView ?? self?.boundMetalView
            let effMode = (mode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
                .flatMap { $0.isEmpty ? nil : $0 } ?? "world"
            if !isolateEval && effMode != "manual" && effMode != "replay" {
                pose?.ensureNativeTracking(mode: effMode)
            }
            metalView?.resetNativeTrackingState(
                reason: reason,
                mode: effMode,
                isolateEval: isolateEval,
                postureMode: postureMode,
                preserveManualOffset: preserveManualOffset
            )
            call.resolve(["ok": true])
        }
    }

    @objc func captureEvalFrame(_ call: CAPPluginCall) {
        let includeOverlay = call.getBool("includeOverlay", false)

        DispatchQueue.main.async { [weak self] in
            let vc = self?.bridge?.viewController as? SpatialBridgeViewController
            guard let metalView = vc?.hdrMetalView ?? self?.boundMetalView else {
                call.resolve(["ok": false, "error": "Native Metal view unavailable"])
                return
            }
            metalView.captureNextFramePng(includeOverlay: includeOverlay) { result in
                switch result {
                case .success(let frame):
                    call.resolve([
                        "ok": true,
                        "pngBase64": frame.pngData.base64EncodedString(),
                        "width": frame.width,
                        "height": frame.height,
                        "metrics": frame.metrics
                    ])
                case .failure(let err):
                    NSLog("[SpatialDisplay] captureEvalFrame failed: \(err.localizedDescription)")
                    call.resolve([
                        "ok": false,
                        "error": err.localizedDescription
                    ])
                }
            }
        }
    }

    @objc func setImmersiveMode(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", true)
        let lockLandscape = call.getBool("lockLandscape", true)
        let keepScreenOn = call.getBool("keepScreenOn", true)

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false, "immersive": false])
                return
            }
            (self.bridge?.viewController as? SpatialBridgeViewController)?.applyImmersiveMode(
                enabled: enabled,
                lockLandscape: lockLandscape,
                keepScreenOn: keepScreenOn
            )
            UIApplication.shared.isIdleTimerDisabled = keepScreenOn || enabled
            let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: enabled)
            call.resolve(metrics)
        }
    }

    public func notifyDisplayOrientationChanged(mode: String, activeOrientation: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners("displayOrientationChanged") else { return }
            self.notifyListeners("displayOrientationChanged", data: [
                "mode": mode,
                "activeOrientation": activeOrientation
            ])
        }
    }

    /// page = "menu": upright, status bar, screen may sleep. page = "watch": the player, landscape as chosen there.
    @objc func setPageMode(_ call: CAPPluginCall) {
        let menu = call.getString("page") == "menu"
        DispatchQueue.main.async { [weak self] in
            (self?.bridge?.viewController as? SpatialBridgeViewController)?.setMenuPage(menu)
            call.resolve(["ok": true, "page": menu ? "menu" : "watch"])
        }
    }

    /// The system's own settings page of this app, where a refused permission can be turned on.
    @objc func openAppSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                call.resolve(["ok": false])
                return
            }
            UIApplication.shared.open(url, options: [:]) { ok in call.resolve(["ok": ok]) }
        }
    }

    @objc func setDisplayOrientation(_ call: CAPPluginCall) {
        let rawMode = call.getString("mode") ?? "landscape_right"
        DispatchQueue.main.async { [weak self] in
            guard let vc = self?.bridge?.viewController as? SpatialBridgeViewController else {
                let norm = SpatialBridgeViewController.normalizeOrientationMode(rawMode)
                SpatialBridgeViewController.lockedOrientationMode = norm
                call.resolve(["ok": true, "mode": norm, "activeOrientation": norm])
                return
            }
            let res = vc.setLandscapeOrientationMode(rawMode)
            call.resolve(res)
        }
    }

    @objc func getDisplayOrientation(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            let mode = SpatialBridgeViewController.lockedOrientationMode
            let activeOri = self?.bridge?.viewController?.view.window?.windowScene?.interfaceOrientation
            let activeStr: String
            switch activeOri {
            case .landscapeLeft: activeStr = "landscape_left"
            case .landscapeRight: activeStr = "landscape_right"
            default: activeStr = mode
            }
            call.resolve([
                "ok": true,
                "mode": mode,
                "activeOrientation": activeStr
            ])
        }
    }

    /// Cumulative CPU counters (process CPU time, 3DGS sort); the eval reports deltas over its bench windows.
    @objc func getPerfCounters(_ call: CAPPluginCall) {
        call.resolve(SpatialPerfCounters.snapshot())
    }

    @objc func getDisplayMetrics(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false])
                return
            }
            let metrics = self.buildDisplayMetricsDictionaryOnMain(immersiveOverride: nil)
            call.resolve(metrics)
        }
    }

    @objc func configureRemoteServer(_ call: CAPPluginCall) {
        let rawUrl = call.getString("url")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let explicitToken = call.getString("token")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        guard !rawUrl.isEmpty,
              let components = URLComponents(string: rawUrl),
              let rawScheme = components.scheme?.lowercased(),
              (rawScheme == "http" || rawScheme == "https"),
              let rawHost = components.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawHost.isEmpty else {
            call.reject("Invalid remote server url: \(rawUrl)")
            return
        }

        let hostPart = (rawHost.contains(":") && !rawHost.hasPrefix("[")) ? "[\(rawHost)]" : rawHost
        let portPart = components.port.map { ":\($0)" } ?? ""
        let remoteOrigin = "\(rawScheme)://\(hostPart)\(portPart)"

        let queryToken = components.queryItems?
            .first(where: { $0.name == "k" })?
            .value?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let token = !explicitToken.isEmpty ? explicitToken : queryToken
        let isRemote = !SpatialPosePlugin.isPrivateLanHost(rawHost)

        let authCookie: HTTPCookie?
        if !token.isEmpty {
            var props: [HTTPCookiePropertyKey: Any] = [
                .domain: rawHost,
                .path: "/",
                .name: "cfk",
                .value: token,
                .maximumAge: String(30 * 24 * 3600),
                .expires: Date(timeIntervalSinceNow: 30 * 24 * 3600)
            ]
            if rawScheme == "https" {
                props[.secure] = "TRUE"
            }
            authCookie = HTTPCookie(properties: props)
            if let cookie = authCookie {
                HTTPCookieStorage.shared.setCookie(cookie)
            }
        } else {
            authCookie = nil
        }

        proxyControlQueue.async { [weak self] in
            guard let self = self else {
                call.reject("SpatialDisplayPlugin deallocated")
                return
            }

            let port: UInt16
            do {
                port = try self.remoteProxy.configure(
                    remoteOrigin: remoteOrigin,
                    token: token,
                    isRemote: isRemote
                )
            } catch {
                call.reject("Failed to start local loopback proxy: \(error.localizedDescription)")
                return
            }

            let proxyBaseUrl = "http://127.0.0.1:\(port)"
            let payload: [String: Any] = [
                "ok": true,
                "proxyBaseUrl": proxyBaseUrl,
                "proxyPort": Int(port),
                "remoteOrigin": remoteOrigin,
                "hasToken": !token.isEmpty,
                "isRemote": isRemote
            ]

            DispatchQueue.main.async { [weak self] in
                if let self = self {
                    let vc = self.bridge?.viewController as? SpatialBridgeViewController
                    if let metalView = vc?.hdrMetalView ?? self.boundMetalView {
                        metalView.setRemoteAssetBaseUrls([proxyBaseUrl, remoteOrigin])
                    }
                }
                if let cookie = authCookie {
                    WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie) {
                        call.resolve(payload)
                    }
                } else {
                    call.resolve(payload)
                }
            }
        }
    }

    @objc func getRemoteServerStatus(_ call: CAPPluginCall) {
        let status = remoteProxy.currentStatus()
        call.resolve([
            "ok": true,
            "configured": status.configured,
            "proxyBaseUrl": status.proxyBaseUrl,
            "proxyPort": Int(status.proxyPort),
            "remoteOrigin": status.remoteOrigin,
            "hasToken": status.hasToken,
            "isRemote": status.isRemote
        ])
    }

    // MARK: - Persistent Disk Cache Stats & Manual Clear API

    private static func scanCacheDirectory(_ dir: URL?) -> (bytes: Int64, fileCount: Int) {
        guard let dir = dir else { return (0, 0) }
        let fm = FileManager.default
        guard fm.fileExists(atPath: dir.path) else { return (0, 0) }
        guard let enumerator = fm.enumerator(
            at: dir,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return (0, 0)
        }
        var totalBytes: Int64 = 0
        var count: Int = 0
        for case let fileUrl as URL in enumerator {
            guard let vals = try? fileUrl.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  vals.isRegularFile == true else { continue }
            let name = fileUrl.lastPathComponent
            if name.hasSuffix(".tmp") { continue }
            totalBytes += Int64(vals.fileSize ?? 0)
            if !name.hasSuffix(".meta") && !name.hasSuffix(".rev") {
                count += 1
            }
        }
        return (totalBytes, count)
    }

    private static func buildCacheStatsPayload() -> [String: Any] {
        let media = scanCacheDirectory(ProxyMediaRamCache.diskCacheDir())
        let spz = scanCacheDirectory(ProxyMediaRamCache.spzCacheDir())
        let rooms = scanCacheDirectory(ProxyMediaRamCache.roomsCacheDir())
        let totalBytes = media.bytes + spz.bytes + rooms.bytes
        let fileCount = media.fileCount + spz.fileCount + rooms.fileCount
        return [
            "ok": true,
            "totalBytes": totalBytes,
            "mediaBytes": media.bytes,
            "spzBytes": spz.bytes,
            "roomsBytes": rooms.bytes,
            "fileCount": fileCount,
            "maxMediaBytes": ProxyMediaRamCache.maxDiskTotalBytes,
            "maxSpzBytes": ProxyMediaRamCache.maxSpzTotalBytes
        ]
    }

    @objc func getCacheStats(_ call: CAPPluginCall) {
        cacheControlQueue.async {
            let stats = SpatialDisplayPlugin.buildCacheStatsPayload()
            call.resolve(stats)
        }
    }

    @objc func clearCache(_ call: CAPPluginCall) {
        let rawScope = (call.getString("scope") ?? "all").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let scope: String
        switch rawScope {
        case "media", "spz", "rooms", "all":
            scope = rawScope
        default:
            scope = "all"
        }

        cacheControlQueue.async { [weak self] in
            guard let self = self else {
                call.resolve(["ok": false, "clearedScope": scope])
                return
            }
            let beforeStats = SpatialDisplayPlugin.buildCacheStatsPayload()
            let beforeTotal = (beforeStats["totalBytes"] as? Int64) ?? 0

            let performDiskClear = { [weak self] in
                guard let self = self else {
                    call.resolve(["ok": false, "clearedScope": scope])
                    return
                }
                self.cacheControlQueue.async { [weak self] in
                    guard let self = self else {
                        call.resolve(["ok": false, "clearedScope": scope])
                        return
                    }
                    if scope == "all" || scope == "media" {
                        self.remoteProxy.clearMediaCache(includeDisk: true)
                    }
                    if scope == "all" || scope == "spz" {
                        self.spzDiskCache.clearSync()
                    }
                    if scope == "all" || scope == "rooms" {
                        if let roomsDir = ProxyMediaRamCache.roomsCacheDir() {
                            try? FileManager.default.removeItem(at: roomsDir)
                        }
                    }
                    var stats = SpatialDisplayPlugin.buildCacheStatsPayload()
                    let afterTotal = (stats["totalBytes"] as? Int64) ?? 0
                    stats["clearedScope"] = scope
                    stats["clearedBytes"] = max(Int64(0), beforeTotal - afterTotal)
                    call.resolve(stats)
                }
            }

            if scope == "all" || scope == "rooms" {
                DispatchQueue.main.async { [weak self] in
                    if let self = self {
                        let vc = self.bridge?.viewController as? SpatialBridgeViewController
                        let metalView = vc?.hdrMetalView ?? self.boundMetalView
                        metalView?.clearRoomCaches()
                    }
                    performDiskClear()
                }
            } else {
                performDiskClear()
            }
        }
    }

    // MARK: - Local Device Sandbox Real-Room Scan (P1: Zero Cloud Upload)

    private static func isValidLocalScanId(_ rawId: String) -> Bool {
        return rawId.range(of: "^local_scan_[a-z0-9_]{3,48}$", options: .regularExpression) != nil
    }

    private static func decodeDataUrlPayload(_ raw: String) -> Data? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let commaIdx = trimmed.firstIndex(of: ",") {
            let b64 = String(trimmed[trimmed.index(after: commaIdx)...])
            return Data(base64Encoded: b64, options: .ignoreUnknownCharacters)
        }
        return Data(base64Encoded: trimmed, options: .ignoreUnknownCharacters)
    }

    private static func readLocalUserScansManifestDict() -> [String: Any] {
        guard let dir = SpatialHdrMetalView.spatialUserScansDir() else {
            return ["schema": "spatial_rooms_manifest/2", "rev": "local_scans", "rooms": [:]]
        }
        let url = dir.appendingPathComponent("user_scans_manifest.json", isDirectory: false)
        if let data = try? Data(contentsOf: url),
           let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] {
            return obj
        }
        return ["schema": "spatial_rooms_manifest/2", "rev": "local_scans", "rooms": [:]]
    }

    private static func writeLocalUserScansManifestDict(_ dict: [String: Any]) {
        guard let dir = SpatialHdrMetalView.spatialUserScansDir() else { return }
        let url = dir.appendingPathComponent("user_scans_manifest.json", isDirectory: false)
        if let bytes = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted]) {
            try? bytes.write(to: url, options: .atomic)
        }
    }

    private func notifyMetalViewLocalScansChanged(completion: (() -> Void)? = nil) {
        DispatchQueue.main.async { [weak self] in
            if let self = self {
                let vc = self.bridge?.viewController as? SpatialBridgeViewController
                let metalView = vc?.hdrMetalView ?? self.boundMetalView
                metalView?.invalidateLocalUserScansManifest()
            }
            completion?()
        }
    }

    private func resolvePosePluginSync() -> SpatialPosePlugin? {
        if let existing = self.boundPosePlugin {
            return existing
        }
        let lookup = { [weak self] () -> SpatialPosePlugin? in
            guard let self = self else { return nil }
            let vc = self.bridge?.viewController as? SpatialBridgeViewController
            let resolved = vc?.posePlugin ?? (self.bridge?.plugin(withName: "SpatialPose") as? SpatialPosePlugin)
            if let r = resolved {
                self.boundPosePlugin = r
            }
            return resolved
        }
        if Thread.isMainThread {
            return lookup()
        }
        var out: SpatialPosePlugin? = nil
        DispatchQueue.main.sync {
            out = lookup()
        }
        return out
    }

    private static func lockRearCameraAeAwb(_ lock: Bool) -> Bool {
        guard let dev = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
            return false
        }
        do {
            try dev.lockForConfiguration()
            if lock {
                if dev.isExposureModeSupported(.locked) { dev.exposureMode = .locked }
                if dev.isWhiteBalanceModeSupported(.locked) { dev.whiteBalanceMode = .locked }
            } else {
                if dev.isExposureModeSupported(.continuousAutoExposure) { dev.exposureMode = .continuousAutoExposure }
                if dev.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
            }
            dev.unlockForConfiguration()
            return true
        } catch {
            return false
        }
    }

    @objc func roomScanControl(_ call: CAPPluginCall) {
        let action = (call.getString("action") ?? "status").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let lockAeAwb = call.getBool("lockAeAwb") ?? true
        let posePlugin = self.resolvePosePluginSync()

        if action == "start" {
            guard let pose = posePlugin else {
                call.resolve(["ok": false, "reason": "pose_plugin_unavailable", "aeAwbLocked": false])
                return
            }
            pose.beginArRoomScanSession { started, reason in
                if !started {
                    call.resolve(["ok": false, "reason": reason, "aeAwbLocked": false])
                    return
                }
                var locked = false
                if lockAeAwb {
                    locked = SpatialDisplayPlugin.lockRearCameraAeAwb(true)
                    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) {
                        _ = SpatialDisplayPlugin.lockRearCameraAeAwb(true)
                    }
                }
                var res: [String: Any] = ["ok": true, "aeAwbLocked": locked, "source": "arkit"]
                if let snap = pose.captureCurrentArScanFrame(), let fy = snap["floorY"] as? Double {
                    res["floorY"] = fy
                }
                call.resolve(res)
            }
            return
        }

        if action == "captureframe" {
            if let snap = posePlugin?.captureCurrentArScanFrame() {
                call.resolve(snap)
            } else {
                call.resolve(["ok": false, "reason": "no_ar_frame"])
            }
            return
        }

        if action == "stop" {
            _ = SpatialDisplayPlugin.lockRearCameraAeAwb(false)
            posePlugin?.endArRoomScanSession()
            call.resolve(["ok": true])
            return
        }

        call.resolve(["ok": true, "action": action])
    }

    @objc func roomScanSaveLocal(_ call: CAPPluginCall) {
        let rawId = (call.getString("id") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpatialDisplayPlugin.isValidLocalScanId(rawId),
              let erpStr = call.getString("erpDataUrl"),
              let depthStr = call.getString("depthDataUrl") else {
            call.reject("Invalid local room scan payload")
            return
        }
        let label = (call.getString("label") ?? "我的真实房间").trimmingCharacters(in: .whitespacesAndNewlines)
        let floorY = call.getDouble("floorY") ?? -1.80
        let ceilY = call.getDouble("ceilY") ?? 1.15
        let dMinM = call.getDouble("dMinM") ?? 0.95
        let dMaxM = call.getDouble("dMaxM") ?? 8.50
        let rx = call.getDouble("rx") ?? 2.35
        let rz = call.getDouble("rz") ?? 2.55
        let thumbStr = call.getString("thumbDataUrl") ?? ""
        let swatches = (call.getArray("swatches") as? [String]) ?? ["#64748b", "#cbd5e1", "#1e293b"]
        let lighting = call.getObject("lighting") ?? [:]
        let sh9 = call.getArray("sh9") ?? []

        cacheControlQueue.async { [weak self] in
            guard let dir = SpatialHdrMetalView.spatialUserScansDir(),
                  let erpBytes = SpatialDisplayPlugin.decodeDataUrlPayload(erpStr),
                  let depthBytes = SpatialDisplayPlugin.decodeDataUrlPayload(depthStr) else {
                call.reject("Failed to decode or access local user_scans sandbox")
                return
            }
            let erpFile = "\(rawId)_erp.jpg"
            let depthFile = "\(rawId)_depth.png"
            let thumbFile = "\(rawId)_thumb.jpg"
            try? erpBytes.write(to: dir.appendingPathComponent(erpFile), options: .atomic)
            try? depthBytes.write(to: dir.appendingPathComponent(depthFile), options: .atomic)
            if !thumbStr.isEmpty, let thumbBytes = SpatialDisplayPlugin.decodeDataUrlPayload(thumbStr) {
                try? thumbBytes.write(to: dir.appendingPathComponent(thumbFile), options: .atomic)
            }

            var root = SpatialDisplayPlugin.readLocalUserScansManifestDict()
            var rooms = (root["rooms"] as? [String: Any]) ?? [:]
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
            var lightingWithSh = lighting
            if !sh9.isEmpty {
                lightingWithSh["sh9"] = sh9
            }
            let clampedRx = min(max(rx.isFinite && rx > 0 ? rx : 2.35, 1.20), 6.00)
            let clampedRz = min(max(rz.isFinite && rz > 0 ? rz : 2.55, 1.20), 6.00)
            let clampedFloorY = min(max(floorY.isFinite ? floorY : -1.80, -2.20), -0.65)
            let clampedCeilY = min(max(ceilY.isFinite ? ceilY : 1.15, 0.90), 2.60)
            let roomMetricsDict: [String: Any] = [
                "floorY": clampedFloorY,
                "ceilY": clampedCeilY,
                "roomHeightM": ((clampedCeilY - clampedFloorY) * 1000.0).rounded() / 1000.0,
                "frontWallDistM": clampedRz,
                "leftWallDistM": clampedRx,
                "rightWallDistM": clampedRx,
                "backWallDistM": clampedRz,
                "minWallDistM": min(clampedRx, clampedRz),
                "safeStageDistM": (min(1.65, clampedRz * 0.72) * 1000.0).rounded() / 1000.0,
                "safeWalkRadiusM": (min(0.85, min(clampedRx, clampedRz) * 0.36) * 1000.0).rounded() / 1000.0,
                "isOutdoor": false
            ]
            var entry: [String: Any] = [
                "id": rawId,
                "version": "\(nowMs)",
                "label": label.isEmpty ? "我的真实房间" : label,
                "erp": erpFile,
                "depth": depthFile,
                "thumb": thumbFile,
                "dMinM": dMinM,
                "dMaxM": dMaxM,
                "floorY": clampedFloorY,
                "ceilY": clampedCeilY,
                "rx": clampedRx,
                "rz": clampedRz,
                "roomMetrics": roomMetricsDict,
                "swatches": swatches,
                "lighting": lightingWithSh,
                "createdAtMs": nowMs,
                "updatedAtMs": nowMs,
                "localSandboxOnly": true
            ]
            if !sh9.isEmpty {
                entry["sh9"] = sh9
            }
            rooms[rawId] = entry
            root["rooms"] = rooms
            root["rev"] = "local_\(nowMs)"
            SpatialDisplayPlugin.writeLocalUserScansManifestDict(root)
            if let self = self {
                self.notifyMetalViewLocalScansChanged {
                    call.resolve(["ok": true, "id": rawId, "localSandboxOnly": true])
                }
            } else {
                call.resolve(["ok": true, "id": rawId, "localSandboxOnly": true])
            }
        }
    }

    @objc func roomScanListLocal(_ call: CAPPluginCall) {
        cacheControlQueue.async {
            guard let dir = SpatialHdrMetalView.spatialUserScansDir() else {
                call.resolve(["ok": true, "rooms": []])
                return
            }
            let root = SpatialDisplayPlugin.readLocalUserScansManifestDict()
            let rooms = (root["rooms"] as? [String: Any]) ?? [:]
            var outList: [[String: Any]] = []
            for (rid, rawVal) in rooms {
                guard SpatialDisplayPlugin.isValidLocalScanId(rid), let rd = rawVal as? [String: Any] else { continue }
                let erpFile = "\(rid)_erp.jpg"
                let depthFile = "\(rid)_depth.png"
                let thumbFile = "\(rid)_thumb.jpg"
                guard let erpData = try? Data(contentsOf: dir.appendingPathComponent(erpFile)),
                      let depthData = try? Data(contentsOf: dir.appendingPathComponent(depthFile)) else {
                    continue
                }
                let thumbData = try? Data(contentsOf: dir.appendingPathComponent(thumbFile))
                var item = rd
                item["id"] = rid
                item["erpDataUrl"] = "data:image/jpeg;base64,\(erpData.base64EncodedString())"
                item["depthDataUrl"] = "data:image/png;base64,\(depthData.base64EncodedString())"
                if let td = thumbData {
                    item["thumbDataUrl"] = "data:image/jpeg;base64,\(td.base64EncodedString())"
                }
                outList.append(item)
            }
            call.resolve(["ok": true, "rooms": outList])
        }
    }

    @objc func roomScanRenameLocal(_ call: CAPPluginCall) {
        let rawId = (call.getString("id") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let label = (call.getString("label") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard SpatialDisplayPlugin.isValidLocalScanId(rawId), !label.isEmpty else {
            call.resolve(["ok": false])
            return
        }
        cacheControlQueue.async { [weak self] in
            var root = SpatialDisplayPlugin.readLocalUserScansManifestDict()
            var rooms = (root["rooms"] as? [String: Any]) ?? [:]
            guard var entry = rooms[rawId] as? [String: Any] else {
                call.resolve(["ok": false, "reason": "not_found"])
                return
            }
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
            entry["label"] = label
            entry["updatedAtMs"] = nowMs
            entry["version"] = "\(nowMs)"
            rooms[rawId] = entry
            root["rooms"] = rooms
            root["rev"] = "local_\(nowMs)"
            SpatialDisplayPlugin.writeLocalUserScansManifestDict(root)
            if let self = self {
                self.notifyMetalViewLocalScansChanged {
                    call.resolve(["ok": true, "id": rawId, "label": label])
                }
            } else {
                call.resolve(["ok": true, "id": rawId, "label": label])
            }
        }
    }

    @objc func roomScanDeleteLocal(_ call: CAPPluginCall) {
        let rawId = (call.getString("id") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpatialDisplayPlugin.isValidLocalScanId(rawId) else {
            call.resolve(["ok": false])
            return
        }
        cacheControlQueue.async { [weak self] in
            if let dir = SpatialHdrMetalView.spatialUserScansDir() {
                for suffix in ["_erp.jpg", "_depth.png", "_thumb.jpg"] {
                    try? FileManager.default.removeItem(at: dir.appendingPathComponent("\(rawId)\(suffix)"))
                }
            }
            var root = SpatialDisplayPlugin.readLocalUserScansManifestDict()
            var rooms = (root["rooms"] as? [String: Any]) ?? [:]
            rooms.removeValue(forKey: rawId)
            root["rooms"] = rooms
            root["rev"] = "local_\(Int64(Date().timeIntervalSince1970 * 1000.0))"
            SpatialDisplayPlugin.writeLocalUserScansManifestDict(root)
            if let self = self {
                self.notifyMetalViewLocalScansChanged {
                    call.resolve(["ok": true, "id": rawId])
                }
            } else {
                call.resolve(["ok": true, "id": rawId])
            }
        }
    }
}

private final class PersistentSpzDiskCache: @unchecked Sendable {
    static let maxEntryBytes: Int = 64 * 1024 * 1024
    static let maxTotalBytes: Int64 = 512 * 1024 * 1024

    private let lock = NSLock()
    private var generation: UInt64 = 0
    private let ioQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.spz.diskcache",
        qos: .utility
    )

    private func currentGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    func loadCachedData(for url: URL) -> Data? {
        let key = ProxyMediaRamCache.canonicalSpzDiskKey(for: url)
        let hex = ProxyMediaRamCache.sha256Hex(key)
        let fm = FileManager.default

        // 1. Primary check: Library/Caches/SpatialSpz/<hex>.spz
        if let spzDir = ProxyMediaRamCache.spzCacheDir() {
            let spzUrl = spzDir.appendingPathComponent("\(hex).spz", isDirectory: false)
            if let attrs = try? fm.attributesOfItem(atPath: spzUrl.path),
               let sizeNum = attrs[.size] as? NSNumber {
                let sz = sizeNum.intValue
                if sz >= 1 && sz <= PersistentSpzDiskCache.maxEntryBytes,
                   let mapped = try? Data(contentsOf: spzUrl, options: .mappedIfSafe),
                   mapped.count == sz {
                    if let mtime = attrs[.modificationDate] as? Date, Date().timeIntervalSince(mtime) > 5.0 {
                        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: spzUrl.path)
                    }
                    return mapped
                }
            }
        }

        // 2. Fallback check: Library/Caches/SpatialMedia/<hex>.bin (in case proxy already cached the SPZ)
        if let mediaDir = ProxyMediaRamCache.diskCacheDir() {
            let binUrl = mediaDir.appendingPathComponent("\(hex).bin", isDirectory: false)
            if let attrs = try? fm.attributesOfItem(atPath: binUrl.path),
               let sizeNum = attrs[.size] as? NSNumber {
                let sz = sizeNum.intValue
                if sz >= 1 && sz <= PersistentSpzDiskCache.maxEntryBytes,
                   let mapped = try? Data(contentsOf: binUrl, options: .mappedIfSafe),
                   mapped.count == sz {
                    if let mtime = attrs[.modificationDate] as? Date, Date().timeIntervalSince(mtime) > 5.0 {
                        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: binUrl.path)
                    }
                    return mapped
                }
            }
        }

        return nil
    }

    func store(data: Data, for url: URL) {
        guard !data.isEmpty, data.count <= PersistentSpzDiskCache.maxEntryBytes else { return }
        let key = ProxyMediaRamCache.canonicalSpzDiskKey(for: url)
        let hex = ProxyMediaRamCache.sha256Hex(key)
        let gen = currentGeneration()

        ioQueue.async { [weak self] in
            guard let self = self, self.currentGeneration() == gen else { return }
            guard let dir = ProxyMediaRamCache.spzCacheDir() else { return }
            let fm = FileManager.default
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
                let destUrl = dir.appendingPathComponent("\(hex).spz", isDirectory: false)
                let tmpUrl = dir.appendingPathComponent("\(hex).spz.\(UUID().uuidString).tmp", isDirectory: false)
                do {
                    try data.write(to: tmpUrl, options: [])
                    if fm.fileExists(atPath: destUrl.path) {
                        _ = try fm.replaceItemAt(destUrl, withItemAt: tmpUrl)
                    } else {
                        try fm.moveItem(at: tmpUrl, to: destUrl)
                    }
                } catch {
                    try? fm.removeItem(at: tmpUrl)
                    throw error
                }
                PersistentSpzDiskCache.evictLruOnQueue(dir: dir, maxTotalBytes: PersistentSpzDiskCache.maxTotalBytes)
            } catch {
                // Best-effort persistent cache write
            }
        }
    }

    func clearSync() {
        lock.lock()
        generation &+= 1
        lock.unlock()
        ioQueue.sync {
            if let dir = ProxyMediaRamCache.spzCacheDir() {
                try? FileManager.default.removeItem(at: dir)
            }
        }
    }

    private static func evictLruOnQueue(dir: URL, maxTotalBytes: Int64) {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        let now = Date()
        var items: [(url: URL, size: Int64, mtime: Date)] = []
        var totalBytes: Int64 = 0
        for url in urls {
            guard let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
                  vals.isRegularFile == true else { continue }
            let name = url.lastPathComponent
            let size = Int64(vals.fileSize ?? 0)
            let mtime = vals.contentModificationDate ?? Date.distantPast
            if name.hasSuffix(".tmp") {
                if now.timeIntervalSince(mtime) > 600.0 {
                    try? fm.removeItem(at: url)
                }
                continue
            }
            if name.hasSuffix(".spz") {
                items.append((url: url, size: size, mtime: mtime))
                totalBytes += size
            }
        }
        guard totalBytes > maxTotalBytes else { return }
        let targetBytes = Int64(Double(maxTotalBytes) * 0.90)
        items.sort { $0.mtime < $1.mtime }
        for item in items {
            if totalBytes <= targetBytes { break }
            try? fm.removeItem(at: item.url)
            totalBytes = max(0, totalBytes - item.size)
        }
    }
}

// MARK: - Native Loopback Streaming HTTP Proxy (127.0.0.1)

private final class ListenerStartLatch: @unchecked Sendable {
    private let lock = NSLock()
    private let sem = DispatchSemaphore(value: 0)
    private var signaled: Bool = false
    private var boundPort: UInt16 = 0
    private var startupError: Error? = nil

    func complete(port: UInt16, error: Error?) {
        lock.lock()
        let shouldSignal = !signaled
        if shouldSignal {
            signaled = true
            boundPort = port
            startupError = error
        }
        lock.unlock()
        if shouldSignal {
            sem.signal()
        }
    }

    func wait(timeoutSeconds: Double) -> (timedOut: Bool, port: UInt16, error: Error?) {
        let res = sem.wait(timeout: .now() + timeoutSeconds)
        lock.lock()
        let port = boundPort
        let err = startupError
        lock.unlock()
        return (res == .timedOut, port, err)
    }
}

private final class ProxyMediaRamCache: @unchecked Sendable {
    struct Entry: Sendable {
        let data: Data?
        let fileUrl: URL?
        let sizeBytes: Int
        let contentType: String
    }

    static let maxEntryBytes: Int = 24 * 1024 * 1024
    static let maxTotalBytes: Int = 36 * 1024 * 1024
    static let maxDiskEntryBytes: Int = 256 * 1024 * 1024
    static let maxDiskTotalBytes: Int64 = 2 * 1024 * 1024 * 1024
    static let maxSpzEntryBytes: Int = 64 * 1024 * 1024
    static let maxSpzTotalBytes: Int64 = 512 * 1024 * 1024
    private static let cacheableExts: Set<String> = [
        "mp4", "m4v", "m4a", "spz", "ply", "splat", "jpg", "jpeg", "png", "webp", "sm3d"
    ]

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var lruOrder: [String] = []
    private var totalBytes: Int = 0
    private var generation: UInt64 = 0
    private var diskGeneration: UInt64 = 0
    private var nextPrefetchToken: UInt64 = 0
    private var inFlightTasks: [String: (token: UInt64, task: URLSessionTask)] = [:]
    private var memoryWarningObserver: NSObjectProtocol?
    private let diskIoQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.proxy.diskcache",
        qos: .utility
    )

    init() {
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.clearRamOnly()
        }
    }

    deinit {
        if let obs = memoryWarningObserver {
            NotificationCenter.default.removeObserver(obs)
            memoryWarningObserver = nil
        }
    }

    static func diskCacheDir() -> URL? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        return caches.appendingPathComponent("SpatialMedia", isDirectory: true)
    }

    static func spzCacheDir() -> URL? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        return caches.appendingPathComponent("SpatialSpz", isDirectory: true)
    }

    static func roomsCacheDir() -> URL? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        return caches.appendingPathComponent("SpatialRooms", isDirectory: true)
    }

    static func sha256Hex(_ raw: String) -> String {
        let digest = SHA256.hash(data: Data(raw.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    static func isCacheablePath(_ normalizedTarget: String) -> Bool {
        let pathOnly = normalizedTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? normalizedTarget
        let ext = (pathOnly as NSString).pathExtension.lowercased()
        return cacheableExts.contains(ext)
    }

    private static func normalizedCachePathWithVariantQuery(_ normalizedTarget: String) -> String {
        let parts = normalizedTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathOnly = parts.first.map(String.init) ?? normalizedTarget
        guard parts.count == 2, !parts[1].isEmpty else {
            return pathOnly
        }
        // Strip transient auth tokens (k/token/cfk) while preserving content-version/rendition variants (v, max_h)
        var kept: [String] = []
        for item in parts[1].split(separator: "&", omittingEmptySubsequences: true) {
            let kv = item.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let rawName = kv.first else { continue }
            let name = rawName.lowercased()
            if name == "v" || name == "maxh" || name == "max_h" {
                kept.append(String(item))
            }
        }
        guard !kept.isEmpty else { return pathOnly }
        kept.sort()
        return "\(pathOnly)?\(kept.joined(separator: "&"))"
    }

    static func cacheKey(origin: String, normalizedTarget: String) -> String {
        return origin + normalizedCachePathWithVariantQuery(normalizedTarget)
    }

    static func canonicalDiskKey(origin: String, normalizedTarget: String) -> String {
        let normalized = normalizedCachePathWithVariantQuery(normalizedTarget)
        if normalized.hasPrefix("/spatial_library/") || normalized.hasPrefix("/spatial/micro6dof/assets/") {
            return normalized
        }
        return origin + normalized
    }

    static func canonicalSpzDiskKey(for url: URL) -> String {
        let encPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
        let pathOnly = (encPath?.isEmpty == false) ? encPath! : url.path
        if pathOnly.hasPrefix("/spatial_library/") || pathOnly.hasPrefix("/spatial/micro6dof/assets/") {
            return pathOnly
        }
        let host = url.host?.lowercased() ?? ""
        let portPart = url.port.map { ":\($0)" } ?? ""
        return "\(host)\(portPart)\(pathOnly)"
    }

    private static func diskFileUrls(forDiskKey diskKey: String) -> (binUrl: URL, metaUrl: URL)? {
        guard let dir = diskCacheDir() else { return nil }
        let hex = sha256Hex(diskKey)
        return (
            dir.appendingPathComponent("\(hex).bin", isDirectory: false),
            dir.appendingPathComponent("\(hex).meta", isDirectory: false)
        )
    }

    func currentGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    private func currentDiskGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return diskGeneration
    }

    private func lookupDiskEntry(diskKey: String, touchLru: Bool) -> Entry? {
        guard let urls = ProxyMediaRamCache.diskFileUrls(forDiskKey: diskKey) else { return nil }
        let fm = FileManager.default
        guard let metaData = try? Data(contentsOf: urls.metaUrl),
              let metaObj = try? JSONSerialization.jsonObject(with: metaData, options: []) as? [String: Any],
              let expectedSize = (metaObj["sizeBytes"] as? NSNumber)?.intValue,
              expectedSize > 0,
              expectedSize <= ProxyMediaRamCache.maxDiskEntryBytes else {
            return nil
        }
        guard let attrs = try? fm.attributesOfItem(atPath: urls.binUrl.path),
              let actualSize = (attrs[.size] as? NSNumber)?.intValue,
              actualSize == expectedSize else {
            return nil
        }
        if touchLru {
            if let mtime = attrs[.modificationDate] as? Date {
                if Date().timeIntervalSince(mtime) > 5.0 {
                    try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: urls.binUrl.path)
                }
            } else {
                try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: urls.binUrl.path)
            }
        }
        let rawType = (metaObj["contentType"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let contentType = (rawType?.isEmpty == false) ? rawType! : "application/octet-stream"
        return Entry(data: nil, fileUrl: urls.binUrl, sizeBytes: expectedSize, contentType: contentType)
    }

    static func lookupCachedLocalMp4Url(forUrlString rawUrl: String) -> URL? {
        guard let url = URL(string: rawUrl),
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let pathOnly = comps.percentEncodedPath.isEmpty ? url.path : comps.percentEncodedPath
        guard pathOnly.lowercased().hasSuffix(".mp4") else { return nil }
        let targetWithQuery = (comps.percentEncodedQuery?.isEmpty == false)
            ? "\(pathOnly)?\(comps.percentEncodedQuery!)"
            : pathOnly
        let origin: String
        if let scheme = url.scheme, let host = url.host {
            let portPart = url.port.map { ":\($0)" } ?? ""
            origin = "\(scheme.lowercased())://\(host.lowercased())\(portPart)"
        } else {
            origin = ""
        }
        let diskKey = canonicalDiskKey(origin: origin, normalizedTarget: targetWithQuery)
        guard let dir = diskCacheDir(), let urls = diskFileUrls(forDiskKey: diskKey) else { return nil }
        let fm = FileManager.default
        guard let metaData = try? Data(contentsOf: urls.metaUrl),
              let metaObj = try? JSONSerialization.jsonObject(with: metaData, options: []) as? [String: Any],
              let expectedSize = (metaObj["sizeBytes"] as? NSNumber)?.intValue,
              expectedSize > 4096,
              expectedSize <= maxDiskEntryBytes,
              let attrs = try? fm.attributesOfItem(atPath: urls.binUrl.path),
              let actualSize = (attrs[.size] as? NSNumber)?.intValue,
              actualSize == expectedSize else {
            return nil
        }
        // Provide an .mp4 zero-byte hardlink alias so AVURLAsset + AVAssetReader recognizes the MP4 container directly
        let hex = sha256Hex(diskKey)
        let mp4Alias = dir.appendingPathComponent("\(hex).mp4", isDirectory: false)
        if let aliasAttrs = try? fm.attributesOfItem(atPath: mp4Alias.path),
           let aliasSize = (aliasAttrs[.size] as? NSNumber)?.intValue,
           aliasSize == expectedSize {
            return mp4Alias
        }
        try? fm.removeItem(at: mp4Alias)
        if (try? fm.linkItem(at: urls.binUrl, to: mp4Alias)) != nil {
            return mp4Alias
        }
        return nil
    }

    func hasCached(key: String, diskKey: String? = nil) -> Bool {
        lock.lock()
        let inRam = (entries[key] != nil)
        lock.unlock()
        if inRam { return true }
        return lookupDiskEntry(diskKey: diskKey ?? key, touchLru: false) != nil
    }

    func get(_ key: String, diskKey: String? = nil) -> Entry? {
        lock.lock()
        if let entry = entries[key] {
            if let idx = lruOrder.firstIndex(of: key) {
                lruOrder.remove(at: idx)
                lruOrder.append(key)
            }
            lock.unlock()
            return entry
        }
        lock.unlock()
        return lookupDiskEntry(diskKey: diskKey ?? key, touchLru: true)
    }

    private func storeRamOnly(_ key: String, data: Data, contentType: String, expectedGeneration: UInt64? = nil) {
        guard !data.isEmpty, data.count <= ProxyMediaRamCache.maxEntryBytes else { return }
        lock.lock()
        defer { lock.unlock() }
        if let exp = expectedGeneration, exp != generation {
            return
        }
        if let old = entries[key] {
            totalBytes = max(0, totalBytes - old.sizeBytes)
            if let idx = lruOrder.firstIndex(of: key) {
                lruOrder.remove(at: idx)
            }
        }
        while totalBytes + data.count > ProxyMediaRamCache.maxTotalBytes, !lruOrder.isEmpty {
            let evictKey = lruOrder.removeFirst()
            if let removed = entries.removeValue(forKey: evictKey) {
                totalBytes = max(0, totalBytes - removed.sizeBytes)
            }
        }
        entries[key] = Entry(data: data, fileUrl: nil, sizeBytes: data.count, contentType: contentType)
        lruOrder.append(key)
        totalBytes += data.count
    }

    func put(_ key: String, diskKey: String? = nil, data: Data, contentType: String, expectedGeneration: UInt64? = nil) {
        guard !data.isEmpty, data.count <= ProxyMediaRamCache.maxDiskEntryBytes else { return }
        lock.lock()
        if let exp = expectedGeneration, exp != generation {
            lock.unlock()
            return
        }
        let dGen = diskGeneration
        lock.unlock()

        if data.count <= ProxyMediaRamCache.maxEntryBytes {
            storeRamOnly(key, data: data, contentType: contentType, expectedGeneration: expectedGeneration)
        }

        let effDiskKey = diskKey ?? key
        diskIoQueue.async { [weak self] in
            guard let self = self, self.currentDiskGeneration() == dGen else { return }
            self.writeDataToDiskOnQueue(diskKey: effDiskKey, data: data, contentType: contentType)
        }
    }

    private func writeDataToDiskOnQueue(diskKey: String, data: Data, contentType: String) {
        guard let dir = ProxyMediaRamCache.diskCacheDir(),
              let urls = ProxyMediaRamCache.diskFileUrls(forDiskKey: diskKey) else { return }
        let fm = FileManager.default
        let hex = ProxyMediaRamCache.sha256Hex(diskKey)
        let tmpUrl = dir.appendingPathComponent("\(hex).bin.\(UUID().uuidString).tmp", isDirectory: false)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
            try data.write(to: tmpUrl, options: [])
            if fm.fileExists(atPath: urls.binUrl.path) {
                _ = try fm.replaceItemAt(urls.binUrl, withItemAt: tmpUrl)
            } else {
                try fm.moveItem(at: tmpUrl, to: urls.binUrl)
            }
            let metaObj: [String: Any] = [
                "contentType": contentType,
                "sizeBytes": data.count,
                "path": diskKey,
                "savedAtMs": Int64(Date().timeIntervalSince1970 * 1000.0)
            ]
            if let metaBytes = try? JSONSerialization.data(withJSONObject: metaObj, options: []) {
                try metaBytes.write(to: urls.metaUrl, options: .atomic)
            }
            ProxyMediaRamCache.evictDiskLruOnQueue(dir: dir, maxTotalBytes: ProxyMediaRamCache.maxDiskTotalBytes)
        } catch {
            try? fm.removeItem(at: tmpUrl)
        }
    }

    private func commitStagedDiskFile(
        stagedTmpUrl: URL,
        diskKey: String,
        contentType: String,
        sizeBytes: Int,
        expectedDiskGeneration: UInt64
    ) {
        diskIoQueue.async { [weak self] in
            let fm = FileManager.default
            guard let self = self,
                  self.currentDiskGeneration() == expectedDiskGeneration,
                  let dir = ProxyMediaRamCache.diskCacheDir(),
                  let urls = ProxyMediaRamCache.diskFileUrls(forDiskKey: diskKey) else {
                try? fm.removeItem(at: stagedTmpUrl)
                return
            }
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
                if fm.fileExists(atPath: urls.binUrl.path) {
                    _ = try fm.replaceItemAt(urls.binUrl, withItemAt: stagedTmpUrl)
                } else {
                    try fm.moveItem(at: stagedTmpUrl, to: urls.binUrl)
                }
                let metaObj: [String: Any] = [
                    "contentType": contentType,
                    "sizeBytes": sizeBytes,
                    "path": diskKey,
                    "savedAtMs": Int64(Date().timeIntervalSince1970 * 1000.0)
                ]
                if let metaBytes = try? JSONSerialization.data(withJSONObject: metaObj, options: []) {
                    try metaBytes.write(to: urls.metaUrl, options: .atomic)
                }
                ProxyMediaRamCache.evictDiskLruOnQueue(dir: dir, maxTotalBytes: ProxyMediaRamCache.maxDiskTotalBytes)
            } catch {
                try? fm.removeItem(at: stagedTmpUrl)
            }
        }
    }

    private static func evictDiskLruOnQueue(dir: URL, maxTotalBytes: Int64) {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }

        let now = Date()
        var binSizes: [String: Int64] = [:]
        var binMtimes: [String: Date] = [:]
        var metaSizes: [String: Int64] = [:]
        var totalBytes: Int64 = 0

        for url in urls {
            guard let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
                  vals.isRegularFile == true else {
                continue
            }
            let name = url.lastPathComponent
            let size = Int64(vals.fileSize ?? 0)
            let mtime = vals.contentModificationDate ?? Date.distantPast

            if name.hasSuffix(".tmp") {
                if now.timeIntervalSince(mtime) > 600.0 {
                    try? fm.removeItem(at: url)
                }
                continue
            }
            if name.hasSuffix(".bin") {
                let stem = String(name.dropLast(4))
                binSizes[stem] = size
                binMtimes[stem] = mtime
                totalBytes += size
            } else if name.hasSuffix(".meta") {
                let stem = String(name.dropLast(5))
                metaSizes[stem] = size
                totalBytes += size
            }
        }

        for (stem, mSize) in metaSizes where binSizes[stem] == nil {
            let metaUrl = dir.appendingPathComponent("\(stem).meta", isDirectory: false)
            let mp4Url = dir.appendingPathComponent("\(stem).mp4", isDirectory: false)
            try? fm.removeItem(at: metaUrl)
            try? fm.removeItem(at: mp4Url)
            totalBytes = max(0, totalBytes - mSize)
        }

        guard totalBytes > maxTotalBytes else { return }
        let targetBytes = Int64(Double(maxTotalBytes) * 0.90)
        let sortedStems = binSizes.keys.sorted { (a, b) -> Bool in
            let ma = binMtimes[a] ?? Date.distantPast
            let mb = binMtimes[b] ?? Date.distantPast
            return ma < mb
        }

        for stem in sortedStems {
            if totalBytes <= targetBytes { break }
            let binUrl = dir.appendingPathComponent("\(stem).bin", isDirectory: false)
            let metaUrl = dir.appendingPathComponent("\(stem).meta", isDirectory: false)
            let mp4Url = dir.appendingPathComponent("\(stem).mp4", isDirectory: false)
            try? fm.removeItem(at: binUrl)
            try? fm.removeItem(at: metaUrl)
            try? fm.removeItem(at: mp4Url)
            totalBytes = max(0, totalBytes - (binSizes[stem] ?? 0) - (metaSizes[stem] ?? 0))
        }
    }

    func clearRamOnly() {
        lock.lock()
        generation &+= 1
        entries.removeAll()
        lruOrder.removeAll()
        totalBytes = 0
        let tasksToCancel = inFlightTasks.values.map { $0.task }
        inFlightTasks.removeAll()
        lock.unlock()

        for task in tasksToCancel {
            task.cancel()
        }
    }

    func clear() {
        clearRamOnly()
    }

    func clearDiskCache() {
        lock.lock()
        generation &+= 1
        diskGeneration &+= 1
        entries.removeAll()
        lruOrder.removeAll()
        totalBytes = 0
        let tasksToCancel = inFlightTasks.values.map { $0.task }
        inFlightTasks.removeAll()
        lock.unlock()

        for task in tasksToCancel {
            task.cancel()
        }

        diskIoQueue.sync {
            if let dir = ProxyMediaRamCache.diskCacheDir() {
                try? FileManager.default.removeItem(at: dir)
            }
        }
    }

    func prefetchInBackgroundIfNeeded(
        key: String,
        diskKey: String? = nil,
        url: URL,
        token: String,
        session: URLSession
    ) {
        let effDiskKey = diskKey ?? key
        lock.lock()
        if entries[key] != nil || inFlightTasks[effDiskKey] != nil {
            lock.unlock()
            return
        }
        lock.unlock()

        // Skip network prefetch completely if asset is already persisted on disk!
        if lookupDiskEntry(diskKey: effDiskKey, touchLru: false) != nil {
            return
        }

        lock.lock()
        if entries[key] != nil || inFlightTasks[effDiskKey] != nil {
            lock.unlock()
            return
        }
        let gen = generation
        let dGen = diskGeneration
        nextPrefetchToken &+= 1
        let pfToken = nextPrefetchToken
        lock.unlock()

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.httpShouldHandleCookies = false
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if !token.isEmpty {
            req.setValue("cfk=\(token)", forHTTPHeaderField: "Cookie")
        }

        // Stream directly to disk via downloadTask so 150-250 MB 4K HDR videos incur ZERO RAM spike!
        let task = session.downloadTask(with: req) { [weak self] tempUrl, response, error in
            guard let self = self else { return }
            defer {
                self.lock.lock()
                if self.inFlightTasks[effDiskKey]?.token == pfToken {
                    self.inFlightTasks.removeValue(forKey: effDiskKey)
                }
                self.lock.unlock()
            }
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let tempUrl = tempUrl else {
                return
            }
            guard self.currentDiskGeneration() == dGen else {
                return
            }
            let fm = FileManager.default
            guard let dir = ProxyMediaRamCache.diskCacheDir(),
                  let attrs = try? fm.attributesOfItem(atPath: tempUrl.path),
                  let sizeNum = attrs[.size] as? NSNumber else {
                return
            }
            let sizeBytes = sizeNum.intValue
            guard sizeBytes >= 1, sizeBytes <= ProxyMediaRamCache.maxDiskEntryBytes else {
                return
            }

            let hex = ProxyMediaRamCache.sha256Hex(effDiskKey)
            let stagedTmpUrl = dir.appendingPathComponent("\(hex).bin.\(UUID().uuidString).tmp", isDirectory: false)
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
                try fm.moveItem(at: tempUrl, to: stagedTmpUrl)
            } catch {
                try? fm.removeItem(at: stagedTmpUrl)
                return
            }

            let ctype = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
            if sizeBytes <= 32 * 1024 * 1024,
               let memData = try? Data(contentsOf: stagedTmpUrl),
               !memData.isEmpty {
                self.storeRamOnly(key, data: memData, contentType: ctype, expectedGeneration: gen)
            }
            self.commitStagedDiskFile(
                stagedTmpUrl: stagedTmpUrl,
                diskKey: effDiskKey,
                contentType: ctype,
                sizeBytes: sizeBytes,
                expectedDiskGeneration: dGen
            )
        }

        lock.lock()
        if generation != gen || diskGeneration != dGen || entries[key] != nil || inFlightTasks[effDiskKey] != nil {
            lock.unlock()
            return
        }
        inFlightTasks[effDiskKey] = (token: pfToken, task: task)
        lock.unlock()

        task.resume()
    }
}

private final class ProxyPrefetchSessionDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           SpatialPosePlugin.isPrivateLanHost(challenge.protectionSpace.host),
           let serverTrust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
            return
        }
        completionHandler(.performDefaultHandling, nil)
    }
}

private final class SpatialRemoteProxy: @unchecked Sendable {

    struct TargetConfig: Sendable {
        let remoteOrigin: String
        let remoteHost: String
        let token: String
        let isRemote: Bool
    }

    struct StatusSnapshot: Sendable {
        let configured: Bool
        let proxyBaseUrl: String
        let proxyPort: UInt16
        let remoteOrigin: String
        let hasToken: Bool
        let isRemote: Bool
    }

    private let stateLock = NSLock()
    private var listener: NWListener?
    private var proxyPort: UInt16 = 0
    private var targetConfig: TargetConfig?
    private var nextConnId: Int64 = 0
    private var activeConnections: [Int64: ProxyConnectionHandler] = [:]

    private let listenerQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.remoteproxy.listener",
        qos: .userInitiated
    )

    private let sessionDelegate: RemoteProxySessionDelegate
    private let urlSession: URLSession
    private let prefetchDelegate: ProxyPrefetchSessionDelegate
    private let prefetchSession: URLSession
    private let mediaCache = ProxyMediaRamCache()
    private var memoryWarningObserver: NSObjectProtocol? = nil

    init() {
        let delegate = RemoteProxySessionDelegate()
        let delegateQueue = OperationQueue()
        delegateQueue.name = "com.antigravity.spatialplayer.remoteproxy.urlsession"
        delegateQueue.maxConcurrentOperationCount = 4
        delegateQueue.qualityOfService = .userInitiated

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30.0
        cfg.timeoutIntervalForResource = 600.0
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil

        let pfDelegate = ProxyPrefetchSessionDelegate()
        let pfCfg = URLSessionConfiguration.ephemeral
        pfCfg.timeoutIntervalForRequest = 30.0
        pfCfg.timeoutIntervalForResource = 600.0
        pfCfg.httpShouldSetCookies = false
        pfCfg.httpCookieAcceptPolicy = .never
        pfCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        pfCfg.urlCache = nil

        self.sessionDelegate = delegate
        self.urlSession = URLSession(configuration: cfg, delegate: delegate, delegateQueue: delegateQueue)
        self.prefetchDelegate = pfDelegate
        self.prefetchSession = URLSession(configuration: pfCfg, delegate: pfDelegate, delegateQueue: nil)
        self.memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.mediaCache.clearRamOnly()
        }
    }

    deinit {
        shutdown()
    }

    func clearMediaCache(includeDisk: Bool) {
        if includeDisk {
            mediaCache.clearDiskCache()
        } else {
            mediaCache.clearRamOnly()
        }
    }

    func configure(remoteOrigin: String, token: String, isRemote: Bool) throws -> UInt16 {
        let host = URLComponents(string: remoteOrigin)?.host?.lowercased() ?? ""
        let newTarget = TargetConfig(
            remoteOrigin: remoteOrigin,
            remoteHost: host,
            token: token,
            isRemote: isRemote
        )

        stateLock.lock()
        let originChanged = (targetConfig?.remoteOrigin != newTarget.remoteOrigin)
        targetConfig = newTarget
        if listener != nil && proxyPort > 0 {
            let existingPort = proxyPort
            stateLock.unlock()
            if originChanged {
                mediaCache.clearRamOnly()
            }
            return existingPort
        }
        stateLock.unlock()
        if originChanged {
            mediaCache.clearRamOnly()
        }

        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(IPv4Address.loopback), port: .any)

        let newListener = try NWListener(using: params)
        let latch = ListenerStartLatch()

        newListener.stateUpdateHandler = { [weak self, weak newListener] state in
            switch state {
            case .ready:
                let p = newListener?.port?.rawValue ?? 0
                if p > 0 {
                    latch.complete(port: p, error: nil)
                } else {
                    latch.complete(
                        port: 0,
                        error: NSError(
                            domain: "SpatialRemoteProxy",
                            code: -1,
                            userInfo: [NSLocalizedDescriptionKey: "NWListener ready without assigned port"]
                        )
                    )
                }
            case .failed(let err):
                latch.complete(port: 0, error: err)
                if let self = self, let failedListener = newListener {
                    self.clearListenerIfCurrent(failedListener)
                }
            case .cancelled:
                latch.complete(
                    port: 0,
                    error: NSError(
                        domain: "SpatialRemoteProxy",
                        code: -2,
                        userInfo: [NSLocalizedDescriptionKey: "NWListener cancelled before ready"]
                    )
                )
                if let self = self, let cancelledListener = newListener {
                    self.clearListenerIfCurrent(cancelledListener)
                }
            default:
                break
            }
        }

        newListener.newConnectionHandler = { [weak self] connection in
            self?.acceptConnection(connection)
        }

        newListener.start(queue: listenerQueue)

        let outcome = latch.wait(timeoutSeconds: 3.0)
        if outcome.timedOut {
            newListener.cancel()
            throw NSError(
                domain: "SpatialRemoteProxy",
                code: -3,
                userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for 127.0.0.1 proxy listener"]
            )
        }

        if let err = outcome.error {
            newListener.cancel()
            throw err
        }

        let boundPort = outcome.port
        guard boundPort > 0 else {
            newListener.cancel()
            throw NSError(
                domain: "SpatialRemoteProxy",
                code: -4,
                userInfo: [NSLocalizedDescriptionKey: "Invalid proxy port"]
            )
        }

        stateLock.lock()
        let prior = listener
        listener = newListener
        proxyPort = boundPort
        stateLock.unlock()
        prior?.cancel()

        return boundPort
    }

    func currentStatus() -> StatusSnapshot {
        stateLock.lock()
        let port = proxyPort
        let cfg = targetConfig
        let alive = (listener != nil && port > 0)
        stateLock.unlock()

        let configured = alive && cfg != nil
        let proxyBaseUrl = configured ? "http://127.0.0.1:\(port)" : ""
        return StatusSnapshot(
            configured: configured,
            proxyBaseUrl: proxyBaseUrl,
            proxyPort: configured ? port : 0,
            remoteOrigin: cfg?.remoteOrigin ?? "",
            hasToken: !(cfg?.token.isEmpty ?? true),
            isRemote: cfg?.isRemote ?? false
        )
    }

    func currentTarget() -> TargetConfig? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return targetConfig
    }

    func shutdown() {
        stateLock.lock()
        let currentListener = listener
        listener = nil
        proxyPort = 0
        let conns = Array(activeConnections.values)
        activeConnections.removeAll()
        let memObserver = memoryWarningObserver
        memoryWarningObserver = nil
        stateLock.unlock()

        if let obs = memObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        currentListener?.cancel()
        for conn in conns {
            conn.cancelFromOwner()
        }
        sessionDelegate.cancelAll()
        mediaCache.clearRamOnly()
        urlSession.invalidateAndCancel()
        prefetchSession.invalidateAndCancel()
    }

    private func clearListenerIfCurrent(_ candidate: NWListener) {
        stateLock.lock()
        if listener === candidate {
            listener = nil
            proxyPort = 0
        }
        stateLock.unlock()
    }

    private func acceptConnection(_ connection: NWConnection) {
        stateLock.lock()
        nextConnId &+= 1
        let connId = nextConnId
        let handler = ProxyConnectionHandler(
            id: connId,
            connection: connection,
            urlSession: urlSession,
            prefetchSession: prefetchSession,
            sessionDelegate: sessionDelegate,
            mediaCache: mediaCache,
            targetProvider: { [weak self] in self?.currentTarget() },
            onFinished: { [weak self] finishedId in
                self?.removeConnection(id: finishedId)
            }
        )
        activeConnections[connId] = handler
        stateLock.unlock()

        handler.start()
    }

    private func removeConnection(id: Int64) {
        stateLock.lock()
        activeConnections.removeValue(forKey: id)
        stateLock.unlock()
    }
}

private final class RemoteProxySessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {

    private let lock = NSLock()
    private var transfers: [Int: ProxyConnectionHandler] = [:]

    func register(taskId: Int, handler: ProxyConnectionHandler) {
        lock.lock()
        transfers[taskId] = handler
        lock.unlock()
    }

    func unregister(taskId: Int) {
        lock.lock()
        transfers.removeValue(forKey: taskId)
        lock.unlock()
    }

    func cancelAll() {
        lock.lock()
        transfers.removeAll()
        lock.unlock()
    }

    private func lookup(taskId: Int) -> ProxyConnectionHandler? {
        lock.lock()
        defer { lock.unlock() }
        return transfers[taskId]
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           SpatialPosePlugin.isPrivateLanHost(challenge.protectionSpace.host),
           let serverTrust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
            return
        }
        completionHandler(.performDefaultHandling, nil)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let handler = lookup(taskId: task.taskIdentifier) else {
            completionHandler(nil)
            return
        }
        var mutableReq = request
        mutableReq.httpShouldHandleCookies = false
        mutableReq.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if let redirectedHost = mutableReq.url?.host?.lowercased(),
           let cookieVal = handler.authCookieHeader(forHost: redirectedHost) {
            mutableReq.setValue(cookieVal, forHTTPHeaderField: "Cookie")
        }
        completionHandler(mutableReq)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let handler = lookup(taskId: dataTask.taskIdentifier) else {
            completionHandler(.cancel)
            return
        }
        handler.handleUpstreamResponse(response)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !data.isEmpty, let handler = lookup(taskId: dataTask.taskIdentifier) else {
            return
        }
        handler.handleUpstreamData(data, task: dataTask)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let handler = transfers.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        handler?.handleUpstreamComplete(error: error)
    }
}

private final class ProxyConnectionHandler: @unchecked Sendable {

    private static let headerTerminator = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
    private static let maxHeaderBytes = 64 * 1024
    private static let maxBodyBytes = 16 * 1024 * 1024
    private static let backpressureHighWater = 4 * 1024 * 1024
    private static let backpressureLowWater = 1 * 1024 * 1024
    private static let cachedStreamChunkBytes = 256 * 1024

    private static let forwardedRequestHeaders: [(lower: String, canonical: String)] = [
        ("range", "Range"),
        ("content-type", "Content-Type"),
        ("accept", "Accept"),
        ("cache-control", "Cache-Control"),
        ("if-none-match", "If-None-Match"),
        ("if-modified-since", "If-Modified-Since")
    ]

    private static let forwardedResponseHeaders: [(lower: String, canonical: String)] = [
        ("content-type", "Content-Type"),
        ("content-length", "Content-Length"),
        ("content-range", "Content-Range"),
        ("accept-ranges", "Accept-Ranges"),
        ("cache-control", "Cache-Control"),
        ("etag", "ETag"),
        ("last-modified", "Last-Modified"),
        ("x-bg-mesh-source", "X-Bg-Mesh-Source")
    ]

    let id: Int64
    private let connection: NWConnection
    private let urlSession: URLSession
    private let prefetchSession: URLSession
    private let sessionDelegate: RemoteProxySessionDelegate
    private let mediaCache: ProxyMediaRamCache
    private let targetProvider: () -> SpatialRemoteProxy.TargetConfig?
    private let onFinished: (Int64) -> Void

    private let connQueue: DispatchQueue
    private let flowLock = NSLock()

    // Protected by connQueue
    private var requestBuffer = Data()
    private var parsedHeaderEndOffset: Int? = nil
    private var parsedMethod: String = ""
    private var parsedTarget: String = ""
    private var parsedHeaders: [String: String] = [:]
    private var expectedBodyLength: Int = 0
    private var requestDispatched: Bool = false
    private var headersSent: Bool = false
    private var closed: Bool = false
    private var activeCacheFileHandle: FileHandle? = nil

    // Protected by flowLock
    private var activeTask: URLSessionDataTask? = nil
    private var activeTargetHost: String = ""
    private var activeToken: String = ""
    private var isHeadRequest: Bool = false
    private var pendingWriteBytes: Int = 0
    private var taskSuspended: Bool = false
    private var transferCancelled: Bool = false
    private var pendingCacheKey: String? = nil
    private var pendingCacheDiskKey: String? = nil
    private var pendingCacheGeneration: UInt64 = 0
    private var pendingCacheContentType: String = "application/octet-stream"
    private var pendingCacheStatusOk: Bool = false
    private var pendingCacheBuffer: Data? = nil

    init(
        id: Int64,
        connection: NWConnection,
        urlSession: URLSession,
        prefetchSession: URLSession,
        sessionDelegate: RemoteProxySessionDelegate,
        mediaCache: ProxyMediaRamCache,
        targetProvider: @escaping () -> SpatialRemoteProxy.TargetConfig?,
        onFinished: @escaping (Int64) -> Void
    ) {
        self.id = id
        self.connection = connection
        self.urlSession = urlSession
        self.prefetchSession = prefetchSession
        self.sessionDelegate = sessionDelegate
        self.mediaCache = mediaCache
        self.targetProvider = targetProvider
        self.onFinished = onFinished
        self.connQueue = DispatchQueue(
            label: "com.antigravity.spatialplayer.remoteproxy.conn.\(id)",
            qos: .userInitiated
        )
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.receiveNextChunk()
            case .failed, .cancelled:
                self?.closeAndCleanup()
            default:
                break
            }
        }
        connection.start(queue: connQueue)
    }

    func cancelFromOwner() {
        connQueue.async { [weak self] in
            self?.closeAndCleanup()
        }
    }

    func authCookieHeader(forHost host: String) -> String? {
        flowLock.lock()
        let token = activeToken
        let expectedHost = activeTargetHost
        flowLock.unlock()
        guard !token.isEmpty, !expectedHost.isEmpty, host == expectedHost else {
            return nil
        }
        return "cfk=\(token)"
    }

    // MARK: - HTTP/1.1 Request Reading (connQueue)

    private func receiveNextChunk() {
        guard !closed, !requestDispatched else { return }

        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self, !self.closed, !self.requestDispatched else { return }

            if let data = data, !data.isEmpty {
                self.requestBuffer.append(data)
            }

            if self.parsedHeaderEndOffset == nil {
                if let range = self.requestBuffer.range(of: ProxyConnectionHandler.headerTerminator) {
                    let headerData = self.requestBuffer.subdata(in: 0..<range.lowerBound)
                    self.parsedHeaderEndOffset = range.upperBound

                    guard self.parseRequestHeaders(headerData) else {
                        self.sendSimpleJsonError(statusCode: 400, message: "Malformed HTTP request")
                        return
                    }

                    if self.expectedBodyLength > ProxyConnectionHandler.maxBodyBytes {
                        self.sendSimpleJsonError(statusCode: 413, message: "Request body exceeds 16 MB limit")
                        return
                    }

                    if self.parsedHeaders["expect"]?.lowercased() == "100-continue" {
                        let cont = Data("HTTP/1.1 100 Continue\r\n\r\n".utf8)
                        self.connection.send(
                            content: cont,
                            contentContext: .defaultMessage,
                            isComplete: true,
                            completion: .contentProcessed { _ in }
                        )
                    }
                } else {
                    if self.requestBuffer.count > ProxyConnectionHandler.maxHeaderBytes {
                        self.sendSimpleJsonError(statusCode: 431, message: "Request headers too large")
                        return
                    }
                    if isComplete || error != nil {
                        self.closeAndCleanup()
                        return
                    }
                    self.receiveNextChunk()
                    return
                }
            }

            guard let bodyStart = self.parsedHeaderEndOffset else { return }
            let availableBodyBytes = self.requestBuffer.count - bodyStart
            if availableBodyBytes < self.expectedBodyLength {
                if isComplete || error != nil {
                    self.sendSimpleJsonError(statusCode: 400, message: "Incomplete HTTP request body")
                    return
                }
                self.receiveNextChunk()
                return
            }

            let bodyData: Data?
            if self.expectedBodyLength > 0 {
                bodyData = self.requestBuffer.subdata(in: bodyStart..<(bodyStart + self.expectedBodyLength))
            } else {
                bodyData = nil
            }
            self.requestBuffer.removeAll(keepingCapacity: false)
            self.requestDispatched = true

            self.dispatchParsedRequest(
                method: self.parsedMethod,
                target: self.parsedTarget,
                headers: self.parsedHeaders,
                body: bodyData
            )
        }
    }

    private func parseRequestHeaders(_ headerData: Data) -> Bool {
        let headerStr = String(data: headerData, encoding: .utf8)
            ?? String(data: headerData, encoding: .isoLatin1)
        guard let text = headerStr, !text.isEmpty else { return false }

        let lines = text.components(separatedBy: "\r\n")
        guard let requestLine = lines.first, !requestLine.isEmpty else { return false }

        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else { return false }

        parsedMethod = String(parts[0]).uppercased()
        parsedTarget = String(parts[1])

        var headerMap: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colonIdx = line.firstIndex(of: ":") else { continue }
            let key = line[..<colonIdx].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colonIdx)...].trimmingCharacters(in: .whitespaces)
            if !key.isEmpty {
                headerMap[key] = val
            }
        }
        parsedHeaders = headerMap

        if let lenStr = headerMap["content-length"] {
            guard let parsedLen = Int(lenStr), parsedLen >= 0 else {
                return false
            }
            expectedBodyLength = parsedLen
        } else {
            expectedBodyLength = 0
        }
        return true
    }

    // MARK: - Upstream Forwarding (connQueue)

    private func dispatchParsedRequest(
        method: String,
        target: String,
        headers: [String: String],
        body: Data?
    ) {
        if method == "OPTIONS" {
            let requestedHeaders = headers["access-control-request-headers"]
                .map { ProxyConnectionHandler.sanitizeHeaderValue($0) }
                .flatMap { $0.isEmpty ? nil : $0 }
                ?? "Content-Type, Range, Authorization, Accept, Origin, Cache-Control"
            let resp = [
                "HTTP/1.1 204 No Content",
                "Access-Control-Allow-Origin: *",
                "Access-Control-Allow-Methods: GET, POST, HEAD, OPTIONS",
                "Access-Control-Allow-Headers: \(requestedHeaders)",
                "Access-Control-Max-Age: 86400",
                "Content-Length: 0",
                "Connection: close",
                "",
                ""
            ].joined(separator: "\r\n")
            headersSent = true
            sendFinalResponseAndClose(Data(resp.utf8))
            return
        }

        guard method == "GET" || method == "HEAD" || method == "POST" else {
            sendSimpleJsonError(statusCode: 405, message: "Method not allowed: \(method)")
            return
        }

        guard let targetCfg = targetProvider(), !targetCfg.remoteOrigin.isEmpty else {
            sendSimpleJsonError(statusCode: 503, message: "Remote server not configured")
            return
        }

        let normalizedTarget: String
        if target.hasPrefix("/") {
            normalizedTarget = target
        } else if let absComps = URLComponents(string: target), absComps.scheme != nil {
            let path = absComps.percentEncodedPath.isEmpty ? "/" : absComps.percentEncodedPath
            let query = absComps.percentEncodedQuery.map { "?\($0)" } ?? ""
            normalizedTarget = path + query
        } else {
            normalizedTarget = "/" + target
        }

        let fullUrlStr = targetCfg.remoteOrigin + normalizedTarget
        guard let upstreamUrl = URL(string: fullUrlStr) else {
            sendSimpleJsonError(statusCode: 400, message: "Invalid upstream request target")
            return
        }

        // 0ms local RAM + Persistent Disk LRU media cache for MP4/SPZ/JPG assets (eliminates iOS AVPlayer loop stalls
        // over Tunnel and shares cached /spatial_library/ assets across LAN & Oracle Cloud!)
        let isCacheable = (method == "GET" || method == "HEAD") && ProxyMediaRamCache.isCacheablePath(normalizedTarget)
        let cacheKey = isCacheable ? ProxyMediaRamCache.cacheKey(origin: targetCfg.remoteOrigin, normalizedTarget: normalizedTarget) : nil
        let diskKey = isCacheable ? ProxyMediaRamCache.canonicalDiskKey(origin: targetCfg.remoteOrigin, normalizedTarget: normalizedTarget) : nil
        if let key = cacheKey,
           let cached = mediaCache.get(key, diskKey: diskKey),
           serveCachedMedia(entry: cached, method: method, rangeHeader: headers["range"]) {
            return
        }

        var req = URLRequest(url: upstreamUrl)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.httpShouldHandleCookies = false
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if method == "POST", let body = body {
            req.httpBody = body
        }

        for entry in ProxyConnectionHandler.forwardedRequestHeaders {
            if let value = headers[entry.lower], !value.isEmpty {
                req.setValue(value, forHTTPHeaderField: entry.canonical)
            }
        }

        if !targetCfg.token.isEmpty {
            req.setValue("cfk=\(targetCfg.token)", forHTTPHeaderField: "Cookie")
        }

        let hasRangeReq = !(headers["range"]?.isEmpty ?? true)
        if let key = cacheKey, method == "GET", hasRangeReq {
            // Stream the active range request immediately while warming the full asset to persistent disk LRU in background
            mediaCache.prefetchInBackgroundIfNeeded(
                key: key,
                diskKey: diskKey,
                url: upstreamUrl,
                token: targetCfg.token,
                session: prefetchSession
            )
        }

        let task = urlSession.dataTask(with: req)
        let cacheGen = (cacheKey != nil && method == "GET" && !hasRangeReq) ? mediaCache.currentGeneration() : 0

        flowLock.lock()
        guard !transferCancelled else {
            flowLock.unlock()
            return
        }
        activeTask = task
        activeTargetHost = targetCfg.remoteHost
        activeToken = targetCfg.token
        isHeadRequest = (method == "HEAD")
        if let key = cacheKey, method == "GET", !hasRangeReq {
            pendingCacheKey = key
            pendingCacheDiskKey = diskKey
            pendingCacheGeneration = cacheGen
            pendingCacheBuffer = Data()
            pendingCacheStatusOk = false
        } else {
            pendingCacheKey = nil
            pendingCacheDiskKey = nil
            pendingCacheGeneration = 0
            pendingCacheBuffer = nil
            pendingCacheStatusOk = false
        }
        flowLock.unlock()

        sessionDelegate.register(taskId: task.taskIdentifier, handler: self)
        task.resume()
    }

    private func serveCachedMedia(entry: ProxyMediaRamCache.Entry, method: String, rangeHeader: String?) -> Bool {
        guard !closed else { return true }
        let total = entry.sizeBytes
        var statusCode = 200
        var start = 0
        var end = max(0, total - 1)
        var contentRangeLine: String? = nil

        if let rawRange = rangeHeader?.trimmingCharacters(in: .whitespacesAndNewlines),
           rawRange.lowercased().hasPrefix("bytes=") {
            let spec = String(rawRange.dropFirst(6)).split(separator: ",").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
            let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            if parts.count == 2 {
                let sStr = parts[0].trimmingCharacters(in: .whitespaces)
                let eStr = parts[1].trimmingCharacters(in: .whitespaces)
                var valid = false
                if sStr.isEmpty {
                    if let suffixLen = Int(eStr), suffixLen > 0, total > 0 {
                        start = max(0, total - suffixLen)
                        end = total - 1
                        valid = true
                    }
                } else if let parsedStart = Int(sStr), parsedStart >= 0, parsedStart < total {
                    if eStr.isEmpty {
                        start = parsedStart
                        end = total - 1
                        valid = true
                    } else if let parsedEnd = Int(eStr), parsedEnd >= parsedStart {
                        start = parsedStart
                        end = min(parsedEnd, total - 1)
                        valid = true
                    }
                }
                if valid {
                    statusCode = 206
                    contentRangeLine = "Content-Range: bytes \(start)-\(end)/\(total)"
                } else {
                    let resp416 = [
                        "HTTP/1.1 416 Range Not Satisfiable",
                        "Content-Range: bytes */\(total)",
                        "Accept-Ranges: bytes",
                        "Access-Control-Allow-Origin: *",
                        "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, X-Bg-Mesh-Source",
                        "Content-Length: 0",
                        "Connection: close",
                        "",
                        ""
                    ].joined(separator: "\r\n")
                    headersSent = true
                    sendFinalResponseAndClose(Data(resp416.utf8))
                    return true
                }
            }
        }

        let sliceLen = total > 0 ? (end - start + 1) : 0
        if method != "HEAD" && sliceLen > 0 && entry.data == nil {
            guard let fileUrl = entry.fileUrl,
                  let fh = try? FileHandle(forReadingFrom: fileUrl) else {
                return false
            }
            do {
                try fh.seek(toOffset: UInt64(start))
            } catch {
                try? fh.close()
                return false
            }
            activeCacheFileHandle = fh
        }

        var headerLines: [String] = [
            "HTTP/1.1 \(statusCode) \(ProxyConnectionHandler.httpReasonPhrase(for: statusCode))",
            "Content-Type: \(ProxyConnectionHandler.sanitizeHeaderValue(entry.contentType))",
            "Accept-Ranges: bytes",
            "Content-Length: \(sliceLen)",
            "Cache-Control: public, max-age=3600",
            "Access-Control-Allow-Origin: *",
            "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, X-Bg-Mesh-Source",
            "Connection: close"
        ]
        if let cr = contentRangeLine {
            headerLines.insert(cr, at: 3)
        }
        headerLines.append("")
        headerLines.append("")

        let headerData = Data(headerLines.joined(separator: "\r\n").utf8)
        headersSent = true
        if method == "HEAD" || sliceLen == 0 {
            sendFinalResponseAndClose(headerData)
            return true
        }
        // Stream cached RAM or Disk slice in bounded 256 KB chunks sequentially over loopback so we never
        // allocate a duplicate multi-megabyte buffer per Range request (protects 4 GB iPhone 12 from Jetsam).
        // NOTE: Every `.defaultMessage` send MUST pass `isComplete: true` so Network.framework completes the
        // logical message block and never deadlocks the subsequent `.finalMessage` (TCP FIN) send!
        connection.send(
            content: headerData,
            contentContext: .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] err in
                guard let self = self else { return }
                if err != nil || self.closed {
                    self.closeAndCleanup()
                    return
                }
                self.sendNextCachedChunk(entry: entry, nextOffset: start, endInclusive: end)
            }
        )
        return true
    }

    private func sendNextCachedChunk(
        entry: ProxyMediaRamCache.Entry,
        nextOffset: Int,
        endInclusive: Int
    ) {
        guard !closed else { return }
        let remaining = endInclusive - nextOffset + 1
        guard remaining > 0 else {
            connection.send(
                content: nil,
                contentContext: .finalMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] _ in
                    self?.closeAndCleanup()
                }
            )
            return
        }
        let chunkLen = min(ProxyConnectionHandler.cachedStreamChunkBytes, remaining)
        let chunk: Data
        if let memData = entry.data {
            let chunkEnd = nextOffset + chunkLen
            let baseIdx = memData.startIndex
            chunk = memData.subdata(in: (baseIdx + nextOffset)..<(baseIdx + chunkEnd))
        } else if let fh = activeCacheFileHandle {
            guard let diskChunk = try? fh.read(upToCount: chunkLen), !diskChunk.isEmpty else {
                self.closeAndCleanup()
                return
            }
            chunk = diskChunk
        } else {
            self.closeAndCleanup()
            return
        }
        let actualEnd = nextOffset + chunk.count
        let isLast = actualEnd > endInclusive
        connection.send(
            content: chunk,
            contentContext: isLast ? .finalMessage : .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] err in
                guard let self = self else { return }
                if err != nil || self.closed || isLast {
                    self.closeAndCleanup()
                    return
                }
                self.sendNextCachedChunk(entry: entry, nextOffset: actualEnd, endInclusive: endInclusive)
            }
        )
    }

    // MARK: - Streaming Upstream Response Callbacks (called from URLSession delegate queue)

    func handleUpstreamResponse(_ response: URLResponse) {
        let statusCode: Int
        var headerLines: [String] = []

        if let http = response as? HTTPURLResponse {
            statusCode = http.statusCode
            if statusCode >= 400 {
                SpatialPerfCounters.noteHttpError(source: "proxy_upstream", status: statusCode, path: http.url?.path ?? "?")
            }
            headerLines.append("HTTP/1.1 \(statusCode) \(ProxyConnectionHandler.httpReasonPhrase(for: statusCode))")

            var lowerHeaderMap: [String: String] = [:]
            for (rawKey, rawVal) in http.allHeaderFields {
                let k = String(describing: rawKey).lowercased()
                let v = ProxyConnectionHandler.sanitizeHeaderValue(String(describing: rawVal))
                lowerHeaderMap[k] = v
            }

            let encoding = lowerHeaderMap["content-encoding"]?.lowercased() ?? ""
            let isEncodedBody = !encoding.isEmpty && encoding != "identity"
            let ctype = lowerHeaderMap["content-type"] ?? "application/octet-stream"
            let contentLen = Int(lowerHeaderMap["content-length"] ?? "") ?? -1

            flowLock.lock()
            if pendingCacheKey != nil {
                if statusCode == 200 && (contentLen < 0 || contentLen <= ProxyMediaRamCache.maxEntryBytes) {
                    pendingCacheStatusOk = true
                    pendingCacheContentType = ctype
                } else {
                    pendingCacheKey = nil
                    pendingCacheDiskKey = nil
                    pendingCacheBuffer = nil
                    pendingCacheStatusOk = false
                }
            }
            flowLock.unlock()

            for entry in ProxyConnectionHandler.forwardedResponseHeaders {
                if entry.lower == "content-length" && isEncodedBody {
                    // URLSession transparently decodes compressed bodies; omit compressed Content-Length
                    // so HTTP/1.1 EOF framing (`Connection: close`) delivers the full decoded payload.
                    continue
                }
                if let val = lowerHeaderMap[entry.lower], !val.isEmpty {
                    headerLines.append("\(entry.canonical): \(val)")
                }
            }
        } else {
            statusCode = 200
            headerLines.append("HTTP/1.1 200 OK")
        }

        headerLines.append("Access-Control-Allow-Origin: *")
        headerLines.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, X-Bg-Mesh-Source")
        headerLines.append("Connection: close")
        headerLines.append("")
        headerLines.append("")

        let headerData = Data(headerLines.joined(separator: "\r\n").utf8)

        connQueue.async { [weak self] in
            guard let self = self, !self.closed else { return }
            self.headersSent = true
            self.connection.send(
                content: headerData,
                contentContext: .defaultMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] err in
                    if err != nil {
                        self?.closeAndCleanup()
                    }
                }
            )
        }
    }

    func handleUpstreamData(_ data: Data, task: URLSessionDataTask) {
        flowLock.lock()
        if transferCancelled || isHeadRequest {
            flowLock.unlock()
            return
        }
        if pendingCacheStatusOk, pendingCacheKey != nil, let curCount = pendingCacheBuffer?.count {
            if curCount + data.count <= ProxyMediaRamCache.maxEntryBytes {
                pendingCacheBuffer?.append(data)
            } else {
                pendingCacheKey = nil
                pendingCacheDiskKey = nil
                pendingCacheBuffer = nil
                pendingCacheStatusOk = false
            }
        }
        let chunkLen = data.count
        pendingWriteBytes += chunkLen
        if pendingWriteBytes >= ProxyConnectionHandler.backpressureHighWater && !taskSuspended {
            taskSuspended = true
            task.suspend()
        }
        flowLock.unlock()

        connQueue.async { [weak self] in
            guard let self = self, !self.closed else { return }
            self.connection.send(
                content: data,
                contentContext: .defaultMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] err in
                    guard let self = self else { return }
                    if err != nil {
                        self.closeAndCleanup()
                        return
                    }
                    self.flowLock.lock()
                    self.pendingWriteBytes = max(0, self.pendingWriteBytes - chunkLen)
                    if self.taskSuspended
                        && self.pendingWriteBytes <= ProxyConnectionHandler.backpressureLowWater
                        && !self.transferCancelled {
                        self.taskSuspended = false
                        let resumeTask = self.activeTask
                        self.flowLock.unlock()
                        resumeTask?.resume()
                    } else {
                        self.flowLock.unlock()
                    }
                }
            )
        }
    }

    func handleUpstreamComplete(error: Error?) {
        flowLock.lock()
        activeTask = nil
        taskSuspended = false
        let commitKey = (error == nil && pendingCacheStatusOk) ? pendingCacheKey : nil
        let commitDiskKey = (commitKey != nil) ? pendingCacheDiskKey : nil
        let commitGen = pendingCacheGeneration
        let commitData = (commitKey != nil) ? pendingCacheBuffer : nil
        let commitType = pendingCacheContentType
        pendingCacheKey = nil
        pendingCacheDiskKey = nil
        pendingCacheGeneration = 0
        pendingCacheBuffer = nil
        pendingCacheStatusOk = false
        flowLock.unlock()

        if let k = commitKey, let d = commitData, !d.isEmpty {
            mediaCache.put(k, diskKey: commitDiskKey, data: d, contentType: commitType, expectedGeneration: commitGen)
        }

        connQueue.async { [weak self] in
            guard let self = self, !self.closed else { return }
            if let error = error, !self.headersSent {
                self.sendSimpleJsonError(statusCode: 502, message: error.localizedDescription)
                return
            }
            self.connection.send(
                content: nil,
                contentContext: .finalMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] _ in
                    self?.closeAndCleanup()
                }
            )
        }
    }

    // MARK: - Helpers & Teardown (connQueue)

    private func sendSimpleJsonError(statusCode: Int, message: String) {
        guard !closed else { return }
        let bodyObj: [String: Any] = ["ok": false, "error": message]
        let bodyData = (try? JSONSerialization.data(withJSONObject: bodyObj, options: []))
            ?? Data("{\"ok\":false,\"error\":\"proxy_error\"}".utf8)
        let reason = ProxyConnectionHandler.httpReasonPhrase(for: statusCode)
        let headers = [
            "HTTP/1.1 \(statusCode) \(reason)",
            "Content-Type: application/json; charset=utf-8",
            "Content-Length: \(bodyData.count)",
            "Access-Control-Allow-Origin: *",
            "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, X-Bg-Mesh-Source",
            "Connection: close",
            "",
            ""
        ].joined(separator: "\r\n")

        var full = Data(headers.utf8)
        full.append(bodyData)
        headersSent = true
        sendFinalResponseAndClose(full)
    }

    private func sendFinalResponseAndClose(_ data: Data) {
        guard !closed else { return }
        connection.send(
            content: data,
            contentContext: .finalMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] _ in
                self?.closeAndCleanup()
            }
        )
    }

    private func closeAndCleanup() {
        guard !closed else { return }
        closed = true

        if let fh = activeCacheFileHandle {
            activeCacheFileHandle = nil
            try? fh.close()
        }

        flowLock.lock()
        transferCancelled = true
        let taskToCancel = activeTask
        activeTask = nil
        taskSuspended = false
        pendingCacheKey = nil
        pendingCacheDiskKey = nil
        pendingCacheBuffer = nil
        pendingCacheStatusOk = false
        flowLock.unlock()

        if let task = taskToCancel {
            sessionDelegate.unregister(taskId: task.taskIdentifier)
            task.cancel()
        }

        connection.stateUpdateHandler = nil
        connection.cancel()
        onFinished(id)
    }

    private static func sanitizeHeaderValue(_ raw: String) -> String {
        return raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespaces)
    }

    private static func httpReasonPhrase(for code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 201: return "Created"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 301: return "Moved Permanently"
        case 302: return "Found"
        case 304: return "Not Modified"
        case 307: return "Temporary Redirect"
        case 308: return "Permanent Redirect"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 413: return "Payload Too Large"
        case 416: return "Range Not Satisfiable"
        case 431: return "Request Header Fields Too Large"
        case 500: return "Internal Server Error"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        case 504: return "Gateway Timeout"
        default: return "HTTP"
        }
    }
}

/// Native iOS AVSpeechSynthesizer audio bridge for spatial digital human speech.
/// Uses `usesApplicationAudioSession = true` and `.playback` + `.mixWithOthers` so avatar speech
/// plays audibly alongside AVPlayer / BoundedLocalVideoDecoder spatial video playback (even when
/// the iPhone silent switch is toggled or WKWebView Web SpeechSynthesis is muted/blocked).
private final class SpatialAvatarSpeechBridge: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var synthesizer: AVSpeechSynthesizer? = nil
    private var activeInstanceId: String = ""
    private var activeSpeechSeq: Int = 0
    private var activeUtterance: AVSpeechUtterance? = nil
    var onSpeechFinished: ((String, String, Int) -> Void)? = nil

    private func ensureSynthesizerOnMain() -> AVSpeechSynthesizer {
        if let existing = synthesizer {
            return existing
        }
        let synth = AVSpeechSynthesizer()
        synth.usesApplicationAudioSession = true
        synth.delegate = self
        synthesizer = synth
        return synth
    }

    func speakOnMain(text: String, lang: String, rate: Float, pitch: Float, instanceId: String, speechSeq: Int = 0) -> [String: Any] {
        // Keep audio session safely mixed with spatial video playback (never interrupt AVPlayer/binaural tap);
        // skip redundant setCategory reconfiguration when .playback + .mixWithOthers is already active.
        let session = AVAudioSession.sharedInstance()
        if session.category != .playback || !session.categoryOptions.contains(.mixWithOthers) {
            do {
                try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
                try session.setActive(true)
            } catch {
                try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                try? session.setActive(true)
            }
        }

        let synth = ensureSynthesizerOnMain()
        // Disarm prior activeUtterance BEFORE stopping so a synchronous didCancel callback
        // for the replaced utterance never races with the newly starting utterance!
        lock.lock()
        activeInstanceId = ""
        activeSpeechSeq = 0
        activeUtterance = nil
        lock.unlock()
        if synth.isSpeaking || synth.isPaused {
            synth.stopSpeaking(at: .immediate)
        }

        let utterance = AVSpeechUtterance(string: text)
        let resolvedVoice = AVSpeechSynthesisVoice(language: lang)
            ?? AVSpeechSynthesisVoice(language: String(lang.prefix(2)))
            ?? AVSpeechSynthesisVoice.speechVoices().first(where: { $0.language.lowercased().hasPrefix(lang.prefix(2).lowercased()) })
        if let v = resolvedVoice {
            utterance.voice = v
        }
        let safeRate: Float = rate.isFinite ? rate : 1.0
        let safePitch: Float = pitch.isFinite ? pitch : 1.04
        let clampedMul = min(max(safeRate, 0.65), 1.5)
        let scaledRate = AVSpeechUtteranceDefaultSpeechRate * clampedMul
        utterance.rate = min(max(scaledRate, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
        utterance.pitchMultiplier = min(max(safePitch, 0.75), 1.35)
        utterance.volume = 1.0
        utterance.preUtteranceDelay = 0.0
        utterance.postUtteranceDelay = 0.0

        lock.lock()
        activeInstanceId = instanceId
        activeSpeechSeq = speechSeq
        activeUtterance = utterance
        lock.unlock()

        synth.speak(utterance)
        return [
            "ok": true,
            "engine": "avspeech",
            "lang": lang,
            "voiceId": resolvedVoice?.identifier ?? "",
            "instanceId": instanceId,
            "speechSeq": speechSeq
        ]
    }

    func stopOnMain() {
        lock.lock()
        activeInstanceId = ""
        activeSpeechSeq = 0
        activeUtterance = nil
        lock.unlock()
        if let synth = synthesizer, synth.isSpeaking || synth.isPaused {
            synth.stopSpeaking(at: .immediate)
        }
    }

    func stopAsync() {
        lock.lock()
        activeInstanceId = ""
        activeSpeechSeq = 0
        activeUtterance = nil
        onSpeechFinished = nil
        let synth = synthesizer
        synthesizer = nil
        lock.unlock()
        guard let synth = synth else { return }
        if Thread.isMainThread {
            synth.delegate = nil
            if synth.isSpeaking || synth.isPaused {
                synth.stopSpeaking(at: .immediate)
            }
        } else {
            // Capture synth strongly so stop still executes even when SpatialDisplayPlugin is deallocating
            DispatchQueue.main.async {
                synth.delegate = nil
                if synth.isSpeaking || synth.isPaused {
                    synth.stopSpeaking(at: .immediate)
                }
            }
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        handleTerminal(utterance: utterance, reason: "ended")
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        handleTerminal(utterance: utterance, reason: "cancelled")
    }

    private func handleTerminal(utterance: AVSpeechUtterance, reason: String) {
        lock.lock()
        let matches = (activeUtterance === utterance)
        let instId = matches ? activeInstanceId : ""
        let seq = matches ? activeSpeechSeq : 0
        if matches {
            activeInstanceId = ""
            activeSpeechSeq = 0
            activeUtterance = nil
        }
        let cb = onSpeechFinished
        lock.unlock()
        if matches {
            cb?(instId, reason, seq)
        }
    }
}
