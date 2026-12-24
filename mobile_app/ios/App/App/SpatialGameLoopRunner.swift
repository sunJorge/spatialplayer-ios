import Foundation
import UIKit
import WebKit
import Metal
import Darwin

/// SpatialGameLoopRunner — Firebase Test Lab iOS Game Loop (`firebase-game-loop://`) orchestrator.
///
/// - Validates staged clips in `Documents/spatial_eval_clips/` strictly against `^(ct_|n3dv_|synth_|bench_)`
///   (GEMINI.md §0 personal-privacy redline).
/// - Starts `EvalLoopbackClipServer` on 127.0.0.1 and drives all 7 spatial scenarios across each clip
///   (capturing native Metal PNG frames via `SpatialDisplay.captureEvalFrame` when Metal is active).
/// - Writes `eval_report.json` (`schema: "gcp_real_device_eval/1"`, `platform: "ios"`) + `frames/<scenario>.png`
///   to `Documents/GameLoopResults/`, then opens `firebase-game-loop-complete://` on completion or fast-fail.
public final class SpatialGameLoopRunner {

    public static let shared = SpatialGameLoopRunner()

    private let stateLock = NSLock()
    private var isRunning: Bool = false
    private var loopbackServer: EvalLoopbackClipServer?
    private weak var activeViewController: SpatialBridgeViewController?
    private var completionSchemeUrl: String = "firebase-game-loop-complete://"

    public var isEvalActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isRunning
    }

    private init() {}

    @discardableResult
    public func handleLaunchUrl(
        _ url: URL,
        viewController: SpatialBridgeViewController?,
        completionScheme: String = "firebase-game-loop-complete://"
    ) -> Bool {
        guard url.scheme?.lowercased() == "firebase-game-loop" else {
            return false
        }

        stateLock.lock()
        if isRunning {
            if let vc = viewController {
                activeViewController = vc
            }
            stateLock.unlock()
            return true
        }
        isRunning = true
        activeViewController = viewController
        completionSchemeUrl = completionScheme
        stateLock.unlock()

        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let scenarioStr = comps?.queryItems?.first(where: { $0.name == "scenario" })?.value ?? "1"
        let scenarioNum = Int(scenarioStr) ?? 1

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.runEvaluationPipeline(scenarioNumber: scenarioNum)
        }
        return true
    }

    private func documentsDirectory() -> URL {
        return FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
    }

    private func readMachFootprintMb() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<natural_t>.stride)
        let kr = withUnsafeMutablePointer(to: &info) { ptr -> kern_return_t in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), intPtr, &count)
            }
        }
        guard kr == KERN_SUCCESS else { return 0.0 }
        return (Double(info.phys_footprint) / (1024.0 * 1024.0) * 100.0).rounded() / 100.0
    }

    private static func deviceMachineIdentifier() -> String {
        var sysinfo = utsname()
        uname(&sysinfo)
        let mirror = Mirror(reflecting: sysinfo.machine)
        let id = mirror.children.reduce(into: "") { acc, elem in
            guard let v = elem.value as? Int8, v != 0 else { return }
            acc.append(Character(UnicodeScalar(UInt8(bitPattern: v))))
        }
        return id.isEmpty ? "unknown" : id
    }

    private func runEvaluationPipeline(scenarioNumber: Int) {
        let docsDir = documentsDirectory()
        let clipsDir = docsDir.appendingPathComponent("spatial_eval_clips", isDirectory: true)
        let outDir = docsDir.appendingPathComponent("GameLoopResults", isDirectory: true)
        try? FileManager.default.createDirectory(at: clipsDir, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        var evalTag = "ios_game_loop"
        var clipIds: [String] = []
        var disableNativePlayer = false
        var mediaThrottleMbps: Double? = nil
        var fatalErrorMsg: String? = nil
        var clipReports: [[String: Any]] = []
        var deviceMeta: [String: Any] = buildBaseDeviceMeta()

        func flushReport() {
            let isoFmt = ISO8601DateFormatter()
            isoFmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let finalMem = SpatialHdrMetalView.readProcessFootprintBreakdown()
            let finalPss = finalMem["physFootprintMb"] ?? readMachFootprintMb()
            var maxPss = finalPss
            if let initPss = deviceMeta["initialPssMb"] as? Double {
                maxPss = max(maxPss, initPss)
            }
            for c in clipReports {
                if let afterPss = c["pssMbAfterClip"] as? Double {
                    maxPss = max(maxPss, afterPss)
                }
                if let scs = c["scenarios"] as? [String: Any] {
                    for (_, sv) in scs {
                        guard let sd = sv as? [String: Any] else { continue }
                        if let nm = sd["nativeMetrics"] as? [String: Any],
                           let mp = nm["physFootprintMb"] as? Double {
                            maxPss = max(maxPss, mp)
                        }
                        if let byStage = sd["pssMbByStage"] as? [String: Any] {
                            for (_, bv) in byStage {
                                if let v = bv as? Double {
                                    maxPss = max(maxPss, v)
                                }
                            }
                        }
                    }
                }
            }
            var report: [String: Any] = [
                "schema": "gcp_real_device_eval/1",
                "tag": evalTag,
                "scenarioNumber": scenarioNumber,
                "timestampIso": isoFmt.string(from: Date()),
                "platform": "ios",
                "nativePlayer": !disableNativePlayer,
                "mediaThrottleMbps": mediaThrottleMbps ?? 0,
                "stagingWait": SpatialHdrMetalView.stagingWaitEnabled,
                "mobileFirst": SpatialHdrMetalView.mobileFirstEnabled,
                "device": deviceMeta,
                "peakPssMb": maxPss,
                "finalPssMb": finalPss,
                "finalMemoryBreakdown": finalMem,
                "nativePerfCounters": SpatialPerfCounters.snapshot(),
                "clips": clipReports
            ]
            if let fErr = fatalErrorMsg {
                report["fatalError"] = fErr
            }
            if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) {
                try? data.write(to: outDir.appendingPathComponent("eval_report.json"), options: .atomic)
            }
        }

        defer {
            flushReport()
            stateLock.lock()
            let srv = loopbackServer
            loopbackServer = nil
            isRunning = false
            let scheme = completionSchemeUrl
            stateLock.unlock()
            srv?.stop()
            DispatchQueue.main.async {
                if let doneUrl = URL(string: scheme) {
                    UIApplication.shared.open(doneUrl, options: [:], completionHandler: nil)
                }
            }
        }

        // 1. Resolve eval_config.json + library.json and enforce public-only privacy guard
        let evalConfigUrl = clipsDir.appendingPathComponent("eval_config.json")
        if let cfgData = try? Data(contentsOf: evalConfigUrl),
           let cfgJson = try? JSONSerialization.jsonObject(with: cfgData) as? [String: Any] {
            if let t = cfgJson["tag"] as? String, !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                evalTag = t.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let mt = cfgJson["mediaThrottleMbps"] as? NSNumber, mt.doubleValue > 0 {
                mediaThrottleMbps = mt.doubleValue
            }
            if let sw = cfgJson["stagingWait"] as? NSNumber {
                SpatialHdrMetalView.stagingWaitEnabled = sw.boolValue
            }
            if let mf = cfgJson["mobileFirst"] as? NSNumber {
                SpatialHdrMetalView.mobileFirstEnabled = mf.boolValue
            }
            if let k2 = cfgJson["ktx2"] as? NSNumber {
                // A/B switch for room KTX2 maps (default on): 0 loads every room's JPEG maps.
                SpatialHdrMetalView.roomKtx2Enabled = k2.boolValue
            }
            if let np = cfgJson["nativePlayer"] as? Bool, np == false {
                disableNativePlayer = true
            } else if let npNum = cfgJson["nativePlayer"] as? NSNumber, npNum.intValue == 0 {
                disableNativePlayer = true
            }
            if let arr = cfgJson["clips"] as? [String] {
                for rawId in arr {
                    let cid = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
                    if cid.isEmpty { continue }
                    if !EvalLoopbackClipServer.isPublicBenchmarkClipId(cid) {
                        fatalErrorMsg = "PRIVACY_GUARD: Refusing non-public clip \"\(cid)\" in iOS Game Loop"
                        return
                    }
                    clipIds.append(cid)
                }
            }
        }

        if clipIds.isEmpty {
            let libUrl = clipsDir.appendingPathComponent("library.json")
            if let libData = try? Data(contentsOf: libUrl),
               let libJson = try? JSONSerialization.jsonObject(with: libData) as? [String: Any],
               let arr = libJson["clips"] as? [[String: Any]] {
                for item in arr {
                    let cid = ((item["id"] as? String) ?? (item["clip_id"] as? String) ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if cid.isEmpty { continue }
                    if !EvalLoopbackClipServer.isPublicBenchmarkClipId(cid) {
                        fatalErrorMsg = "PRIVACY_GUARD: Refusing non-public clip \"\(cid)\" in library.json"
                        return
                    }
                    clipIds.append(cid)
                }
            }
        }

        guard let firstClip = clipIds.first else {
            fatalErrorMsg = "No public benchmark clips found in \(clipsDir.path)"
            return
        }

        // 2. Start RFC-7233 loopback server
        let server = EvalLoopbackClipServer(clipsRoot: clipsDir, outputRoot: outDir)
        server.mediaThrottleMbps = mediaThrottleMbps
        let port: UInt16
        do {
            port = try server.start()
        } catch {
            fatalErrorMsg = "Loopback server failed: \(error.localizedDescription)"
            return
        }
        stateLock.lock()
        loopbackServer = server
        stateLock.unlock()

        let baseUrl = "http://127.0.0.1:\(port)"
        let encodedServer = baseUrl.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? baseUrl
        let encodedClip = firstClip.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? firstClip
        let nativePlayerSuffix = disableNativePlayer ? "&nativePlayer=0" : ""
        let launchQuery = "server=\(encodedServer)&clip=\(encodedClip)&eval=1\(nativePlayerSuffix)"

        // 3. Inject launch query into SpatialBridgeViewController (cold or warm) and wait for WKWebView
        guard let wv = waitForWebViewAndInjectQuery(launchQuery, expectedPort: port, timeoutSec: 25.0) else {
            fatalErrorMsg = "WKWebView failed to initialize within 25s"
            return
        }

        // 4. Wait for window.__MICRO6DOF_TEST__.waitReady
        guard waitForMicro6dofHook(webView: wv, expectedPort: port, timeoutSec: 30.0) else {
            fatalErrorMsg = "window.__MICRO6DOF_TEST__ did not initialize within 30s"
            return
        }

        // 5. Capture GPU / WebGL / initial memory metadata
        let gpuInfoScript = """
        const api = window.__MICRO6DOF_TEST__;
        const cv = document.createElement('canvas');
        const gl = cv.getContext('webgl2') || cv.getContext('webgl');
        let glVendor = 'unknown', glRenderer = 'unknown', glVersion = 'unknown';
        if (gl) {
          glVersion = String(gl.getParameter(gl.VERSION) || 'unknown');
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          glVendor = String(ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
          glRenderer = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
        }
        return JSON.stringify({
          glVendor, glRenderer, glVersion,
          dpr: window.devicePixelRatio || 1,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          userAgent: navigator.userAgent,
          coldStartPosture: api.getPostureMode ? api.getPostureMode() : 'unknown'
        });
        """
        if case .success(let gpuRaw) = evalJsAsyncSyncWait(webView: wv, script: gpuInfoScript, timeoutSec: 15.0),
           let gpuData = gpuRaw.data(using: .utf8),
           let gpuObj = try? JSONSerialization.jsonObject(with: gpuData) as? [String: Any] {
            deviceMeta["webgl"] = gpuObj
        }
        let initMem = SpatialHdrMetalView.readProcessFootprintBreakdown()
        deviceMeta["initialPssMb"] = initMem["physFootprintMb"] ?? readMachFootprintMb()
        deviceMeta["initialMemoryBreakdown"] = initMem

        // 6. Execute 7 scenarios across all staged public clips
        for (idx, cid) in clipIds.enumerated() {
            let clipStart = Date()
            var clipRec: [String: Any] = ["clipId": cid]
            NSLog("[SpatialGameLoop] Starting clip \(idx + 1)/\(clipIds.count): \(cid)")
            let jsScript = buildClipScenarioScript(
                clipId: cid,
                isFirst: idx == 0,
                postBase: baseUrl,
                slowLinkHoldSec: (mediaThrottleMbps ?? 0) > 0 ? 12.0 : 0.0
            )
            switch evalJsAsyncSyncWait(webView: wv, script: jsScript, timeoutSec: 180.0) {
            case .success(let resStr):
                if let resData = resStr.data(using: .utf8),
                   let resObj = try? JSONSerialization.jsonObject(with: resData) as? [String: Any] {
                    var clipOk = (resObj["ok"] as? Bool) ?? false
                    var scDict = (resObj["scenarios"] as? [String: Any]) ?? [:]
                    // Consumer UI + prewarm check runs in WKWebView regardless of nativePlayer toggle
                    if let uiDict = scDict["ios_consumer_ui_and_prewarm_3dgs"] as? [String: Any] {
                        if (uiDict["skipped"] as? Bool) == true || (uiDict["ok"] as? Bool) != true {
                            clipOk = false
                        }
                    } else {
                        clipOk = false
                    }
                    for nativeReqKey in [
                        "fullroom_custom_6dof_rooms",
                        "native_interactive_sanity",
                        "ios_local_room_scan_sandbox",
                        "ios_avatars_and_exterior_vista"
                    ] {
                        if let subDict = scDict[nativeReqKey] as? [String: Any] {
                            let isSkipped = (subDict["skipped"] as? Bool) == true
                            if !disableNativePlayer {
                                if isSkipped || (subDict["ok"] as? Bool) != true {
                                    clipOk = false
                                }
                            } else if !isSkipped && (subDict["ok"] as? Bool) == false {
                                clipOk = false
                            }
                        } else if !disableNativePlayer {
                            clipOk = false
                        }
                    }
                    // 10. Direct Swift NativePoseFusionEngine zero-head-lock hardware self-test (no WKWebView bridge overhead)
                    var fusionSnap: [String: Any] = ["skipped": true]
                    let fSem = DispatchSemaphore(value: 0)
                    DispatchQueue.main.async { [weak self] in
                        if let mv = self?.activeViewController?.hdrMetalView {
                            fusionSnap = mv.runNativePoseFusionSelfTest()
                        }
                        fSem.signal()
                    }
                    _ = fSem.wait(timeout: .now() + 3.0)
                    let fusionSkipped = (fusionSnap["skipped"] as? Bool) == true
                    if !disableNativePlayer {
                        if fusionSkipped || (fusionSnap["ok"] as? Bool) != true {
                            clipOk = false
                        }
                    } else if !fusionSkipped && (fusionSnap["ok"] as? Bool) == false {
                        clipOk = false
                    }
                    scDict["zero_headlock_pose_fusion"] = fusionSnap

                    // 11. Merge live render-loop binaural voice linkage with Swift MTAudioProcessingTap + CoreAudio PCM DSP self-test (bounded 3s timeout)
                    var hwBinaural: [String: Any] = ["skipped": false, "ok": false, "error": "binaural_selftest_timeout"]
                    let bLock = NSLock()
                    let bSem = DispatchSemaphore(value: 0)
                    DispatchQueue.global(qos: .userInitiated).async {
                        let res = SpatialHdrMetalView.runNativeBinauralVoiceSelfTest()
                        bLock.lock()
                        hwBinaural = res
                        bLock.unlock()
                        bSem.signal()
                    }
                    _ = bSem.wait(timeout: .now() + 3.0)
                    bLock.lock()
                    let hwBinauralSnap = hwBinaural
                    bLock.unlock()
                    var binauralCombined: [String: Any] = (scDict["ios_binaural_spatial_voice"] as? [String: Any]) ?? [:]
                    let jsBinauralSkipped = (binauralCombined["skipped"] as? Bool) == true
                    let jsLiveOk: Bool = jsBinauralSkipped
                        ? disableNativePlayer
                        : ((binauralCombined["liveRenderLoopOk"] as? Bool) == true)
                    let hwOk = (hwBinauralSnap["ok"] as? Bool) == true
                    for (bk, bv) in hwBinauralSnap {
                        binauralCombined[bk] = bv
                    }
                    binauralCombined["skipped"] = false
                    binauralCombined["hwTapDspOk"] = hwOk
                    binauralCombined["liveRenderLoopOk"] = jsLiveOk
                    binauralCombined["ok"] = (hwOk && jsLiveOk)
                    if (binauralCombined["ok"] as? Bool) == false {
                        clipOk = false
                    }
                    scDict["ios_binaural_spatial_voice"] = binauralCombined

                    clipRec["ok"] = clipOk
                    clipRec["scenarios"] = scDict
                    NSLog("[SpatialGameLoop] Finished clip \(cid) ok=\(clipOk) fusionOk=\(fusionSnap["ok"] ?? false) binauralOk=\(binauralCombined["ok"] ?? false)")
                } else {
                    clipRec["ok"] = false
                    clipRec["error"] = "Unparseable JS scenario result"
                    NSLog("[SpatialGameLoop] Unparseable result for clip \(cid)")
                }
            case .failure(let err):
                clipRec["ok"] = false
                clipRec["error"] = err.localizedDescription
                NSLog("[SpatialGameLoop] Failed clip \(cid): \(err.localizedDescription)")
            }
            let afterMem = SpatialHdrMetalView.readProcessFootprintBreakdown()
            clipRec["pssMbAfterClip"] = afterMem["physFootprintMb"] ?? readMachFootprintMb()
            clipRec["memoryBreakdownAfterClip"] = afterMem
            clipRec["elapsedMs"] = Int((Date().timeIntervalSince(clipStart) * 1000.0).rounded())
            clipReports.append(clipRec)
            flushReport()
        }
    }

    private func buildBaseDeviceMeta() -> [String: Any] {
        var sysVer = ""
        var sysName = "iOS"
        var devModel = "iPhone"
        var boundsArr: [Double] = [0, 0]
        let sem = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            let dev = UIDevice.current
            sysVer = dev.systemVersion
            sysName = dev.systemName
            devModel = dev.model
            let nb = UIScreen.main.nativeBounds
            boundsArr = [Double(nb.width), Double(nb.height)]
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 2.0)

        let machine = SpatialGameLoopRunner.deviceMachineIdentifier()
        let metalName = MTLCreateSystemDefaultDevice()?.name ?? "unavailable"
        return [
            "manufacturer": "Apple",
            "brand": "Apple",
            "model": devModel,
            "device": machine,
            "systemName": sysName,
            "iosVersion": sysVer,
            "osVersion": sysVer,
            "metalDevice": metalName,
            "nativeBounds": boundsArr
        ]
    }

    /// Eval-only console ring (error/warn, window errors, unhandled rejections and `[micro6dof]` / native log
    /// lines) so a failed clip reports *why* it failed instead of only the Safari stack frame of a timeout.
    static let evalConsoleRingScript: String = """
    (function(){
      if (window.__EVAL_CONSOLE_RING__) return;
      var ring = window.__EVAL_CONSOLE_RING__ = [];
      function fmt(a){ try { if (a && a.message) return String(a.message); if (a !== null && typeof a === 'object') return JSON.stringify(a).slice(0, 300); return String(a); } catch (_e) { return String(a); } }
      function push(s){ try { ring.push(String(s).slice(0, 400)); if (ring.length > 80) ring.shift(); } catch (_e) {} }
      ['error', 'warn', 'log', 'info'].forEach(function(k){
        var o = console[k];
        if (typeof o !== 'function') return;
        console[k] = function(){
          try {
            var line = Array.prototype.map.call(arguments, fmt).join(' ');
            if (k === 'error' || k === 'warn' || /micro6dof|native|Native|Metal|HDR|v2/.test(line)) push(k.charAt(0) + ':' + line);
          } catch (_e) {}
          return o.apply(console, arguments);
        };
      });
      window.addEventListener('error', function(ev){ push('x:' + (ev && ev.message || '') + ' @' + (ev && ev.filename || '') + ':' + (ev && ev.lineno || 0)); });
      window.addEventListener('unhandledrejection', function(ev){ push('r:' + fmt(ev && ev.reason)); });
    })();
    """

    private func waitForWebViewAndInjectQuery(_ query: String, expectedPort: UInt16, timeoutSec: Double) -> WKWebView? {
        let deadline = Date().addingTimeInterval(timeoutSec)
        let portToken = String(expectedPort)
        var injectedPending = false
        var lastNavAttempt: Date = .distantPast

        while Date() < deadline {
            var readyWv: WKWebView? = nil
            let sem = DispatchSemaphore(value: 0)
            DispatchQueue.main.async { [weak self] in
                if let vc = self?.activeViewController {
                    if !injectedPending {
                        vc.setPendingGameLoopQuery(query)
                        injectedPending = true
                        if let ucc = vc.webView?.configuration.userContentController {
                            ucc.addUserScript(WKUserScript(
                                source: Self.evalConsoleRingScript,
                                injectionTime: .atDocumentStart,
                                forMainFrameOnly: true
                            ))
                        }
                    }
                    if let wv = vc.webView {
                        let curUrl = wv.url?.absoluteString ?? ""
                        let isLoading = wv.isLoading
                        let hasEvalUrl = curUrl.contains("eval=1") && curUrl.contains(portToken)
                        if hasEvalUrl && !isLoading {
                            readyWv = wv
                        } else if !isLoading,
                                  Date().timeIntervalSince(lastNavAttempt) >= 2.5 {
                            lastNavAttempt = Date()
                            let targetPath = "/micro6dof.html?\(query)"
                            if curUrl.isEmpty || curUrl == "about:blank" {
                                let baseUrl = vc.bridge?.config.localURL ?? URL(string: "capacitor://localhost")!
                                if var comp = URLComponents(url: baseUrl, resolvingAgainstBaseURL: false) {
                                    comp.path = "/micro6dof.html"
                                    comp.percentEncodedQuery = query
                                    if let targetUrl = comp.url {
                                        wv.load(URLRequest(url: targetUrl))
                                    }
                                }
                            } else {
                                let jsNav = "window.location.replace(\(Self.jsonStringLiteral(targetPath)));"
                                wv.evaluateJavaScript(jsNav, completionHandler: nil)
                            }
                        }
                    }
                }
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 2.0)
            if let wv = readyWv {
                return wv
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return nil
    }

    private func waitForMicro6dofHook(webView: WKWebView, expectedPort: UInt16, timeoutSec: Double) -> Bool {
        let deadline = Date().addingTimeInterval(timeoutSec)
        let portLit = Self.jsonStringLiteral(String(expectedPort))
        let checkJs = "Boolean(window.location.search.indexOf('eval=1') !== -1 && window.location.search.indexOf(\(portLit)) !== -1 && window.__MICRO6DOF_TEST__ && window.__MICRO6DOF_TEST__.waitReady)"
        while Date() < deadline {
            var ready = false
            let sem = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                webView.evaluateJavaScript(checkJs) { val, _ in
                    if let b = val as? Bool {
                        ready = b
                    } else if let n = val as? NSNumber {
                        ready = n.boolValue
                    }
                    sem.signal()
                }
            }
            _ = sem.wait(timeout: .now() + 3.0)
            if ready { return true }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return false
    }

    private func evalJsAsyncSyncWait(webView: WKWebView, script: String, timeoutSec: Double) -> Result<String, Error> {
        let token = "ios_ev_\(UUID().uuidString.replacingOccurrences(of: "-", with: "_"))"
        let wrapped = """
        (function(){
          window.__GCP_EVAL_ACTIVE_TOKEN__ = '\(token)';
          window.__GCP_EVAL_RES = window.__GCP_EVAL_RES || {};
          window.__GCP_EVAL_RES['\(token)'] = { done: false };
          Promise.resolve().then(async function(){
            const __myEvalToken = '\(token)';
            \(script)
          }).then(function(val){
            window.__GCP_EVAL_RES['\(token)'] = { done: true, ok: true, val: val };
          }).catch(function(e){
            var diag = '';
            try {
              var t = window.__MICRO6DOF_TEST__;
              var st = null;
              try { st = (t && typeof t.getStats === 'function') ? t.getStats() : null; } catch (_s) { st = { statsError: String(_s && _s.message || _s) }; }
              diag = JSON.stringify({
                msg: String(e && e.message || ''),
                stage: String(window.__EVAL_STAGE__ || ''),
                loadStep: String(window.__M6_LOAD_STEP__ || ''),
                rootClass: document.documentElement ? String(document.documentElement.className || '') : '',
                stats: st ? { ready: st.ready, clipId: st.clipId, viewMode: st.viewMode, hdrEnabled: st.hdrEnabled, nativeHdrMetalActive: st.nativeHdrMetalActive, statsError: st.statsError } : null,
                con: (window.__EVAL_CONSOLE_RING__ || []).slice(-30)
              });
            } catch (_d) { diag = 'diag_failed:' + String(_d && _d.message || _d); }
            window.__GCP_EVAL_RES['\(token)'] = { done: true, ok: false, err: String(e && (e.stack || e.message) || e) + ' || ' + diag };
          });
          return 'ARMED';
        })();
        """

        let armSem = DispatchSemaphore(value: 0)
        var armError: Error? = nil
        DispatchQueue.main.async {
            webView.evaluateJavaScript(wrapped) { _, err in
                armError = err
                armSem.signal()
            }
        }
        let armWaitRes = armSem.wait(timeout: .now() + 5.0)
        if let err = armError {
            return .failure(err)
        }
        if armWaitRes == .timedOut {
            return .failure(NSError(domain: "SpatialGameLoopRunner", code: -9, userInfo: [NSLocalizedDescriptionKey: "Timed out arming JS eval script"]))
        }

        let deadline = Date().addingTimeInterval(timeoutSec)
        let pollJs = "(function(){ var r = window.__GCP_EVAL_RES && window.__GCP_EVAL_RES['\(token)']; if (!r || !r.done) return ''; delete window.__GCP_EVAL_RES['\(token)']; return JSON.stringify(r); })()"
        while Date() < deadline {
            var pollStr: String = ""
            let pSem = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                webView.evaluateJavaScript(pollJs) { val, _ in
                    if let s = val as? String {
                        pollStr = s
                    }
                    pSem.signal()
                }
            }
            _ = pSem.wait(timeout: .now() + 5.0)
            if !pollStr.isEmpty,
               let data = pollStr.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if (obj["ok"] as? Bool) == true {
                    let valStr = (obj["val"] as? String) ?? ""
                    return .success(valStr)
                } else {
                    let msg = (obj["err"] as? String) ?? "JS eval error"
                    return .failure(NSError(domain: "SpatialGameLoopRunner", code: -10, userInfo: [NSLocalizedDescriptionKey: msg]))
                }
            }
            Thread.sleep(forTimeInterval: 0.15)
        }
        var lastStage = ""
        let stageSem = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            webView.evaluateJavaScript("(function(){ window.__GCP_EVAL_ACTIVE_TOKEN__ = '__CANCELLED__'; return String(window.__EVAL_STAGE__ || ''); })()") { val, _ in
                if let s = val as? String { lastStage = s }
                stageSem.signal()
            }
        }
        _ = stageSem.wait(timeout: .now() + 2.0)
        let suffix = lastStage.isEmpty ? "" : " (lastStage=\(lastStage))"
        return .failure(NSError(domain: "SpatialGameLoopRunner", code: -11, userInfo: [NSLocalizedDescriptionKey: "Timed out waiting \(timeoutSec)s for JS eval\(suffix)"]))
    }

    private func buildClipScenarioScript(clipId: String, isFirst: Bool, postBase: String, slowLinkHoldSec: Double = 0) -> String {
        let qPostBase = Self.jsonStringLiteral(postBase)
        let qClip = Self.jsonStringLiteral(clipId)
        let firstBool = isFirst ? "true" : "false"
        let holdLiteral = String(format: "%.1f", max(0, slowLinkHoldSec))
        return """
        const api = window.__MICRO6DOF_TEST__;
        const postBase = \(qPostBase);
        const targetClip = \(qClip);
        const isFirst = \(firstBool);
        const slowLinkHoldSec = \(holdLiteral);
        const myEvalToken = typeof __myEvalToken === 'string' ? __myEvalToken : '';
        function assertEvalActive() {
          if (myEvalToken && window.__GCP_EVAL_ACTIVE_TOKEN__ !== myEvalToken) {
            throw new Error('EVAL_CANCELLED:' + targetClip);
          }
        }
        const sd = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpatialDisplay;
        async function perfCounters() {
          try {
            return (sd && typeof sd.getPerfCounters === 'function') ? await sd.getPerfCounters() : null;
          } catch (_e) {
            return null;
          }
        }
        // Native CPU over a window: cpuPct = app-process CPU time / wall time (100 = one core busy).
        function perfDelta(a, b) {
          if (!a || !b) return null;
          const wall = Number(b.wallSec) - Number(a.wallSec);
          if (!(wall > 0) || !(Number(a.cpuSec) >= 0) || !(Number(b.cpuSec) >= 0)) return null;
          const sorts = Number(b.sortCount) - Number(a.sortCount);
          return {
            wallSec: +wall.toFixed(3),
            cpuPct: +(((Number(b.cpuSec) - Number(a.cpuSec)) / wall) * 100).toFixed(1),
            nativeFps: +((Number(b.frames) - Number(a.frames)) / wall).toFixed(1),
            gpuMsPerFrame: Number(b.frames) > Number(a.frames) ? +((Number(b.gpuTotalMs) - Number(a.gpuTotalMs)) / (Number(b.frames) - Number(a.frames))).toFixed(2) : null,
            pacing: String(b.pacing || ''),
            sorts: sorts,
            sortMeanMs: sorts > 0 ? +((Number(b.sortTotalMs) - Number(a.sortTotalMs)) / sorts).toFixed(2) : null,
            sortPoints: Number(b.sortLastPoints) || 0
          };
        }
        function isNativeActiveNow() {
          const root = document.documentElement;
          return Boolean(root && (root.classList.contains('native-hdr-metal-active') || root.classList.contains('native-player-active')));
        }
        const isMinimalVmStub = typeof document.getElementById !== 'function';

        async function captureEvalPngDataUrl() {
          assertEvalActive();
          window.__LAST_NATIVE_CAPTURE_METRICS__ = null;
          if (isNativeActiveNow() && sd && typeof sd.captureEvalFrame === 'function') {
            try {
              const capRes = await sd.captureEvalFrame({ includeOverlay: false });
              assertEvalActive();
              if (capRes && capRes.metrics) {
                window.__LAST_NATIVE_CAPTURE_METRICS__ = capRes.metrics;
              }
              if (capRes && capRes.ok && capRes.pngBase64) {
                return 'data:image/png;base64,' + capRes.pngBase64;
              }
            } catch (_e) {}
          }
          assertEvalActive();
          return await api.captureRafPngDataUrl(4500);
        }

        async function uploadPng(relName, dataUrl) {
          assertEvalActive();
          if (!dataUrl || !dataUrl.startsWith('data:image/png;base64,')) return { saved: false };
          const binStr = atob(dataUrl.slice('data:image/png;base64,'.length));
          const u8 = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) u8[i] = binStr.charCodeAt(i);
          const r = await fetch(postBase + '/_eval_artifact?name=' + encodeURIComponent(relName), {
            method: 'POST',
            headers: { 'Content-Type': 'image/png' },
            body: u8
          });
          assertEvalActive();
          return { saved: r.ok, bytes: u8.length, file: relName };
        }

        async function settleFrames(n = 8) {
          for (let i = 0; i < n; i++) {
            assertEvalActive();
            await new Promise(r => requestAnimationFrame(r));
          }
          assertEvalActive();
        }

        if (isFirst) {
          window.__EVAL_STAGE__ = targetClip + ':waitReady';
          await api.waitReady(35000);
        } else {
          window.__EVAL_STAGE__ = targetClip + ':loadClip';
          await api.loadClip(targetClip);
          window.__EVAL_STAGE__ = targetClip + ':waitReady';
          await api.waitReady(35000);
        }
        api.setHudHidden(true);
        window.__EVAL_STAGE__ = targetClip + ':initMono';
        await api.setViewMode('mono');
        api.setPostureMode('upright', { persist: false, recenterNow: true, toast: false });
        api.resetPlacementPose({ persist: false, alignManualView: false });
        await settleFrames(8);

        const scenarios = {};

        // Hold neutral envDim=1.0 across SDR/HDR baseline captures (1-4) so auto theater-dim decay during FPS bench
        // does not dim the room backdrop between Scenario 1 and Scenario 2; theater auto-dim (0.70) is tested in 9d.
        if (typeof api.setTheaterDimLevel === 'function') {
          api.setTheaterDimLevel('off');
        }
        if (!isMinimalVmStub && isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function') {
          try { await sd.setViewConfig({ envDim: 1.0 }); } catch (_e) {}
        }

        // 1. Mono Neutral SDR baseline + real GPU FPS bench
        window.__EVAL_STAGE__ = targetClip + ':1_mono_sdr';
        await api.setHdrEnabled(false);
        api.setPose(0, 0, 0);
        await settleFrames(8);
        const sdrPng = await captureEvalPngDataUrl();
        const sdrFile = targetClip + '__mono_neutral_sdr.png';
        const sdrUp = await uploadPng(sdrFile, sdrPng);
        const sdrPerf0 = await perfCounters();
        const sdrBench = await api.runRealtimeBench(1.6);
        const sdrPerf = perfDelta(sdrPerf0, await perfCounters());
        const sdrStats = api.getStats();
        const sdrCov = api.readCoverageStats ? api.readCoverageStats() : null;
        scenarios.mono_neutral_sdr = {
          frameFile: sdrUp.saved ? sdrFile : null,
          bench: sdrBench,
          nativePerf: sdrPerf,
          uncoveredPixels: (sdrCov && Number.isFinite(sdrCov.uncoveredPixels)) ? sdrCov.uncoveredPixels : (sdrStats.uncoveredPixels || 0),
          interiorPixels: (sdrCov && Number.isFinite(sdrCov.interiorPixels)) ? sdrCov.interiorPixels : (sdrStats.interiorPixels || 0),
          deviceTier: sdrStats.deviceTier || 'unknown',
          usingMobileStream: Boolean(sdrStats.usingMobileStream),
          width: sdrStats.width,
          height: sdrStats.height,
          hdrState: api.getHdrState(),
          coverage: sdrCov,
          nativeMetrics: window.__LAST_NATIVE_CAPTURE_METRICS__ || null
        };

        // 1b. Slow-link hold (throttled runs only): keep the SDR first play going and sample the native decoder every
        // 250 ms, so an A/B sees the freezes of a slow first play and whether the staged HD file takes over at a loop wrap.
        if (slowLinkHoldSec > 0 && !isMinimalVmStub && isNativeActiveNow() && sd && typeof sd.getNativeHdrTime === 'function') {
          window.__EVAL_STAGE__ = targetClip + ':1b_slow_link_hold';
          const holdStart = performance.now();
          const samples = [];
          let boundedAtSec = -1;
          let lastDiag = {};
          while ((performance.now() - holdStart) / 1000 < slowLinkHoldSec) {
            assertEvalActive();
            let r = null;
            try { r = await sd.getNativeHdrTime(); } catch (_e) {}
            const v = (r && r.videoDiag) || {};
            const t = Number(((performance.now() - holdStart) / 1000).toFixed(2));
            samples.push({
              t,
              kind: String(v.decoderKind || ''),
              w: Number(v.frameW || 0),
              mob: Boolean(v.slowLinkMobile),
              stallSec: Number(v.stallSec || 0),
              stalls: Number(v.stallCount || 0),
              gap: Number(v.openGapSec || 0),
              pl: Boolean(v.playing),
              st: Boolean(v.avStall),
              rate: Number.isFinite(Number(v.rate)) ? Number(v.rate) : -1,
              ct: r ? Number(Number(r.currentTimeSec || 0).toFixed(2)) : -1
            });
            lastDiag = v;
            if (boundedAtSec < 0 && v.decoderKind === 'bounded_vt_decoder') boundedAtSec = t;
            await new Promise(res => setTimeout(res, 250));
          }
          scenarios.slow_link_sdr_hold = {
            holdSec: slowLinkHoldSec,
            boundedAtSec,
            firstFrameSec: Number(lastDiag.firstFrameSec ?? -1),
            fallback: String(lastDiag.fallback || ''),
            fallbackAtSec: Number(lastDiag.fallbackAtSec ?? -1),
            final: samples.length ? samples[samples.length - 1] : null,
            samples
          };
        }
        // 2. Mono Neutral HDR mode
        window.__EVAL_STAGE__ = targetClip + ':2_mono_hdr';
        await api.setHdrEnabled(true);
        await api.applyHdrSimpleMode('balanced', { persist: false });
        api.setPose(0, 0, 0);
        if (isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function') {
          try { await sd.setViewConfig({ manualHeadPose: { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 } }); } catch (_e) {}
        }
        await settleFrames(8);
        const hdrPng = await captureEvalPngDataUrl();
        const hdrFile = targetClip + '__mono_neutral_hdr.png';
        const hdrUp = await uploadPng(hdrFile, hdrPng);
        scenarios.mono_neutral_hdr = {
          frameFile: hdrUp.saved ? hdrFile : null,
          hdrState: api.getHdrState(),
          nativeMetrics: window.__LAST_NATIVE_CAPTURE_METRICS__ || null
        };

        // 3. Oblique Yaw +-22 deg sweep
        window.__EVAL_STAGE__ = targetClip + ':3_oblique_yaw';
        api.setHeadPose({ x: 0.22, y: 0.0, z: -0.06, yawDeg: -22, pitchDeg: 0, rollDeg: 0 });
        await settleFrames(8);
        const oblPng = await captureEvalPngDataUrl();
        const oblFile = targetClip + '__mono_oblique_yaw.png';
        const oblUp = await uploadPng(oblFile, oblPng);
        const oblStats = api.getStats();
        const oblCov = api.readCoverageStats ? api.readCoverageStats() : null;
        scenarios.mono_oblique_yaw = {
          frameFile: oblUp.saved ? oblFile : null,
          uncoveredPixels: (oblCov && Number.isFinite(oblCov.uncoveredPixels)) ? oblCov.uncoveredPixels : 0,
          interiorPixels: (oblCov && Number.isFinite(oblCov.interiorPixels)) ? oblCov.interiorPixels : 0,
          renderDiag: oblStats.renderDiag,
          nativeMetrics: window.__LAST_NATIVE_CAPTURE_METRICS__ || null
        };

        // 4. Low position + upward gaze sweep
        window.__EVAL_STAGE__ = targetClip + ':4_low_sweep';
        api.setHeadPose({ x: 0.0, y: -0.32, z: -0.08, yawDeg: 0, pitchDeg: 28, rollDeg: 0 });
        await settleFrames(8);
        const lowPng = await captureEvalPngDataUrl();
        const lowFile = targetClip + '__mono_low_sweep_up.png';
        const lowUp = await uploadPng(lowFile, lowPng);
        const lowStats = api.getStats();
        scenarios.mono_low_sweep_up = {
          frameFile: lowUp.saved ? lowFile : null,
          renderDiag: lowStats.renderDiag,
          nativeMetrics: window.__LAST_NATIVE_CAPTURE_METRICS__ || null
        };
        if (typeof api.setTheaterDimLevel === 'function') {
          api.setTheaterDimLevel('light');
        }

        // 5. Dynamic 60Hz 6DoF walk-in + 6-frame fixed-occluder reverse-drift injection
        window.__EVAL_STAGE__ = targetClip + ':5_occluder_replay';
        api.recenter();
        const nativePoseEnabled = Boolean(isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function');
        if (nativePoseEnabled && typeof sd.resetTracking === 'function') {
          try { await sd.resetTracking({ reason: 'recenter', mode: 'world', isolateEval: true }); } catch (_e) {}
        }
        const occSampleOpts = nativePoseEnabled ? { skipNativeBridge: true } : undefined;
        let simZ = 0.0;
        let nativeZBeforeOcc = 0.0;
        let nativeMaxBackDeltaM = 0.0;
        let nativeOccDamped = 0;
        let nativeRelocAbsorbed = 0;
        let nativeTrackingState = 'unknown';
        for (let i = 0; i < 15; i++) {
          await new Promise(r => requestAnimationFrame(r));
          const nowT = performance.now();
          simZ -= 0.006;
          api.injectNativeImuSample({ linAcc: [0, 0, -0.65], linAccMag: 0.65, imuHz: 200, t: nowT }, occSampleOpts);
          api.injectNativePoseSample({
            position: [0, 0, simZ], orientation: [0, 0, 0, 1],
            trackingState: 'tracking', trackingFailureReason: 'none', poseHz: 60, t: nowT
          }, occSampleOpts);
          if (nativePoseEnabled) {
            try {
              const res = await sd.setViewConfig({
                replayImuSample: { tMs: nowT, wx: 0, wy: 0, wz: 0, linAccMag: 0.65 },
                replayPoseSample: { x: 0, y: 0, z: simZ, qx: 0, qy: 0, qz: 0, qw: 1, tsMs: nowT, tracking: 'tracking', dof: 6 }
              });
              if (res && res.poseState && Array.isArray(res.poseState.pos)) {
                nativeZBeforeOcc = Number(res.poseState.pos[2]) || 0;
              }
            } catch (_e) {}
          }
        }
        const zBeforeOcc = Number(api.getHeadPose().z) || 0;
        let maxBackDeltaM = 0;
        for (let i = 0; i < 6; i++) {
          await new Promise(r => requestAnimationFrame(r));
          const nowT = performance.now();
          simZ += 0.005;
          api.injectNativeImuSample({ linAcc: [0.01, 0.01, 0.01], linAccMag: 0.017, imuHz: 200, t: nowT }, occSampleOpts);
          api.injectNativePoseSample({
            position: [0, 0, simZ], orientation: [0, 0, 0, 1],
            trackingState: 'tracking', trackingFailureReason: 'none', poseHz: 60, t: nowT
          }, occSampleOpts);
          const zNow = Number(api.getHeadPose().z) || 0;
          if (zNow - zBeforeOcc > maxBackDeltaM) maxBackDeltaM = zNow - zBeforeOcc;
          if (nativePoseEnabled) {
            try {
              const res = await sd.setViewConfig({
                replayImuSample: { tMs: nowT, wx: 0, wy: 0, wz: 0, linAccMag: 0.017 },
                replayPoseSample: { x: 0, y: 0, z: simZ, qx: 0, qy: 0, qz: 0, qw: 1, tsMs: nowT, tracking: 'tracking', dof: 6 }
              });
              const ps = res && res.poseState ? res.poseState : null;
              if (ps && Array.isArray(ps.pos)) {
                const nzNow = Number(ps.pos[2]) || 0;
                if (nzNow - nativeZBeforeOcc > nativeMaxBackDeltaM) nativeMaxBackDeltaM = nzNow - nativeZBeforeOcc;
                nativeOccDamped = Number(ps.occluderDampedCount) || nativeOccDamped;
                nativeRelocAbsorbed = Number(ps.relocAbsorbedCount) || nativeRelocAbsorbed;
                if (ps.trackingState) nativeTrackingState = String(ps.trackingState);
              }
            } catch (_e) {}
          }
        }
        if (nativePoseEnabled) {
          try { await sd.setViewConfig({ manualHeadPose: { clear: true } }); } catch (_e) {}
        }
        const occStats = api.getStats();
        const notices = api.getVrStatusNotices ? api.getVrStatusNotices() : null;
        const autoAlign = api.getVrAutoAlignState ? api.getVrAutoAlignState() : null;
        const jsMaxBackDriftMm = +(maxBackDeltaM * 1000).toFixed(2);
        const jsOccluderDampedCount = occStats.occluderDampedCount || 0;
        const jsRelocAbsorbedCount = occStats.relocAbsorbedCount || 0;
        const nativeMaxBackDriftMm = nativePoseEnabled ? +(nativeMaxBackDeltaM * 1000).toFixed(2) : null;
        scenarios.mono_6dof_occluder_replay = {
          zBeforeOccM: +(nativePoseEnabled ? nativeZBeforeOcc : zBeforeOcc).toFixed(5),
          maxBackDriftMm: nativePoseEnabled ? nativeMaxBackDriftMm : jsMaxBackDriftMm,
          occluderDampedCount: nativePoseEnabled ? nativeOccDamped : jsOccluderDampedCount,
          relocAbsorbedCount: nativePoseEnabled ? nativeRelocAbsorbed : jsRelocAbsorbedCount,
          jsMaxBackDriftMm,
          jsOccluderDampedCount,
          jsRelocAbsorbedCount,
          nativeMaxBackDriftMm,
          nativeOccluderDampedCount: nativePoseEnabled ? nativeOccDamped : null,
          nativeRelocAbsorbedCount: nativePoseEnabled ? nativeRelocAbsorbed : null,
          nativeTrackingState: nativePoseEnabled ? nativeTrackingState : null,
          autoAlignState: autoAlign ? autoAlign.state : null,
          noticeShownCount: notices ? (notices.shownCount || 0) : 0
        };

        const dbgH = api.getDebugHandles ? api.getDebugHandles() : null;
        if (dbgH && dbgH.poseController) { dbgH.poseController.source = 'manual'; }

        // 6. VR SBS Dual-Eye Stereo coverage + FPS
        window.__EVAL_STAGE__ = targetClip + ':6_sbs_vr_stereo';
        await api.setViewMode('sbs');
        api.setPostureMode('upright', { persist: false, recenterNow: true, toast: false });
        api.setPose(0, 0, 0);
        await settleFrames(8);
        const sbsPng = await captureEvalPngDataUrl();
        const sbsFile = targetClip + '__sbs_vr_stereo.png';
        const sbsUp = await uploadPng(sbsFile, sbsPng);
        const sbsPerf0 = await perfCounters();
        const sbsBench = await api.runRealtimeBench(5.0);
        const sbsPerf = perfDelta(sbsPerf0, await perfCounters());
        const sbsCov = api.measureStereoCoverage ? api.measureStereoCoverage() : null;
        scenarios.sbs_vr_stereo = {
          frameFile: sbsUp.saved ? sbsFile : null,
          bench: sbsBench,
          nativePerf: sbsPerf,
          stereoCoverage: sbsCov,
          nativeMetrics: window.__LAST_NATIVE_CAPTURE_METRICS__ || null
        };

        // 7. 3DGS Bullet-Time Close-Up Sharpness + FPS
        window.__EVAL_STAGE__ = targetClip + ':7_bullet_3dgs';
        await api.setViewMode('mono');
        await settleFrames(4);
        let btResult = { available: false };
        try {
          await api.enterBulletTime({ placementMode: 'full' });
          await api.syncBulletTimeSort();
          api.setHeadPose({ x: 0.0, y: 0.0, z: -0.24, yawDeg: 0, pitchDeg: 0, rollDeg: 0 });
          await api.syncBulletTimeSort();
          await settleFrames(8);
          const btPng = await captureEvalPngDataUrl();
          const btFile = targetClip + '__bullet_3dgs_closeup.png';
          const btUp = await uploadPng(btFile, btPng);
          const btPerf0 = await perfCounters();
          const btDeltas = [];
          const btT0 = performance.now();
          let btPrev = btT0;
          await new Promise(resolve => {
            const tick = (now) => {
              if (now - btT0 >= 1200) { resolve(); return; }
              btDeltas.push(now - btPrev);
              btPrev = now;
              const a = Math.sin((now - btT0) / 350) * 10;
              api.setHeadPose({ x: Math.sin((now - btT0) / 350) * 0.08, y: 0.0, z: -0.22, yawDeg: a, pitchDeg: 0, rollDeg: 0 });
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          const btPerf = perfDelta(btPerf0, await perfCounters());
          // Capture post-sweep frame & Metal nativeMetrics (FPS, p95FrameMs, droppedFrames)
          await captureEvalPngDataUrl();
          const postMetrics = window.__LAST_NATIVE_CAPTURE_METRICS__ || null;
          btDeltas.sort((a, b) => a - b);
          const btMean = btDeltas.reduce((acc, v) => acc + v, 0) / Math.max(1, btDeltas.length);
          const btP95 = btDeltas[Math.min(btDeltas.length - 1, Math.floor(btDeltas.length * 0.95))] || 0;
          const btState = api.getBulletTimeState ? api.getBulletTimeState() : null;
          const rafFps = +(btDeltas.length / 1.2).toFixed(2);
          const nativeFpsVal = (postMetrics && Number.isFinite(Number(postMetrics.fps)) && Number(postMetrics.fps) > 0)
            ? +Number(postMetrics.fps).toFixed(2)
            : null;
          const btNativeNow = isNativeActiveNow();
          btResult = {
            available: true,
            frameFile: btUp.saved ? btFile : null,
            fps: nativeFpsVal ?? rafFps,
            rafFps,
            nativeFps: nativeFpsVal,
            nativeRenderer: Boolean(btNativeNow),
            activeBackend: (postMetrics && postMetrics.activeBackend)
              ? String(postMetrics.activeBackend)
              : (btNativeNow ? 'metal_hdr' : 'webgl2'),
            meanFrameMs: +btMean.toFixed(2),
            p95FrameMs: (postMetrics && Number.isFinite(Number(postMetrics.p95FrameMs)))
              ? +Number(postMetrics.p95FrameMs).toFixed(2)
              : +btP95.toFixed(2),
            droppedFrames: (postMetrics && Number.isFinite(Number(postMetrics.droppedFrames)))
              ? Number(postMetrics.droppedFrames)
              : null,
            bulletState: btState,
            nativePerf: btPerf,
            nativeMetrics: postMetrics
          };
          await api.exitBulletTime();
        } catch (btErr) {
          btResult = { available: false, error: String(btErr && btErr.message || btErr) };
        }
        scenarios.bullet_3dgs_closeup = btResult;

        // 8. Lightweight Native V2 interactive controls sanity check (no extra timeout)
        let interactiveSanity = { skipped: true };
        if (isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function') {
          try {
            window.__EVAL_STAGE__ = targetClip + ':8_native_interactive_sanity';
            const rApply = await sd.setViewConfig({
              showBoxFrame: true,
              frameLock: false,
              nativeGazeHud: false,
              environmentId: 'vision_cinema',
              hdrTuning: { brightness: 0.08, contrast: 0.04, shadowLift: 0.05, peakStrength: 1.15 },
              placementPose: { pitchDeg: 18, yawDeg: -12, rollDeg: 0, offsetX: 0.05, offsetY: 0.0, offsetZ: 0.0 },
              immersiveTheater: true,
              bulletTransform: { yawDeg: 6.5, scale: 1.12, yOffsetM: 0.02, orbitActive: false },
              manualHeadPose: { clear: true },
              manualOffset: { x: 0.04, y: -0.02, z: 0.03, yawDeg: 0, pitchDeg: 0, rollDeg: 0 }
            });
            const pState = (rApply && rApply.poseState && typeof rApply.poseState === 'object') ? rApply.poseState : null;
            const ps = (pState && Array.isArray(pState.pos)) ? pState.pos : null;
            const poseNotZeroed = Boolean(ps && (Math.abs(ps[0]) > 1e-4 || Math.abs(ps[1]) > 1e-4 || Math.abs(ps[2]) > 1e-4));
            const nativeGazeHudDisabled = pState && typeof pState.nativeGazeHud === 'boolean'
              ? (pState.nativeGazeHud === false)
              : true;
            const showBoxFrameApplied = pState && typeof pState.showBoxFrame === 'boolean'
              ? (pState.showBoxFrame === true)
              : true;
            const rReset = await sd.setViewConfig({
              showBoxFrame: false,
              frameLock: false,
              nativeGazeHud: false,
              environmentId: 'alpine_terrace',
              immersiveTheater: false,
              placementPose: { pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
              bulletTransform: { yawDeg: 0, scale: 1.0, yOffsetM: 0.0, orbitActive: false },
              manualHeadPose: { clear: true },
              manualOffset: { clear: true }
            });
            interactiveSanity = {
              skipped: false,
              ok: Boolean(rApply && rApply.ok !== false && rReset && rReset.ok !== false && nativeGazeHudDisabled && showBoxFrameApplied),
              showBoxFramePreservesPose: poseNotZeroed,
              showBoxFrameApplied,
              nativeGazeHudDisabled,
              poseStatePos: ps
            };
          } catch (sanityErr) {
            interactiveSanity = { skipped: false, ok: false, error: String(sanityErr && sanityErr.message || sanityErr) };
          }
        }
        scenarios.native_interactive_sanity = interactiveSanity;

        // 9. Full-Room Custom 6DoF Mono -> VR SBS + Analytical Room Box + Soft Air-Wall (v2.3.29)
        let fullRoomRes = { skipped: true };
        if (isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function') {
          try {
            window.__EVAL_STAGE__ = targetClip + ':9_fullroom_custom_6dof';
            async function waitRoomReady(envId) {
              api.setEnvironment(envId);
              await sd.setViewConfig({ environmentId: envId });
              const deadline = Date.now() + 6000;
              while (Date.now() < deadline) {
                const st = await sd.setViewConfig({ environmentId: envId });
                const ps = st && st.poseState;
                if (ps && ps.panoLoaded === true && ps.meshesLoaded !== false) break;
                await new Promise(r => setTimeout(r, 120));
              }
              await settleFrames(10);
            }

            // 9a. cozy_pink_bedroom custom off-center 6DoF Mono -> real VR SBS manualOffset handoff
            await api.setViewMode('mono');
            await waitRoomReady('cozy_pink_bedroom');
            const bedCustom = { x: -1.25, y: -0.05, z: 0.40, yawDeg: 28, pitchDeg: -10, rollDeg: 0 };
            api.setHeadPose(bedCustom, { saveAsHome: true });
            const rBedMono = await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'mono',
              manualHeadPose: { ...bedCustom },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const bedMonoPng = await captureEvalPngDataUrl();
            const bedMonoFile = targetClip + '__bedroom_custom_mono.png';
            const bedMonoUp = await uploadPng(bedMonoFile, bedMonoPng);
            const rBedCheck = await sd.setViewConfig({ environmentId: 'cozy_pink_bedroom', viewMode: 'mono' });
            const bedPs = (rBedCheck && rBedCheck.poseState) ? rBedCheck.poseState : ((rBedMono && rBedMono.poseState) ? rBedMono.poseState : null);
            const bedLoadedMeshes = (bedPs && Array.isArray(bedPs.loadedMeshes)) ? bedPs.loadedMeshes : [];
            const daybedMesh = bedLoadedMeshes.find((m) => m && (m.id === 'pink_v3_bed_frame' || m.id === 'pink_master_bed' || m.id === 'pink_single_daybed')) || null;
            const daybedDims = (daybedMesh && Array.isArray(daybedMesh.dimsM) && daybedMesh.dimsM.length >= 3) ? daybedMesh.dimsM.map(Number) : [0, 0, 0];
            const daybedHorizMax = Math.max(daybedDims[0] || 0, daybedDims[2] || 0);
            const daybedHorizMin = Math.min(daybedDims[0] || 0, daybedDims[2] || 0);
            const daybedHeight = daybedDims[1] || 0;
            const pinkDaybedTrueScaleOk = Boolean(
              daybedMesh &&
              Math.abs(Number(daybedMesh.scale) - 1.0) < 0.02 &&
              daybedHorizMax >= 1.85 &&
              daybedHorizMin >= 0.90 &&
              daybedHeight >= 0.78 &&
              daybedMesh.hasAlbedo === true &&
              daybedMesh.hasNormal === true &&
              daybedMesh.hasOrm === true
            );
            const bedHasSh9 = Boolean(bedPs && bedPs.hasSh9 === true);

            // Real Mono -> VR SBS handoff via manualOffset + live VR yaw (+45 deg) replay (verifies 0 Dutch-roll!)
            await api.setViewMode('sbs');
            const handoffT0 = Date.now();
            await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'sbs',
              manualHeadPose: { clear: true },
              manualOffset: { ...bedCustom },
              replayPoseSample: { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, tsMs: handoffT0, cameraTimestampMs: handoffT0, tracking: 'tracking', dof: 6 }
            });
            const a45 = 45 * Math.PI / 180;
            const rVrHandoff = await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'sbs',
              replayPoseSample: { x: 0, y: 0, z: 0, qx: 0, qy: Math.sin(a45 * 0.5), qz: 0, qw: Math.cos(a45 * 0.5), tsMs: handoffT0 + 16, cameraTimestampMs: handoffT0 + 16, tracking: 'tracking', dof: 6 }
            });
            const hPs = (rVrHandoff && rVrHandoff.poseState) ? rVrHandoff.poseState : null;
            let vrHandoffRollDeg = 999;
            let vrHandoffPosRetained = false;
            if (hPs && Array.isArray(hPs.quat) && hPs.quat.length >= 4 && Array.isArray(hPs.pos) && hPs.pos.length >= 3) {
              const [qx, qy, qz, qw] = hPs.quat;
              vrHandoffRollDeg = Math.abs(Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qx * qx + qz * qz)) * 180 / Math.PI);
              vrHandoffPosRetained = (Math.abs(hPs.pos[0] - bedCustom.x) < 0.08 && Math.abs(hPs.pos[2] - bedCustom.z) < 0.08);
            }

            await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'sbs',
              manualHeadPose: { ...bedCustom }
            });
            await settleFrames(10);
            const bedSbsPng = await captureEvalPngDataUrl();
            const bedSbsFile = targetClip + '__bedroom_custom_sbs.png';
            const bedSbsUp = await uploadPng(bedSbsFile, bedSbsPng);
            const pssAfterBedroomSbs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterBedroomSbs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;

            // 9a-2. VR Background Removal (`videoBgRemoved = true`) inside cozy_pink_bedroom (verifies clean silhouette + floor contact shadow + HDR harmony!)
            await api.setViewMode('mono');
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(true); }
            const bedCutoutPose = { x: -0.38, y: 0.0, z: 0.12, yawDeg: 14, pitchDeg: -4, rollDeg: 0 };
            api.setHeadPose(bedCutoutPose);
            const rBedCutout = await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'mono',
              videoBgRemoved: true,
              manualHeadPose: { ...bedCutoutPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const bedCutoutPng = await captureEvalPngDataUrl();
            const bedCutoutFile = targetClip + '__bedroom_cutout_mono.png';
            const bedCutoutUp = await uploadPng(bedCutoutFile, bedCutoutPng);
            const pssAfterBedroomCutout = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterBedroomCutout = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const cutPs = (rBedCutout && rBedCutout.poseState) ? rBedCutout.poseState : null;
            const cutSubjLight = (cutPs && cutPs.subjectLighting) ? cutPs.subjectLighting : null;
            const rimVec = (cutSubjLight && Array.isArray(cutSubjLight.rimVec2D)) ? cutSubjLight.rimVec2D.map(Number) : [0, 0];
            const castVec = (cutSubjLight && Array.isArray(cutSubjLight.castVecXZ)) ? cutSubjLight.castVecXZ.map(Number) : [0, 0];
            const sh9AndSubjectLightOk = Boolean(
              bedHasSh9 &&
              Math.hypot(rimVec[0] || 0, rimVec[1] || 0) >= 0.08 &&
              Math.hypot(castVec[0] || 0, castVec[1] || 0) >= 0.05
            );
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
            await sd.setViewConfig({ videoBgRemoved: false });

            // 9a-3. 3DGS Bullet-Time `scene` (subject-placed) inside cozy_pink_bedroom
            let bed3dgsSceneUp = { saved: false };
            const bed3dgsSceneFile = targetClip + '__bedroom_3dgs_scene.png';
            let pssAfterBedroom3dgs = null;
            let memAfterBedroom3dgs = null;
            try {
              await api.enterBulletTime({ placementMode: 'scene' });
              await api.syncBulletTimeSort();
              api.setHeadPose(bedCutoutPose);
              await sd.setViewConfig({
                environmentId: 'cozy_pink_bedroom',
                viewMode: 'mono',
                manualHeadPose: { ...bedCutoutPose },
                manualOffset: { clear: true }
              });
              await api.syncBulletTimeSort();
              await settleFrames(10);
              const bed3dgsPng = await captureEvalPngDataUrl();
              bed3dgsSceneUp = await uploadPng(bed3dgsSceneFile, bed3dgsPng);
              pssAfterBedroom3dgs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
              memAfterBedroom3dgs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
              await api.exitBulletTime();
              await settleFrames(4);
            } catch (_btSceneErr) {
              try { await api.exitBulletTime(); } catch (_e2) {}
            }

            // 9b. seaside_villa_suite deep custom 6DoF Mono, VR SBS & Soft Air-Wall Boundary
            await api.setViewMode('mono');
            await waitRoomReady('seaside_villa_suite');
            const villaCustom = { x: -1.85, y: 0.0, z: 0.75, yawDeg: 35, pitchDeg: -6, rollDeg: 0 };
            api.setHeadPose(villaCustom, { saveAsHome: true });
            const rVillaMono = await sd.setViewConfig({
              environmentId: 'seaside_villa_suite',
              viewMode: 'mono',
              manualHeadPose: { ...villaCustom },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const villaMonoPng = await captureEvalPngDataUrl();
            const villaMonoFile = targetClip + '__villa_custom_mono.png';
            const villaMonoUp = await uploadPng(villaMonoFile, villaMonoPng);
            const pssAfterVillaMono = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterVillaMono = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;

            await api.setViewMode('sbs');
            await sd.setViewConfig({
              environmentId: 'seaside_villa_suite',
              viewMode: 'sbs',
              manualHeadPose: { ...villaCustom }
            });
            await settleFrames(10);
            const villaSbsPng = await captureEvalPngDataUrl();
            const villaSbsFile = targetClip + '__villa_custom_sbs.png';
            const villaSbsUp = await uploadPng(villaSbsFile, villaSbsPng);

            // 9c. Soft Air-Wall boundary check at left wall of seaside_villa_suite (x = -4.60 -> clamped inside -3.93m)
            await api.setViewMode('mono');
            await sd.setViewConfig({
              environmentId: 'seaside_villa_suite',
              viewMode: 'mono',
              manualHeadPose: { x: -4.60, y: 0.0, z: 0.30, yawDeg: 75, pitchDeg: 0, rollDeg: 0 }
            });
            await settleFrames(10);
            const airWallPng = await captureEvalPngDataUrl();
            const airWallFile = targetClip + '__villa_airwall.png';
            const airWallUp = await uploadPng(airWallFile, airWallPng);
            const pssAfterAirWall = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAirWall = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const rAirSnap = await sd.setViewConfig({ viewMode: 'mono' });
            const awState = (rAirSnap && rAirSnap.poseState && rAirSnap.poseState.airWall) ? rAirSnap.poseState.airWall : null;

            // 9d. cl_alpine_deck bundled photoreal 6DoF outdoor deck + Theater Auto-Dim (envDim) + Living Sky/Alive parity (v2.3.39)
            await api.setViewMode('mono');
            await waitRoomReady('cl_alpine_deck');
            const deckPose = { x: 0.0, y: 0.0, z: 0.0, yawDeg: -10, pitchDeg: 8, rollDeg: 0 };
            api.setHeadPose(deckPose);
            const rDeckMono = await sd.setViewConfig({
              environmentId: 'cl_alpine_deck',
              viewMode: 'mono',
              envDim: 0.70,
              showFrustumWalls: false,
              manualHeadPose: { ...deckPose },
              manualOffset: { clear: true }
            });
            await settleFrames(8);
            const deckMonoPng = await captureEvalPngDataUrl();
            const deckMonoFile = targetClip + '__alpine_deck_mono.png';
            const deckMonoUp = await uploadPng(deckMonoFile, deckMonoPng);
            const pssAfterAlpineDeck = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAlpineDeck = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const deckPs = (rDeckMono && rDeckMono.poseState) ? rDeckMono.poseState : null;
            const deckPanoLoaded = Boolean(deckPs && deckPs.panoLoaded === true && deckPs.activePanoKey === 'cl_alpine_deck');
            const deckAliveLoaded = Boolean(deckPs && deckPs.aliveLoaded === true);
            const deckSkyLoaded = Boolean(deckPs && deckPs.skyLoaded === true);
            const deckEnvDimApplied = Boolean(deckPs && Number.isFinite(Number(deckPs.envDim)) && Math.abs(Number(deckPs.envDim) - 0.70) < 0.02);

            // 9e. cl_snow_cabin online dynamic room + Metal aliveSnowMixMtl + outsideInf + 3 PBR cabin meshes (v2.3.42)
            if (typeof api.refreshRoomsManifest === 'function') {
              try { await api.refreshRoomsManifest({ force: true }); } catch (_e) {}
            }
            await api.setViewMode('mono');
            await waitRoomReady('cl_snow_cabin');
            const cabinPose = { x: -0.35, y: 0.0, z: 0.20, yawDeg: -18, pitchDeg: -4, rollDeg: 0 };
            api.setHeadPose(cabinPose);
            const rCabinMono = await sd.setViewConfig({
              environmentId: 'cl_snow_cabin',
              viewMode: 'mono',
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...cabinPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const cabinMonoPng = await captureEvalPngDataUrl();
            const cabinMonoFile = targetClip + '__snow_cabin_mono.png';
            const cabinMonoUp = await uploadPng(cabinMonoFile, cabinMonoPng);
            const pssAfterSnowCabin = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterSnowCabin = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const rCabinSnap = await sd.setViewConfig({ environmentId: 'cl_snow_cabin', viewMode: 'mono' });
            const cabinPs = (rCabinSnap && rCabinSnap.poseState) ? rCabinSnap.poseState : ((rCabinMono && rCabinMono.poseState) ? rCabinMono.poseState : null);
            const snowCabinOk = Boolean(
              cabinMonoUp.saved &&
              cabinPs &&
              cabinPs.activePanoKey === 'cl_snow_cabin' &&
              cabinPs.panoLoaded === true &&
              cabinPs.aliveLoaded === true &&
              Number(cabinPs.snowAmt) >= 0.95 &&
              cabinPs.outsideInf === true &&
              cabinPs.hasSh9 === true &&
              cabinPs.meshesLoaded === true &&
              Number(cabinPs.activeMeshesCount) === 3
            );

            // 9f. cl_snow_cabin Background-Removed Cutout (`videoBgRemoved = true`): verifies dark-room uSubjectRoomGain < 1.0 (~0.8933 at meanLumaLin=0.1404) & warm firelight uSubjectWbRgb[0] > uSubjectWbRgb[2] on Metal (v2.3.45)
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(true); }
            api.setHeadPose(cabinPose);
            const rCabinCutout = await sd.setViewConfig({
              environmentId: 'cl_snow_cabin',
              viewMode: 'mono',
              videoBgRemoved: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...cabinPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const cabinCutoutPng = await captureEvalPngDataUrl();
            const cabinCutoutFile = targetClip + '__snow_cabin_cutout_mono.png';
            const cabinCutoutUp = await uploadPng(cabinCutoutFile, cabinCutoutPng);
            const pssAfterSnowCabinCutout = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterSnowCabinCutout = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const rCabinCutSnap = await sd.setViewConfig({ environmentId: 'cl_snow_cabin', viewMode: 'mono', videoBgRemoved: true });
            const cabinCutPs = (rCabinCutSnap && rCabinCutSnap.poseState) ? rCabinCutSnap.poseState : ((rCabinCutout && rCabinCutout.poseState) ? rCabinCutout.poseState : null);
            const snowCabinWindowGain = (cabinPs && Number.isFinite(Number(cabinPs.subjectRoomGain))) ? +Number(cabinPs.subjectRoomGain).toFixed(4) : null;
            const snowCabinCutoutGain = (cabinCutPs && Number.isFinite(Number(cabinCutPs.subjectRoomGain))) ? +Number(cabinCutPs.subjectRoomGain).toFixed(4) : null;
            const snowCabinCutoutWb = (cabinCutPs && Array.isArray(cabinCutPs.subjectWbRgb) && cabinCutPs.subjectWbRgb.length >= 3)
              ? cabinCutPs.subjectWbRgb.slice(0, 3).map((v) => +Number(v).toFixed(4))
              : null;
            const snowCabinCutoutOk = Boolean(
              cabinCutoutUp.saved &&
              snowCabinWindowGain !== null && Math.abs(snowCabinWindowGain - 1.0) < 0.02 &&
              snowCabinCutoutGain !== null && snowCabinCutoutGain >= 0.45 && snowCabinCutoutGain < 0.95 &&
              snowCabinCutoutWb && snowCabinCutoutWb[0] > snowCabinCutoutWb[2] + 0.04
            );

            // Restore clean neutral state
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
            await sd.setViewConfig({
              viewMode: 'mono',
              videoBgRemoved: false,
              environmentId: 'cl_alpine_deck',
              envDim: 1.0,
              showFrustumWalls: false,
              leverArm: [0, 0, 0],
              manualHeadPose: { clear: true },
              manualOffset: { clear: true }
            });
            await api.setViewMode('mono');
            api.setEnvironment('cl_alpine_deck');

            fullRoomRes.skipped = false;
            fullRoomRes.ok = Boolean(
              bedMonoUp.saved && bedSbsUp.saved && bedCutoutUp.saved && villaMonoUp.saved && villaSbsUp.saved && airWallUp.saved && deckMonoUp.saved && cabinMonoUp.saved && cabinCutoutUp.saved &&
              (bedPs && bedPs.exactRoomBox === true) &&
              (rVillaMono && rVillaMono.poseState && rVillaMono.poseState.exactRoomBox === true) &&
              (bedPs && bedPs.meshesLoaded !== false) &&
              (rVillaMono && rVillaMono.poseState && rVillaMono.poseState.meshesLoaded !== false) &&
              pinkDaybedTrueScaleOk && sh9AndSubjectLightOk && snowCabinOk && snowCabinCutoutOk &&
              deckPanoLoaded && deckAliveLoaded && deckSkyLoaded && deckEnvDimApplied &&
              vrHandoffPosRetained && vrHandoffRollDeg < 0.5 &&
              (awState && awState.clamped === true && awState.wall === 'left' && Array.isArray(awState.pos) && awState.pos[0] > -3.90)
            );
            fullRoomRes.bedroomExactRoomBox = Boolean(bedPs && bedPs.exactRoomBox);
            fullRoomRes.villaExactRoomBox = Boolean(rVillaMono && rVillaMono.poseState && rVillaMono.poseState.exactRoomBox);
            fullRoomRes.bedroomMeshesLoaded = Boolean(bedPs && bedPs.meshesLoaded !== false);
            fullRoomRes.villaMeshesLoaded = Boolean(rVillaMono && rVillaMono.poseState && rVillaMono.poseState.meshesLoaded !== false);
            fullRoomRes.pinkDaybedTrueScaleOk = pinkDaybedTrueScaleOk;
            fullRoomRes.pinkDaybedDimsM = daybedDims;
            fullRoomRes.sh9AndSubjectLightOk = sh9AndSubjectLightOk;
            fullRoomRes.subjectLighting = cutSubjLight;
            fullRoomRes.snowCabinOk = snowCabinOk;
            fullRoomRes.snowCabinCutoutOk = snowCabinCutoutOk;
            fullRoomRes.snowCabinWindowGain = snowCabinWindowGain;
            fullRoomRes.snowCabinCutoutGain = snowCabinCutoutGain;
            fullRoomRes.snowCabinCutoutWbRgb = snowCabinCutoutWb;
            fullRoomRes.snowCabinSnowAmt = cabinPs ? Number(cabinPs.snowAmt) : null;
            fullRoomRes.snowCabinOutsideInf = Boolean(cabinPs && cabinPs.outsideInf === true);
            fullRoomRes.snowCabinMeshesCount = cabinPs ? Number(cabinPs.activeMeshesCount) : 0;
            fullRoomRes.alpineDeckPanoLoaded = deckPanoLoaded;
            fullRoomRes.alpineDeckAliveLoaded = deckAliveLoaded;
            fullRoomRes.alpineDeckSkyLoaded = deckSkyLoaded;
            fullRoomRes.alpineDeckEnvDimApplied = deckEnvDimApplied;
            fullRoomRes.alpineDeckMeshesLoaded = Boolean(deckPs && deckPs.meshesLoaded !== false);
            // Mesh-map decode/upload time + resident GPU MB per room (KTX2/ASTC vs JPEG/RGBA8 A/B).
            fullRoomRes.meshLoadStats = {
              bedroom: (bedPs && bedPs.meshLoadStats) || null,
              villa: (rVillaMono && rVillaMono.poseState && rVillaMono.poseState.meshLoadStats) || null,
              alpineDeck: (deckPs && deckPs.meshLoadStats) || null,
              snowCabin: (cabinPs && cabinPs.meshLoadStats) || null
            };
            fullRoomRes.vrHandoffRollDeg = Math.round(vrHandoffRollDeg * 1000) / 1000;
            fullRoomRes.vrHandoffPosRetained = vrHandoffPosRetained;
            fullRoomRes.airWall = awState;
            fullRoomRes.pssMbByStage = {
              afterBedroomSbs: pssAfterBedroomSbs,
              afterBedroomCutout: pssAfterBedroomCutout,
              afterBedroom3dgs: pssAfterBedroom3dgs,
              afterVillaMono: pssAfterVillaMono,
              afterAirWall: pssAfterAirWall,
              afterAlpineDeck: pssAfterAlpineDeck,
              afterSnowCabin: pssAfterSnowCabin,
              afterSnowCabinCutout: pssAfterSnowCabinCutout
            };
            fullRoomRes.memoryBreakdownByStage = {
              afterBedroomSbs: memAfterBedroomSbs,
              afterBedroomCutout: memAfterBedroomCutout,
              afterBedroom3dgs: memAfterBedroom3dgs,
              afterVillaMono: memAfterVillaMono,
              afterAirWall: memAfterAirWall,
              afterAlpineDeck: memAfterAlpineDeck,
              afterSnowCabin: memAfterSnowCabin,
              afterSnowCabinCutout: memAfterSnowCabinCutout
            };
            fullRoomRes.frames = {
              bedroomCustomMono: bedMonoUp.saved ? bedMonoFile : null,
              bedroomCustomSbs: bedSbsUp.saved ? bedSbsFile : null,
              bedroomCutoutMono: bedCutoutUp.saved ? bedCutoutFile : null,
              bedroom3dgsScene: bed3dgsSceneUp.saved ? bed3dgsSceneFile : null,
              villaCustomMono: villaMonoUp.saved ? villaMonoFile : null,
              villaCustomSbs: villaSbsUp.saved ? villaSbsFile : null,
              villaAirWall: airWallUp.saved ? airWallFile : null,
              alpineDeckMono: deckMonoUp.saved ? deckMonoFile : null,
              snowCabinMono: cabinMonoUp.saved ? cabinMonoFile : null,
              snowCabinCutoutMono: cabinCutoutUp.saved ? cabinCutoutFile : null
            };
          } catch (frErr) {
            fullRoomRes.skipped = false;
            fullRoomRes.ok = false;
            fullRoomRes.error = String(frErr && frErr.message || frErr);
          }
        }
        scenarios.fullroom_custom_6dof_rooms = fullRoomRes;

        // 11. Live 60Hz render-loop 3D spatial voice azimuth + room RT60 linkage (merged with Swift MTAudioProcessingTap self-test)
        let binauralLiveRes = { skipped: true };
        if (!isMinimalVmStub && isNativeActiveNow() && sd && typeof sd.setViewConfig === 'function') {
          try {
            window.__EVAL_STAGE__ = targetClip + ':11_binaural_spatial_voice';
            await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'mono',
              manualHeadPose: { x: 0, y: 0, z: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
              manualOffset: { clear: true },
              placementPose: { pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: -0.80, offsetY: 0.0, offsetZ: 0.0 }
            });
            await settleFrames(6);
            const rBvLeft = await sd.setViewConfig({ environmentId: 'cozy_pink_bedroom' });
            const bvLeft = (rBvLeft && rBvLeft.poseState && rBvLeft.poseState.binauralVoice) ? rBvLeft.poseState.binauralVoice : null;

            await sd.setViewConfig({
              environmentId: 'cl_alpine_deck',
              viewMode: 'mono',
              manualHeadPose: { x: 0, y: 0, z: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
              manualOffset: { clear: true },
              placementPose: { pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0.80, offsetY: 0.0, offsetZ: 0.0 }
            });
            await settleFrames(6);
            const rBvRight = await sd.setViewConfig({ environmentId: 'cl_alpine_deck' });
            const bvRight = (rBvRight && rBvRight.poseState && rBvRight.poseState.binauralVoice) ? rBvRight.poseState.binauralVoice : null;

            await sd.setViewConfig({
              environmentId: 'alpine_terrace',
              placementPose: { pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
              manualHeadPose: { clear: true }
            });

            const leftAzOk = Boolean(
              bvLeft &&
              Number(bvLeft.highGainL) > Number(bvLeft.highGainR) + 0.18 &&
              Number(bvLeft.itdSecR) > Number(bvLeft.itdSecL) + 0.00008
            );
            const rightAzOk = Boolean(
              bvRight &&
              Number(bvRight.highGainR) > Number(bvRight.highGainL) + 0.18 &&
              Number(bvRight.itdSecL) > Number(bvRight.itdSecR) + 0.00008
            );
            const roomRt60LinkOk = Boolean(
              bvLeft && bvRight &&
              Number(bvLeft.rt60Sec) > Number(bvRight.rt60Sec) + 0.12 &&
              Number(bvLeft.wetSend) > Number(bvRight.wetSend) + 0.03
            );
            binauralLiveRes = {
              skipped: false,
              liveRenderLoopOk: Boolean(leftAzOk && rightAzOk && roomRt60LinkOk),
              leftAzOk,
              rightAzOk,
              roomRt60LinkOk,
              liveIndoorRt60Sec: bvLeft ? Number(bvLeft.rt60Sec) : null,
              liveOutdoorRt60Sec: bvRight ? Number(bvRight.rt60Sec) : null,
              liveTapCreatedCount: bvRight ? Number(bvRight.tapCreatedCount || 0) : null,
              liveTapPreparedCount: bvRight ? Number(bvRight.tapPreparedCount || 0) : null,
              liveTapProcessedFrames: bvRight ? Number(bvRight.tapProcessedFrames || 0) : null
            };
          } catch (bvErr) {
            binauralLiveRes = { skipped: false, liveRenderLoopOk: false, error: String(bvErr && bvErr.message || bvErr) };
          }
        }
        scenarios.ios_binaural_spatial_voice = binauralLiveRes;

        // 12. Consumer Stratified UI + VR Glasses Quick Presets + 3DGS Silent Zero-Popup Warm Entry (v2.3.42)
        let uiPrewarmRes = { skipped: true };
        if (!isMinimalVmStub) {
          try {
            window.__EVAL_STAGE__ = targetClip + ':12_consumer_ui_prewarm_3dgs';
            const topBar = document.querySelector('header.top-bar');
            const topBarHasRawTelemetry = Boolean(topBar && topBar.querySelector('#pose-readout, #pose-source-badge, #fps-readout'));
            const devStrip = document.getElementById('dev-telemetry-strip');
            const devTelemetryHiddenByDefault = Boolean(
              devStrip &&
              devStrip.hidden === true &&
              (typeof api.getDevTelemetryVisible !== 'function' || api.getDevTelemetryVisible() === false)
            );
            const advDetails = document.getElementById('calib-advanced-details');
            const advancedDrawerCollapsedByDefault = Boolean(advDetails && advDetails.open === false);
            const advancedSlidersCount = advDetails ? advDetails.querySelectorAll('input[type="range"]').length : 0;
            const vrPresetCount = document.querySelectorAll('.vr-preset-btn[data-vr-preset]').length;
            const quickIpdCount = document.querySelectorAll('.ipd-quick-btn[data-ipd-quick]').length;
            const envOptionValues = Array.from(document.querySelectorAll('#env-select option')).map((o) => o.value);
            const retiredExcludedFromSelector = !envOptionValues.includes('alpine_terrace') &&
              !envOptionValues.includes('sky_lounge') &&
              !envOptionValues.includes('vision_mountain') &&
              !envOptionValues.includes('calib_room');

            // Real DOM click verification on VR glasses preset, quick IPD, and reset button
            const qiyuBtn = document.querySelector('.vr-preset-btn[data-vr-preset="qiyu_4k_110"]');
            const ipd67Btn = document.querySelector('.ipd-quick-btn[data-ipd-quick="67"]');
            const resetCalibBtn = document.getElementById('btn-calib-reset');
            let vrPresetsClickOk = false;
            if (qiyuBtn && ipd67Btn && resetCalibBtn && typeof api.getVrCalib === 'function') {
              qiyuBtn.click();
              const afterQiyu = api.getVrCalib();
              ipd67Btn.click();
              const afterIpd67 = api.getVrCalib();
              resetCalibBtn.click();
              const afterReset = api.getVrCalib();
              vrPresetsClickOk = Boolean(
                afterQiyu && Number(afterQiyu.fovDeg) === 110 &&
                afterIpd67 && Number(afterIpd67.ipdMm) === 67 &&
                afterReset && Number(afterReset.ipdMm) === 63 && Number(afterReset.fovDeg) === 92
              );
            }

            // Warm 3DGS entry: verify zero loading popup (#bullet-status stays hidden throughout transition)
            if (typeof api.maybePrewarmNearestBulletMoment === 'function') {
              api.maybePrewarmNearestBulletMoment(true);
            }
            const bulletStatusEl = document.getElementById('bullet-status');
            let sawLoadingPopup = false;
            let obs = null;
            if (bulletStatusEl && typeof MutationObserver === 'function') {
              obs = new MutationObserver(() => {
                if (!bulletStatusEl.hidden && String(bulletStatusEl.textContent || '').trim().length > 0) {
                  sawLoadingPopup = true;
                }
              });
              obs.observe(bulletStatusEl, { attributes: true, childList: true, characterData: true });
            }
            const tWarm0 = performance.now();
            await api.enterBulletTime({ placementMode: 'full', immediate: false });
            const warmEnterMs = +(performance.now() - tWarm0).toFixed(1);
            if (bulletStatusEl && !bulletStatusEl.hidden && String(bulletStatusEl.textContent || '').trim().length > 0) {
              sawLoadingPopup = true;
            }
            if (obs) obs.disconnect();
            const btWarmState = typeof api.getBulletTimeState === 'function' ? api.getBulletTimeState() : null;
            const btWarmReady = Boolean(btWarmState && (btWarmState.ready || btWarmState.active));
            await api.exitBulletTime();
            api.setHudHidden(true);
            await settleFrames(4);

            uiPrewarmRes = {
              skipped: false,
              ok: Boolean(
                !topBarHasRawTelemetry &&
                devTelemetryHiddenByDefault &&
                advancedDrawerCollapsedByDefault &&
                advancedSlidersCount === 11 &&
                vrPresetCount === 4 &&
                quickIpdCount === 3 &&
                retiredExcludedFromSelector &&
                vrPresetsClickOk &&
                btWarmReady &&
                !sawLoadingPopup
              ),
              topBarHasRawTelemetry,
              devTelemetryHiddenByDefault,
              advancedDrawerCollapsedByDefault,
              advancedSlidersCount,
              vrPresetCount,
              quickIpdCount,
              retiredExcludedFromSelector,
              vrPresetsClickOk,
              btWarmReady,
              sawLoadingPopup,
              warmEnterMs
            };
          } catch (uiErr) {
            try { await api.exitBulletTime(); } catch (_e2) {}
            api.setHudHidden(true);
            uiPrewarmRes = { skipped: false, ok: false, error: String(uiErr && uiErr.message || uiErr) };
          }
        }
        scenarios.ios_consumer_ui_and_prewarm_3dgs = uiPrewarmRes;

        // 13. Local Private Sandbox Real-Room Scan Lifecycle & clearCache("all") Isolation on Physical iPhone (v2.3.42)
        let roomScanRes = { skipped: true };
        if (!isMinimalVmStub && isNativeActiveNow() && sd && typeof sd.roomScanSaveLocal === 'function') {
          let createdScanId = '';
          try {
            window.__EVAL_STAGE__ = targetClip + ':13_local_room_scan_sandbox';
            const scanner = typeof api.getRoomScanner === 'function' ? api.getRoomScanner() : null;
            if (!scanner || typeof api.synthesizeTestRoomSweepFrames !== 'function') {
              throw new Error('RoomScanner hooks unavailable');
            }
            const preList = await sd.roomScanListLocal();
            if (preList && Array.isArray(preList.rooms)) {
              for (const oldItem of preList.rooms) {
                if (oldItem && /^local_scan_/.test(String(oldItem.id || ''))) {
                  try { await scanner.deleteRoom(oldItem.id); } catch (_e0) {}
                }
              }
            }

            const synthFrames = api.synthesizeTestRoomSweepFrames({
              sectorCount: 12,
              frameWidth: 512,
              frameHeight: 384,
              hfovDeg: 66,
              swingRadiusM: 0.25,
              boxRoomM: { front: 1.8, back: 2.2, left: 2.1, right: 2.5 }
            });
            const scanT0 = performance.now();
            const saved = await scanner.buildAndSaveRoomFromFrames(synthFrames, {
              hfovTrusted: true,
              exposureLocked: true,
              label: '真机环扫沙盒房',
              eyeHeightM: 1.55,
              activate: true
            });
            const scanFinishElapsedMs = +(performance.now() - scanT0).toFixed(1);
            createdScanId = (saved && saved.id) ? String(saved.id) : '';
            const scanErpWidth = Number(saved && saved.erpWidth) || 0;
            const scanErpHeight = Number(saved && saved.erpHeight) || 0;
            const scanAlign = (saved && saved.scanAlign) ? saved.scanAlign : null;
            const saveOk = Boolean(
              saved &&
              saved.ok === true &&
              /^local_scan_[a-z0-9_]+$/.test(createdScanId) &&
              saved.coveredSectors === 12 &&
              Array.isArray(saved.sh9) &&
              saved.sh9.length === 9 &&
              saved.localSandboxOnly === true
            );

            const listAfterSave = await sd.roomScanListLocal();
            const savedNativeItem = (listAfterSave && Array.isArray(listAfterSave.rooms))
              ? (listAfterSave.rooms.find((r) => r && r.id === createdScanId) || null)
              : null;
            const listedInNativeSandbox = Boolean(savedNativeItem);
            const measuredRxM = Number((saved && saved.rx) ?? (savedNativeItem && savedNativeItem.rx)) || 0;
            const measuredRzM = Number((saved && saved.rz) ?? (savedNativeItem && savedNativeItem.rz)) || 0;
            const parallaxWallMeasureOk = Boolean(
              scanErpWidth === 2048 &&
              scanErpHeight === 1024 &&
              scanAlign &&
              scanAlign.used === true &&
              scanAlign.mode === 'parallaxProxy' &&
              Number(scanAlign.radiusM) > 1.0 &&
              scanAlign.roomBox &&
              Number(scanAlign.roomBox.confident) >= 0.25 &&
              Math.abs(measuredRzM - 1.80) < 0.30 &&
              Math.abs(measuredRxM - 2.30) < 0.35
            );

            // Render local_scan_* 6DoF displaced depth shell on Native Metal & capture real frame
            api.setEnvironment(createdScanId);
            const scanDeadline = Date.now() + 6000;
            let scanPs = null;
            while (Date.now() < scanDeadline) {
              const st = await sd.setViewConfig({
                environmentId: createdScanId,
                viewMode: 'mono',
                manualHeadPose: { x: 0.16, y: 0.0, z: 0.12, yawDeg: 15, pitchDeg: -4, rollDeg: 0 },
                manualOffset: { clear: true }
              });
              scanPs = st && st.poseState ? st.poseState : null;
              if (scanPs && scanPs.panoLoaded === true && scanPs.activePanoKey === createdScanId && scanPs.activeRoomHasDepthMesh === true && Number(scanPs.roomShellIdxCount) > 0) {
                break;
              }
              await new Promise((r) => setTimeout(r, 120));
            }
            await settleFrames(8);
            const scanPng = await captureEvalPngDataUrl();
            const scanFile = targetClip + '__local_scan_room.png';
            const scanUp = await uploadPng(scanFile, scanPng);
            const nativeFrontWallM = (scanPs && Number.isFinite(Number(scanPs.activeRoomFrontWallDistM)))
              ? +Number(scanPs.activeRoomFrontWallDistM).toFixed(3)
              : null;
            const nativeRoomWidthM = (scanPs && Number.isFinite(Number(scanPs.activeRoomWidthM)))
              ? +Number(scanPs.activeRoomWidthM).toFixed(3)
              : null;
            const metalRenderedOk = Boolean(
              scanUp.saved &&
              scanPs &&
              scanPs.panoLoaded === true &&
              scanPs.activePanoKey === createdScanId &&
              scanPs.activeRoomHasDepthMesh === true &&
              Number(scanPs.roomShellIdxCount) > 0 &&
              nativeFrontWallM !== null &&
              Math.abs(nativeFrontWallM - measuredRzM) < 0.05 &&
              nativeRoomWidthM !== null &&
              Math.abs(nativeRoomWidthM - measuredRxM * 2) < 0.08
            );

            // Rename in sandbox
            const renRes = await scanner.renameRoom(createdScanId, '真机改名沙盒房');
            const listAfterRename = await sd.roomScanListLocal();
            const renameOk = Boolean(
              renRes && renRes.ok === true &&
              listAfterRename && Array.isArray(listAfterRename.rooms) &&
              listAfterRename.rooms.some((r) => r && r.id === createdScanId && r.label === '真机改名沙盒房')
            );

            // Execute clearCache(scope: "all") -> verify Application Support user_scans survives while Library/Caches clears!
            const clearRes = await sd.clearCache({ scope: 'all' });
            const listAfterClear = await sd.roomScanListLocal();
            const survivedClearCache = Boolean(
              clearRes && clearRes.ok === true &&
              listAfterClear && Array.isArray(listAfterClear.rooms) &&
              listAfterClear.rooms.some((r) => r && r.id === createdScanId && r.label === '真机改名沙盒房')
            );

            // Switch back to bundled default cl_alpine_deck (avoids unbundled online room fetch) & delete cleanly from sandbox
            api.setEnvironment('cl_alpine_deck');
            await sd.setViewConfig({
              environmentId: 'cl_alpine_deck',
              viewMode: 'mono',
              manualHeadPose: { clear: true },
              manualOffset: { clear: true }
            });
            const delRes = await scanner.deleteRoom(createdScanId);
            const listAfterDelete = await sd.roomScanListLocal();
            const deletedCleanly = Boolean(
              delRes && delRes.ok === true &&
              listAfterDelete && Array.isArray(listAfterDelete.rooms) &&
              !listAfterDelete.rooms.some((r) => r && r.id === createdScanId)
            );
            createdScanId = '';

            roomScanRes = {
              skipped: false,
              ok: Boolean(saveOk && listedInNativeSandbox && parallaxWallMeasureOk && metalRenderedOk && renameOk && survivedClearCache && deletedCleanly),
              saveOk,
              listedInNativeSandbox,
              parallaxWallMeasureOk,
              scanFinishElapsedMs,
              scanErpWidth,
              scanErpHeight,
              scanAlign,
              measuredRxM,
              measuredRzM,
              nativeFrontWallM,
              nativeRoomWidthM,
              metalRenderedOk,
              roomShellIdxCount: scanPs ? Number(scanPs.roomShellIdxCount) : 0,
              renameOk,
              survivedClearCache,
              deletedCleanly,
              frameFile: scanUp.saved ? scanFile : null
            };
          } catch (rsErr) {
            if (createdScanId) {
              try { await sd.roomScanDeleteLocal({ id: createdScanId }); } catch (_eDel) {}
            }
            try {
              api.setEnvironment('cl_alpine_deck');
              await sd.setViewConfig({ environmentId: 'cl_alpine_deck', viewMode: 'mono', manualHeadPose: { clear: true } });
            } catch (_eRestore) {}
            roomScanRes = { skipped: false, ok: false, error: String(rsErr && rsErr.message || rsErr) };
          }
        }
        scenarios.ios_local_room_scan_sandbox = roomScanRes;

        // 14. Real Physical iPhone Metal Digital Humans (lan_static + open_humanoid GPU 64-bone skinning + ARKit/Viseme morphs + AVSpeechSynthesizer)
        //     + Fixed Exterior Window Vistas (Mono t0/t1, VR SBS default display, and videoBgRemoved furniture occlusion zero X-ray check) (v2.3.51)
        let avatarsVistaRes = { skipped: true };
        if (!isMinimalVmStub && isNativeActiveNow() && sd && typeof sd.setSceneAvatars === 'function') {
          try {
            window.__EVAL_STAGE__ = targetClip + ':14_avatars_and_vista';
            async function waitRoomReady14(envId) {
              api.setEnvironment(envId);
              await sd.setViewConfig({ environmentId: envId });
              const deadline = Date.now() + 10000;
              while (Date.now() < deadline) {
                const st = await sd.setViewConfig({ environmentId: envId });
                const ps = st && st.poseState;
                if (ps && ps.panoLoaded === true && ps.meshesLoaded !== false) break;
                await new Promise((r) => setTimeout(r, 120));
              }
              await settleFrames(8);
            }
            async function waitAvatarsLoaded14(expectedIds, timeoutMs = 16000) {
              const deadline = Date.now() + timeoutMs;
              let lastPs = null;
              while (Date.now() < deadline) {
                const st = await sd.setViewConfig({});
                lastPs = st && st.poseState ? st.poseState : null;
                const ids = (lastPs && Array.isArray(lastPs.loadedAvatarIds)) ? lastPs.loadedAvatarIds : [];
                if (expectedIds.every((id) => ids.includes(id))) {
                  return lastPs;
                }
                await new Promise((r) => setTimeout(r, 140));
              }
              return lastPs;
            }

            // (a) cozy_pink_bedroom Mono: lan_static + open_humanoid (wave + happy + speaking lip-sync) + 1 spatial video, two time-separated frames (t0, t1)
            if (typeof api.clearAvatars === 'function') { api.clearAvatars(); }
            if (typeof api.setShowAvatarsInVr === 'function') { api.setShowAvatarsInVr(true); }
            await api.setViewMode('mono');
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
            await waitRoomReady14('cozy_pink_bedroom');
            // Native room/avatar state for A/B diagnosis of the bedroom frames (plain values only).
            async function nativeStateSnap14() {
              try {
                const st = await sd.setViewConfig({});
                const ps = st && st.poseState;
                if (!ps) return null;
                const keep = ['environmentId', 'envDim', 'panoLoaded', 'aliveLoaded', 'skyLoaded', 'activePanoKey',
                  'meshesLoaded', 'activeMeshesCount', 'expectedMeshesCount', 'meshLoadStats', 'subjectRoomGain',
                  'subjectWbRgb', 'subjectLighting', 'hasSh9', 'activeRoomHasDepthMesh', 'roomShellIdxCount',
                  'exactRoomBox', 'immersiveTheater', 'videoBgRemoved', 'showAvatarsInVr', 'activeAvatarsCount',
                  'loadedAvatarsCount', 'loadedAvatarIds', 'avatarSpeechActive', 'full3dArch', 'frameLock'];
                const o = { tMs: Math.round(performance.now()) };
                for (const k of keep) { if (k in ps) o[k] = ps[k]; }
                return o;
              } catch (e) {
                return { error: String((e && e.message) || e) };
              }
            }
            const avStateRoomReady = await nativeStateSnap14();
            const monoPose = { x: 0.0, y: -0.15, z: 0.90, yawDeg: 0, pitchDeg: -10, rollDeg: 0 };
            api.setHeadPose(monoPose);
            const lanInst = (typeof api.addAvatar === 'function')
              ? await api.addAvatar('lan_static', {
                  pos: [0.86, -1.8, -1.45],
                  yawDeg: -20,
                  scale: 1.0,
                  visible: true,
                  animation: 'static',
                  expression: 'neutral'
                })
              : null;
            const ohInst = (typeof api.addAvatar === 'function')
              ? await api.addAvatar('open_humanoid', {
                  pos: [-0.82, -1.8, -1.45],
                  yawDeg: 20,
                  scale: 1.0,
                  visible: true,
                  animation: 'wave',
                  expression: 'happy'
                })
              : null;
            const lanId = (lanInst && lanInst.instanceId) ? lanInst.instanceId : 'eval_lan';
            const ohId = (ohInst && ohInst.instanceId) ? ohInst.instanceId : 'eval_oh';
            await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'mono',
              videoBgRemoved: false,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...monoPose },
              manualOffset: { clear: true }
            });

            const avPs = await waitAvatarsLoaded14(['open_humanoid', 'lan_static'], 16000);
            const loadedAvatarIds = (avPs && Array.isArray(avPs.loadedAvatarIds)) ? avPs.loadedAvatarIds : [];
            const avatarLoadSources = (avPs && avPs.avatarLoadSources && typeof avPs.avatarLoadSources === 'object') ? avPs.avatarLoadSources : {};
            const openHumanoidFromBundle = avatarLoadSources.open_humanoid === 'bundle' || avatarLoadSources.open_humanoid === 'bundle_offline';

            // Verify real native iOS AVSpeechSynthesizer bridge (speakAvatarText with speechSeq + NaN-safe rate/pitch + stopAvatarSpeech)
            let nativeSpeechSpeakRes = null;
            let nativeSpeechStopRes = null;
            let nativeSpeechNanSafeRes = null;
            if (typeof sd.speakAvatarText === 'function' && typeof sd.stopAvatarSpeech === 'function') {
              try {
                nativeSpeechNanSafeRes = await sd.speakAvatarText({
                  text: '短句测试',
                  lang: 'zh-CN',
                  rate: Number.NaN,
                  pitch: Number.POSITIVE_INFINITY,
                  instanceId: ohId,
                  speechSeq: 701
                });
                nativeSpeechSpeakRes = await sd.speakAvatarText({
                  text: '你好，欢迎来到空间场景，正在进行骨骼表情与口型实机测试。',
                  lang: 'zh-CN',
                  rate: 1.0,
                  pitch: 1.04,
                  instanceId: ohId,
                  speechSeq: 702
                });
              } catch (_spErr) {
                nativeSpeechSpeakRes = { ok: false, error: String(_spErr && _spErr.message || _spErr) };
              }
            }

            // Frame (a1): t0 with open mouth viseme_aa + jawOpen
            if (typeof sd.updateAvatarSpeech === 'function') {
              await sd.updateAvatarSpeech({
                active: true,
                instanceId: ohId,
                weights: { jawOpen: 0.85, viseme_aa: 0.92, mouthSmileLeft: 0.72, mouthSmileRight: 0.72 }
              });
            }
            await settleFrames(10);
            const avMonoT0Png = await captureEvalPngDataUrl();
            const avMonoT0File = targetClip + '__avatars_bedroom_mono_t0.png';
            const avMonoT0Up = await uploadPng(avMonoT0File, avMonoT0Png);
            const pssAfterAvMonoT0 = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAvMonoT0 = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const avCapT0 = window.__LAST_NATIVE_CAPTURE_METRICS__ || null;
            const avNativeMetricsT0 = avCapT0 ? {
              headPos: avCapT0.headPos || null,
              maxP3Luma: avCapT0.maxP3Luma,
              meanShadowLuma: avCapT0.meanShadowLuma,
              activeBackend: avCapT0.activeBackend || null,
              fps: avCapT0.fps
            } : null;
            const avStateT0 = await nativeStateSnap14();

            // Advance ~1.1s so wave skeleton animation + mouth viseme shape + exterior sky/foliage advance cleanly
            await new Promise((r) => setTimeout(r, 1100));
            if (typeof sd.updateAvatarSpeech === 'function') {
              await sd.updateAvatarSpeech({
                active: true,
                instanceId: ohId,
                weights: { jawOpen: 0.34, viseme_ou: 0.90, mouthPucker: 0.78, mouthFunnel: 0.45, mouthSmileLeft: 0.30, mouthSmileRight: 0.30 }
              });
            }
            await settleFrames(8);
            const avMonoT1Png = await captureEvalPngDataUrl();
            const avMonoT1File = targetClip + '__avatars_bedroom_mono_t1.png';
            const avMonoT1Up = await uploadPng(avMonoT1File, avMonoT1Png);
            const t0DiffersFromT1 = Boolean(avMonoT0Png && avMonoT1Png && avMonoT0Png !== avMonoT1Png);

            if (typeof sd.stopAvatarSpeech === 'function') {
              try { nativeSpeechStopRes = await sd.stopAvatarSpeech(); } catch (_stErr) {}
            }
            if (typeof sd.updateAvatarSpeech === 'function') {
              await sd.updateAvatarSpeech({ active: false, instanceId: '', weights: {} });
            }

            // (b) seaside_villa_suite VR SBS dual-eye mode (showAvatarsInVr = true default!) with both avatars + 1 spatial video + ocean/sky vista
            await api.setViewMode('sbs');
            await waitRoomReady14('seaside_villa_suite');
            const villaVrPose = { x: 0.0, y: -0.15, z: 0.85, yawDeg: 0, pitchDeg: -9, rollDeg: 0 };
            api.setHeadPose(villaVrPose);
            const rVillaVr = await sd.setViewConfig({
              environmentId: 'seaside_villa_suite',
              viewMode: 'sbs',
              videoBgRemoved: false,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...villaVrPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const avVillaSbsPng = await captureEvalPngDataUrl();
            const avVillaSbsFile = targetClip + '__avatars_villa_vr_sbs.png';
            const avVillaSbsUp = await uploadPng(avVillaSbsFile, avVillaSbsPng);
            const pssAfterAvVillaSbs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAvVillaSbs = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const villaVrShowAvatars = Boolean(rVillaVr && rVillaVr.poseState && rVillaVr.poseState.showAvatarsInVr === true && Number(rVillaVr.poseState.activeAvatarsCount) >= 2);

            // (c) cozy_pink_bedroom videoBgRemoved = true with avatars placed strictly behind room furniture
            //     (open_humanoid behind pink_v3_coffee_table + vase; lan_static behind pink_v3_lounge_chair_2) verifying ZERO X-ray clipping!
            await api.setViewMode('mono');
            await waitRoomReady14('cozy_pink_bedroom');
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(true); }
            const occPose = { x: 0.55, y: -0.20, z: 0.85, yawDeg: 0, pitchDeg: -10, rollDeg: 0 };
            api.setHeadPose(occPose);
            if (typeof api.updateAvatar === 'function') {
              api.updateAvatar(lanId, { pos: [2.38, -1.8, -1.50], yawDeg: -28 });
              api.updateAvatar(ohId, { pos: [-1.67, -1.8, -1.25], yawDeg: 26, animation: 'wave', expression: 'happy' });
            }
            await sd.setViewConfig({
              environmentId: 'cozy_pink_bedroom',
              viewMode: 'mono',
              videoBgRemoved: true,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...occPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const avOccPng = await captureEvalPngDataUrl();
            const avOccFile = targetClip + '__avatars_cutout_occlusion_mono.png';
            const avOccUp = await uploadPng(avOccFile, avOccPng);
            const pssAfterAvOcc = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAvOcc = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;

            // (d) cl_alpine_deck (non-full3dArch depth-shell room!) videoBgRemoved = true with avatars placed behind teak lounge chairs
            //     verifying roomShellDepthLayerPipeline + encodeRoomMeshesDepthOnly on real Apple Metal GPU!
            await waitRoomReady14('cl_alpine_deck');
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(true); }
            const deckOccPose = { x: 0.0, y: 0.0, z: 0.85, yawDeg: 0, pitchDeg: -10, rollDeg: 0 };
            api.setHeadPose(deckOccPose);
            if (typeof api.updateAvatar === 'function') {
              api.updateAvatar(ohId, { pos: [-1.95, -1.35, -1.35], yawDeg: 26, animation: 'wave', expression: 'happy' });
              api.updateAvatar(lanId, { pos: [2.05, -1.35, -1.10], yawDeg: -26 });
            }
            await sd.setViewConfig({
              environmentId: 'cl_alpine_deck',
              viewMode: 'mono',
              videoBgRemoved: true,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...deckOccPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const avDeckOccPng = await captureEvalPngDataUrl();
            const avDeckOccFile = targetClip + '__avatars_deck_cutout_occlusion_mono.png';
            const avDeckOccUp = await uploadPng(avDeckOccFile, avDeckOccPng);

            // (e) cl_rain_reading_room (v2.3.54): lan_static standing beside spatial video in front of rainy glass window + exterior trees
            //     captured from BOTH center & shifted camera poses to verify on physical Apple Metal GPU:
            //     (1) zero green tree reflection / zero metallic chrome cast on skin & silk robes,
            //     (2) warm bright HDR portrait exposure, and
            //     (3) single-layer continuous rainy glass window & black mullions (zero dual-layer overlap on camera move).
            await api.setViewMode('mono');
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
            await waitRoomReady14('cl_rain_reading_room');
            if (typeof api.updateAvatar === 'function') {
              api.updateAvatar(lanId, { pos: [0.62, -1.35, -1.28], yawDeg: -18, scale: 1.0, visible: true });
              api.updateAvatar(ohId, { pos: [-1.10, -1.35, -1.35], yawDeg: 22, scale: 1.0, visible: false, animation: 'idle' });
            }
            const rainCenterPose = { x: 0.0, y: -0.05, z: 0.55, yawDeg: 0, pitchDeg: -6, rollDeg: 0 };
            api.setHeadPose(rainCenterPose);
            const rRainCenter = await sd.setViewConfig({
              environmentId: 'cl_rain_reading_room',
              viewMode: 'mono',
              videoBgRemoved: false,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...rainCenterPose },
              manualOffset: { clear: true }
            });
            await waitAvatarsLoaded14(['lan_static'], 10000);
            await settleFrames(10);
            const avRainCenterPng = await captureEvalPngDataUrl();
            const avRainCenterFile = targetClip + '__avatars_rain_room_center_mono.png';
            const avRainCenterUp = await uploadPng(avRainCenterFile, avRainCenterPng);
            const rRainSnap = await sd.setViewConfig({ environmentId: 'cl_rain_reading_room', viewMode: 'mono' });
            const rainPs = (rRainSnap && rRainSnap.poseState) ? rRainSnap.poseState : ((rRainCenter && rRainCenter.poseState) ? rRainCenter.poseState : null);
            const rainRoomLoadedOk = Boolean(
              rainPs &&
              rainPs.activePanoKey === 'cl_rain_reading_room' &&
              rainPs.panoLoaded === true &&
              rainPs.aliveLoaded === true
            );

            const rainShiftedPose = { x: 0.52, y: -0.05, z: 0.05, yawDeg: 6, pitchDeg: -6, rollDeg: 0 };
            api.setHeadPose(rainShiftedPose);
            await sd.setViewConfig({
              environmentId: 'cl_rain_reading_room',
              viewMode: 'mono',
              videoBgRemoved: false,
              showAvatarsInVr: true,
              envDim: 1.0,
              showFrustumWalls: false,
              manualHeadPose: { ...rainShiftedPose },
              manualOffset: { clear: true }
            });
            await settleFrames(10);
            const avRainShiftedPng = await captureEvalPngDataUrl();
            const avRainShiftedFile = targetClip + '__avatars_rain_room_shifted_mono.png';
            const avRainShiftedUp = await uploadPng(avRainShiftedFile, avRainShiftedPng);
            const pssAfterAvRainRoom = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.physFootprintMb : null;
            const memAfterAvRainRoom = window.__LAST_NATIVE_CAPTURE_METRICS__ ? window.__LAST_NATIVE_CAPTURE_METRICS__.memoryBreakdown : null;
            const rainRoomCenterDiffersShifted = Boolean(avRainCenterPng && avRainShiftedPng && avRainCenterPng !== avRainShiftedPng);

            // Cleanly clear eval avatars & restore neutral state
            if (typeof api.clearAvatars === 'function') { api.clearAvatars(); }
            await sd.setSceneAvatars({ showInVr: true, manifestRev: '20261215-v2354', avatars: [] });
            if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
            await sd.setViewConfig({
              environmentId: 'cl_alpine_deck',
              viewMode: 'mono',
              videoBgRemoved: false,
              envDim: 1.0,
              manualHeadPose: { clear: true },
              manualOffset: { clear: true }
            });
            await api.setViewMode('mono');
            api.setEnvironment('cl_alpine_deck');

            const nativeSpeechBridgeOk = Boolean(
              nativeSpeechNanSafeRes && nativeSpeechNanSafeRes.ok === true &&
              Number(nativeSpeechNanSafeRes.speechSeq) === 701 &&
              nativeSpeechSpeakRes && nativeSpeechSpeakRes.ok === true &&
              nativeSpeechSpeakRes.engine === 'avspeech' &&
              Number(nativeSpeechSpeakRes.speechSeq) === 702 &&
              nativeSpeechStopRes && nativeSpeechStopRes.ok === true
            );
            const bothAvatarsLoaded = loadedAvatarIds.includes('open_humanoid') && loadedAvatarIds.includes('lan_static');

            avatarsVistaRes = {
              skipped: false,
              ok: Boolean(
                bothAvatarsLoaded &&
                openHumanoidFromBundle &&
                nativeSpeechBridgeOk &&
                avMonoT0Up.saved &&
                avMonoT1Up.saved &&
                t0DiffersFromT1 &&
                avVillaSbsUp.saved &&
                villaVrShowAvatars &&
                avOccUp.saved &&
                avDeckOccUp.saved &&
                rainRoomLoadedOk &&
                avRainCenterUp.saved &&
                avRainShiftedUp.saved &&
                rainRoomCenterDiffersShifted
              ),
              bothAvatarsLoaded,
              loadedAvatarIds,
              avatarLoadSources,
              stateRoomReady: avStateRoomReady,
              stateAtT0: avStateT0,
              nativeMetricsT0: avNativeMetricsT0,
              openHumanoidFromBundle,
              nativeSpeechBridgeOk,
              nativeSpeechSpeakRes,
              nativeSpeechNanSafeRes,
              t0DiffersFromT1,
              villaVrShowAvatars,
              rainRoomLoadedOk,
              rainRoomCenterDiffersShifted,
              pssMbByStage: {
                afterAvMonoT0: pssAfterAvMonoT0,
                afterAvVillaSbs: pssAfterAvVillaSbs,
                afterAvOcc: pssAfterAvOcc,
                afterAvRainRoom: pssAfterAvRainRoom
              },
              memoryBreakdownByStage: {
                afterAvMonoT0: memAfterAvMonoT0,
                afterAvVillaSbs: memAfterAvVillaSbs,
                afterAvOcc: memAfterAvOcc,
                afterAvRainRoom: memAfterAvRainRoom
              },
              frames: {
                bedroomMonoT0: avMonoT0Up.saved ? avMonoT0File : null,
                bedroomMonoT1: avMonoT1Up.saved ? avMonoT1File : null,
                villaVrSbs: avVillaSbsUp.saved ? avVillaSbsFile : null,
                cutoutOcclusionMono: avOccUp.saved ? avOccFile : null,
                deckCutoutOcclusionMono: avDeckOccUp.saved ? avDeckOccFile : null,
                rainRoomCenterMono: avRainCenterUp.saved ? avRainCenterFile : null,
                rainRoomShiftedMono: avRainShiftedUp.saved ? avRainShiftedFile : null
              }
            };
          } catch (avErr) {
            try { await sd.stopAvatarSpeech(); } catch (_e0) {}
            try { if (typeof api.clearAvatars === 'function') { api.clearAvatars(); } } catch (_e0b) {}
            try { await sd.setSceneAvatars({ showInVr: true, avatars: [] }); } catch (_e1) {}
            try {
              if (typeof api.setVideoBgRemoved === 'function') { api.setVideoBgRemoved(false); }
              await sd.setViewConfig({ environmentId: 'cl_alpine_deck', viewMode: 'mono', videoBgRemoved: false, manualHeadPose: { clear: true } });
            } catch (_e2) {}
            avatarsVistaRes = { skipped: false, ok: false, error: String(avErr && avErr.message || avErr) };
          }
        }
        scenarios.ios_avatars_and_exterior_vista = avatarsVistaRes;

        return JSON.stringify({ ok: true, scenarios });
        """
    }

    private static func jsonStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
              let str = String(data: data, encoding: .utf8),
              str.count >= 4 else {
            return "\"\""
        }
        return String(str.dropFirst().dropLast())
    }
}
