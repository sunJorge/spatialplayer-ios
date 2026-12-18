import Foundation
import Darwin
import UIKit
import CoreImage
import ImageIO
import WebKit
import AVFoundation
import ARKit
import CoreMotion
import simd
import Capacitor

/**
 * SpatialPosePlugin — Capacitor 8 iOS Native 6DoF Pose & High-Rate IMU Plugin (WO-12).
 *
 * Implements the exact cross-platform contract shared with Android (`SpatialPosePlugin.kt`):
 *
 * Methods:
 *   - `getStatus()`
 *   - `start({ mode: "world" | "replay" | "imu", record?, poses?, url?, holdFinal?, loop?, useHardwareImu? })`
 *   - `stop()` -> `{ stopped: true, recordedCount }`
 *   - `exportRecording({ clear? })` -> `{ schema: "spatial_pose_recording/1", mode, recording, count, durationMs, poses }`
 *
 * Events:
 *   - `pose`: `{ t (ms monotonic), position: [x, y, z] (m), orientation: [qx, qy, qz, qw], trackingState, trackingFailureReason, poseHz }`
 *             Right-handed coordinate system, +Y up, already transformed to landscape display orientation.
 *   - `imu` : `{ t (ms monotonic), omega: [wx, wy, wz] (rad/s), rotationRate: [wx, wy, wz], imuHz, samples: [[t, wx, wy, wz], ...] }`
 *             CoreMotion gyroscope sampled at >= 100Hz (target 200Hz) in landscape right-handed +Y up frame,
 *             micro-batched (4 samples per event) to cut main-thread bridge dispatches by 75%.
 */
public protocol SpatialNativePoseConsumer: AnyObject {
    func onNativePoseSample(
        monoMs: Double,
        cameraTimestampMs: Double,
        coordinateSystem: String,
        px: Double,
        py: Double,
        pz: Double,
        qx: Double,
        qy: Double,
        qz: Double,
        qw: Double,
        trackingState: String,
        failureReason: String,
        poseHz: Double,
        relocalized: Bool,
        dof: Int
    )
    func onNativeImuSample(
        tMs: Double,
        wx: Double,
        wy: Double,
        wz: Double,
        linAccMag: Double,
        imuHz: Double
    )
    func onNativeTrackingReset(reason: String, mode: String)
    var prefersDirectNativePoseOnly: Bool { get }
}

public extension SpatialNativePoseConsumer {
    var prefersDirectNativePoseOnly: Bool { false }
}

@objc(SpatialPosePlugin)
public class SpatialPosePlugin: CAPPlugin, CAPBridgedPlugin, ARSessionDelegate {

    public let identifier = "SpatialPosePlugin"
    public let jsName = "SpatialPose"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportRecording", returnType: CAPPluginReturnPromise)
    ]

    private static let targetImuIntervalSec: TimeInterval = 1.0 / 200.0 // 200Hz (>= 100Hz requirement)
    private static let targetDeviceMotionIntervalSec: TimeInterval = 1.0 / 60.0 // 60Hz gravity-fused 3DoF
    private static let maxRecordedPoses: Int = 36_000 // ~10 min at 60Hz

    private struct ReplaySample {
        let tMs: Double
        let cameraTimestampMs: Double?
        let coordinateSystem: String
        let px: Double
        let py: Double
        let pz: Double
        let qx: Double
        let qy: Double
        let qz: Double
        let qw: Double
        let trackingState: String
        let failureReason: String
    }

    private struct RecordedPoseFrame {
        let relMs: Double
        let monoMs: Double
        let cameraTimestampMs: Double
        let coordinateSystem: String
        let px: Double
        let py: Double
        let pz: Double
        let qx: Double
        let qy: Double
        let qz: Double
        let qw: Double
        let trackingState: String
        let failureReason: String
        let poseHz: Double
    }

    // MARK: - Device Machine Detection & TrueDepth Camera-to-Screen-Center Offsets (WO-22)

    private static let cachedDeviceMachine: String = readDeviceMachineIdentifier()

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

    /**
     * Physical vector in meters from the active OLED/LCD display center to the TrueDepth
     * front-camera optical center in Portrait screen coordinates:
     *   +X = portrait right, +Y = portrait up (toward top notch / Dynamic Island), +Z = out of screen.
     *
     * Fallback for unrecognized iPhones/iPads defaults to `SIMD3<Float>(0.0, 0.0650, 0.0)`
     * (centered horizontally, 65.0 mm above display center).
     */
    public static func portraitCameraOffsetMeters(forMachine model: String) -> SIMD3<Float> {
        switch model {
        case "iPhone13,2", "iPhone13,3": // iPhone 12 / 12 Pro (6.1")
            return SIMD3<Float>(0.0072, 0.0655, 0.0)
        case "iPhone13,1": // iPhone 12 mini (5.4")
            return SIMD3<Float>(0.0072, 0.0585, 0.0)
        case "iPhone13,4": // iPhone 12 Pro Max (6.7")
            return SIMD3<Float>(0.0072, 0.0725, 0.0)
        case "iPhone14,5", "iPhone14,2": // iPhone 13 / 13 Pro (6.1")
            return SIMD3<Float>(-0.0055, 0.0660, 0.0)
        case "iPhone14,4": // iPhone 13 mini (5.4")
            return SIMD3<Float>(-0.0055, 0.0590, 0.0)
        case "iPhone14,3": // iPhone 13 Pro Max (6.7")
            return SIMD3<Float>(-0.0055, 0.0730, 0.0)
        case "iPhone14,7": // iPhone 14 (6.1")
            return SIMD3<Float>(-0.0055, 0.0660, 0.0)
        case "iPhone14,8": // iPhone 14 Plus (6.7")
            return SIMD3<Float>(-0.0055, 0.0730, 0.0)
        case "iPhone15,2", "iPhone15,4", "iPhone16,1", "iPhone17,1", "iPhone17,3":
            // iPhone 14 Pro / 15 / 15 Pro / 16 / 16 Pro (6.1" Dynamic Island)
            return SIMD3<Float>(0.0050, 0.0625, 0.0)
        case "iPhone15,3", "iPhone15,5", "iPhone16,2", "iPhone17,2", "iPhone17,4":
            // iPhone 14 Pro Max / 15 Plus / 15 Pro Max / 16 Plus / 16 Pro Max (6.7"-6.9" Dynamic Island)
            return SIMD3<Float>(0.0050, 0.0700, 0.0)
        default:
            // Documented fallback for all other iPhones/iPads: 65.0 mm above portrait screen center
            return SIMD3<Float>(0.0, 0.0650, 0.0)
        }
    }

    /**
     * Rotates the portrait camera-to-screen-center offset into active UI screen coordinates
     * (`+X_scr` = screen right, `+Y_scr` = screen up, `+Z_scr` = out of screen toward viewer).
     */
    public static func screenCameraOffsetMeters(
        forMachine model: String,
        orientation: UIInterfaceOrientation
    ) -> SIMD3<Float> {
        let p = portraitCameraOffsetMeters(forMachine: model)
        switch orientation {
        case .landscapeRight:
            // Notch on user's LEFT, charging port on user's RIGHT
            return SIMD3<Float>(-p.y, p.x, p.z)
        case .landscapeLeft:
            // Notch on user's RIGHT, charging port on user's LEFT
            return SIMD3<Float>(p.y, -p.x, p.z)
        case .portrait:
            return SIMD3<Float>(p.x, p.y, p.z)
        case .portraitUpsideDown:
            return SIMD3<Float>(-p.x, -p.y, p.z)
        default:
            return SIMD3<Float>(-p.y, p.x, p.z)
        }
    }

    // MARK: - Private LAN Host Validator (Matches Android SpatialPosePlugin.isPrivateLanHost)

    @objc public static func isPrivateLanHost(_ rawHost: String?) -> Bool {
        guard let raw = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !raw.isEmpty else {
            return false
        }
        if raw == "localhost" || raw == "127.0.0.1" || raw.hasSuffix(".local") {
            return true
        }
        let parts = raw.split(separator: ".")
        guard parts.count == 4,
              let o0 = Int(parts[0]),
              let o1 = Int(parts[1]),
              let o2 = Int(parts[2]),
              let o3 = Int(parts[3]),
              (0...255).contains(o2),
              (0...255).contains(o3) else {
            return false
        }
        if o0 == 10 && (0...255).contains(o1) { return true }
        if o0 == 192 && o1 == 168 { return true }
        if o0 == 172 && (16...31).contains(o1) { return true }
        if o0 == 127 && (0...255).contains(o1) { return true }
        return false
    }

    private static func monotonicMs() -> Double {
        return ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private static func finiteOrDefault(_ v: Double, _ fallback: Double = 0.0) -> Double {
        return v.isFinite ? v : fallback
    }

    private static func asDouble(_ anyVal: Any?, _ fallback: Double = 0.0) -> Double {
        if let d = anyVal as? Double { return finiteOrDefault(d, fallback) }
        if let n = anyVal as? NSNumber { return finiteOrDefault(n.doubleValue, fallback) }
        if let s = anyVal as? String, let d = Double(s) { return finiteOrDefault(d, fallback) }
        return fallback
    }

    // MARK: - Native Queues & Sensors

    private let arQueue = DispatchQueue(label: "com.antigravity.spatialplayer.arkit", qos: .userInteractive)
    private let replayQueue = DispatchQueue(label: "com.antigravity.spatialplayer.replay", qos: .userInteractive)
    private let imuQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.antigravity.spatialplayer.imu200hz"
        q.maxConcurrentOperationCount = 1
        q.qualityOfService = .userInteractive
        return q
    }()

    private let motionManager = CMMotionManager()
    private var arSession: ARSession?

    private let stateLock = NSLock()
    private var sessionToken: Int64 = 0
    private var running: Bool = false
    private var wasRunningBeforePause: Bool = false
    private var pausedMode: String = "world"
    private var activeMode: String = "idle"
    private var currentTrackingState: String = "stopped"
    private var currentFailureReason: String = "none"
    private var lastErrorMessage: String? = nil
    private var arSessionActive: Bool = false
    private var deviceMotion3DofActive: Bool = false
    private var hasLast3DofQuat: Bool = false
    private var last3DofQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)

    private var measuredPoseHz: Double = 0.0
    private var measuredImuHz: Double = 0.0
    private var poseWindowStartMs: Double = 0.0
    private var poseWindowFrames: Int = 0
    private var lastCameraFrameTimestamp: TimeInterval = -1.0

    private var imuWindowStartSec: TimeInterval = 0.0
    private var imuWindowSamples: Int = 0
    private var imuBatchSamples: [[Double]] = []
    private var hasLinAccSample: Bool = false
    private var lastLinAccX: Double = 0.0
    private var lastLinAccY: Double = 0.0
    private var lastLinAccZ: Double = 0.0
    private var lastLinAccMag: Double = 0.0
    private var lastBridgePoseEmitMs: Double = 0.0
    private var lastBridgePoseState: String = ""
    private var lastBridgePoseReason: String = ""
    private var lastBridgePoseDof: Int = -1
    private var linAccOnlyStreamActive: Bool = false
    private var lastRawGyroDev: SIMD3<Double> = .zero
    private var lastRawGyroTsSec: TimeInterval = 0.0
    private var hwGyroBiasDev: SIMD3<Double> = .zero
    private var hasHwGyroBias: Bool = false

    private var replayLoopActive: Bool = false
    private var replayCompleted: Bool = false
    private var replayProgress: Int = 0
    private var replayTotal: Int = 0

    private var cachedInterfaceOrientation: UIInterfaceOrientation = .landscapeRight
    private var cachedLandscapeLeft: Bool = false
    private var prevTrackingWasLimited: Bool = false
    private var relocalizedEmitCountdown: Int = 0
    private var lifecycleObservers: [NSObjectProtocol] = []

    public weak var nativePoseConsumer: SpatialNativePoseConsumer?

    private let recordLock = NSLock()
    private var recordedPoses: [RecordedPoseFrame] = []
    private var recordingEnabled: Bool = false
    private var recordStartMonoMs: Double = 0.0
    private var lastRecordedMode: String = "none"

    // MARK: - Plugin Lifecycle

    public override func load() {
        super.load()
        DispatchQueue.main.async { [weak self] in
            UIDevice.current.beginGeneratingDeviceOrientationNotifications()
            self?.refreshInterfaceOrientationOnMain()
        }

        let nc = NotificationCenter.default
        lifecycleObservers.append(
            nc.addObserver(forName: UIDevice.orientationDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.refreshInterfaceOrientationOnMain()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                    self?.refreshInterfaceOrientationOnMain()
                }
            }
        )
        lifecycleObservers.append(
            nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.handleAppWillResignActive()
            }
        )
        lifecycleObservers.append(
            nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.refreshInterfaceOrientationOnMain()
                self?.handleAppDidBecomeActive()
            }
        )
    }

    deinit {
        for obs in lifecycleObservers {
            NotificationCenter.default.removeObserver(obs)
        }
        lifecycleObservers.removeAll()
        stopAllTracking()
    }

    public func refreshInterfaceOrientationNow() {
        if Thread.isMainThread {
            refreshInterfaceOrientationOnMain()
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.refreshInterfaceOrientationOnMain()
            }
        }
    }

    private func refreshInterfaceOrientationOnMain() {
        var orientation: UIInterfaceOrientation = .landscapeRight
        if let winScene = bridge?.viewController?.view.window?.windowScene,
           winScene.interfaceOrientation != .unknown {
            orientation = winScene.interfaceOrientation
        } else if let firstScene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
                  firstScene.interfaceOrientation != .unknown {
            orientation = firstScene.interfaceOrientation
        }
        let isLeft = (orientation == .landscapeLeft)
        stateLock.lock()
        cachedInterfaceOrientation = orientation
        cachedLandscapeLeft = isLeft
        stateLock.unlock()
    }

    private func isLandscapeLeft() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return cachedLandscapeLeft
    }

    // MARK: - WKWebView Private LAN Self-Signed TLS Auto-Trust

    public override func handleWKWebViewURLAuthenticationChallenge(
        _ challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) -> Bool {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           SpatialPosePlugin.isPrivateLanHost(challenge.protectionSpace.host),
           let serverTrust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
            return true
        }
        return false
    }

    // MARK: - Capacitor Plugin Methods

    @objc func getStatus(_ call: CAPPluginCall) {
        call.resolve(buildStatusDictionary())
    }

    @objc func exportRecording(_ call: CAPPluginCall) {
        let clearAfter = call.getBool("clear", false)
        let framesSnapshot: [RecordedPoseFrame]
        let modeSnap: String
        let isRecSnap: Bool

        recordLock.lock()
        framesSnapshot = recordedPoses
        modeSnap = lastRecordedMode
        isRecSnap = recordingEnabled
        if clearAfter {
            recordedPoses.removeAll(keepingCapacity: false)
        }
        recordLock.unlock()

        var posesList: [[String: Any]] = []
        posesList.reserveCapacity(framesSnapshot.count)
        for f in framesSnapshot {
            posesList.append([
                "t": f.relMs,
                "monoMs": f.monoMs,
                "cameraTimestampMs": f.cameraTimestampMs,
                "coordinateSystem": f.coordinateSystem,
                "position": [f.px, f.py, f.pz],
                "orientation": [f.qx, f.qy, f.qz, f.qw],
                "trackingState": f.trackingState,
                "trackingFailureReason": f.failureReason,
                "poseHz": f.poseHz
            ])
        }

        let durationMs = framesSnapshot.last?.relMs ?? 0.0
        call.resolve([
            "schema": "spatial_pose_recording/1",
            "mode": modeSnap,
            "recording": isRecSnap,
            "count": framesSnapshot.count,
            "durationMs": durationMs,
            "poses": posesList
        ])
    }

    @objc func start(_ call: CAPPluginCall) {
        let mode = call.getString("mode", "world").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let recordReq = call.getBool("record", false)

        if mode != "replay" && !recordReq {
            stateLock.lock()
            let alreadyActiveSameMode = running
                && activeMode == mode
                && (((mode == "world" || mode == "face") && arSessionActive)
                    || (mode == "imu_3dof" && deviceMotion3DofActive))
            stateLock.unlock()
            recordLock.lock()
            let wasRecording = recordingEnabled
            recordLock.unlock()
            if alreadyActiveSameMode && !wasRecording {
                DispatchQueue.main.async { [weak self] in
                    self?.refreshInterfaceOrientationOnMain()
                }
                call.resolve(buildStatusDictionary())
                return
            }
        }

        stopActiveLoopsForRestart()

        stateLock.lock()
        sessionToken &+= 1
        let token = sessionToken
        activeMode = mode
        lastErrorMessage = nil
        running = true
        replayCompleted = false
        replayProgress = 0
        replayTotal = 0
        stateLock.unlock()

        configureRecordingSession(enable: recordReq, mode: mode)

        DispatchQueue.main.async { [weak self] in
            self?.refreshInterfaceOrientationOnMain()
        }

        if mode == "replay" {
            let inlinePoses = call.getArray("poses")
            let replayUrl = call.getString("url")?.trimmingCharacters(in: .whitespacesAndNewlines)
            let holdFinal = call.getBool("holdFinal", true)
            let loopReplay = call.getBool("loop", false)
            let useHardwareImu = call.getBool("useHardwareImu", false)

            if useHardwareImu {
                startImuStream()
            }

            let hasInline = (inlinePoses != nil && !(inlinePoses?.isEmpty ?? true))
            let hasUrl = (replayUrl != nil && !(replayUrl?.isEmpty ?? true))
            if !hasInline && !hasUrl {
                stateLock.lock()
                running = false
                currentTrackingState = "stopped"
                stateLock.unlock()
                call.reject("Replay mode requires non-empty `poses` array or `url`")
                return
            }

            stateLock.lock()
            currentTrackingState = "initializing"
            replayLoopActive = true
            stateLock.unlock()

            startPoseReplay(
                token: token,
                inlinePoses: inlinePoses,
                replayUrl: replayUrl,
                holdFinal: holdFinal,
                loopReplay: loopReplay
            )
            call.resolve(buildStatusDictionary())
            return
        }

        // Start >=100Hz CoreMotion gyroscope stream in world / imu / imu_3dof modes ONLY (G4D-C08/I01);
        // single-eye face mode uses pure screen_center eye coordinates with zero gyro stacking/drift (imuHz = 0).
        if mode != "face" {
            startImuStream()
        } else {
            stopImuStream()
        }

        if mode == "imu_3dof" {
            startDeviceMotion3DofTracking(token: token)
            call.resolve(buildStatusDictionary())
            return
        }

        if mode != "world" && mode != "face" {
            stateLock.lock()
            currentTrackingState = motionManager.isGyroAvailable ? "imu_only" : "unavailable"
            stateLock.unlock()
            call.resolve(buildStatusDictionary())
            return
        }

        if mode == "face" {
            guard ARFaceTrackingConfiguration.isSupported else {
                stateLock.lock()
                currentTrackingState = "face_unsupported"
                currentFailureReason = "face_mesh_unsupported"
                stateLock.unlock()
                let monoNowMs = SpatialPosePlugin.monotonicMs()
                emitPoseEvent(
                    token: token,
                    monoMs: monoNowMs,
                    cameraTimestampMs: monoNowMs,
                    coordinateSystem: "screen_center",
                    px: 0.0,
                    py: 0.0,
                    pz: 0.0,
                    qx: 0.0,
                    qy: 0.0,
                    qz: 0.0,
                    qw: 1.0,
                    stateStr: "face_unsupported",
                    reasonStr: "face_mesh_unsupported",
                    poseHz: 0.0
                )
                call.resolve(buildStatusDictionary())
                return
            }
        } else {
            guard ARWorldTrackingConfiguration.isSupported else {
                stateLock.lock()
                currentTrackingState = "unavailable"
                stateLock.unlock()
                call.resolve(buildStatusDictionary())
                return
            }
        }

        let authStatus = AVCaptureDevice.authorizationStatus(for: .video)
        switch authStatus {
        case .authorized:
            startArKitTracking(token: token, mode: mode)
            call.resolve(buildStatusDictionary())
        case .notDetermined:
            if SpatialGameLoopRunner.shared.isEvalActive {
                stateLock.lock()
                currentTrackingState = "permission_denied"
                currentFailureReason = "eval_skip_camera_prompt"
                stateLock.unlock()
                call.resolve(buildStatusDictionary())
                return
            }
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard let self = self else { return }
                if granted {
                    self.startArKitTracking(token: token, mode: mode)
                } else {
                    self.stateLock.lock()
                    if self.sessionToken == token {
                        self.currentTrackingState = "permission_denied"
                    }
                    self.stateLock.unlock()
                }
                call.resolve(self.buildStatusDictionary())
            }
        case .denied, .restricted:
            stateLock.lock()
            currentTrackingState = "permission_denied"
            stateLock.unlock()
            call.resolve(buildStatusDictionary())
        @unknown default:
            stateLock.lock()
            currentTrackingState = "unavailable"
            stateLock.unlock()
            call.resolve(buildStatusDictionary())
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        stateLock.lock()
        wasRunningBeforePause = false
        stateLock.unlock()

        stopAllTracking()

        recordLock.lock()
        let recCount = recordedPoses.count
        recordLock.unlock()

        call.resolve([
            "stopped": true,
            "recordedCount": recCount
        ])
    }

    // MARK: - App Pause / Resume Handling

    private func handleAppWillResignActive() {
        stateLock.lock()
        let shouldPause = running && (activeMode == "world" || activeMode == "face" || activeMode == "imu_3dof")
        wasRunningBeforePause = shouldPause
        if shouldPause {
            pausedMode = activeMode
        }
        stateLock.unlock()

        if shouldPause {
            stopAllTracking()
        }
    }

    private func handleAppDidBecomeActive() {
        stateLock.lock()
        let shouldResume = wasRunningBeforePause && !running
        let resumeMode = pausedMode
        if shouldResume {
            wasRunningBeforePause = false
            sessionToken &+= 1
            running = true
            activeMode = resumeMode
        }
        let token = sessionToken
        stateLock.unlock()

        if shouldResume {
            if resumeMode != "face" {
                startImuStream()
            } else {
                stopImuStream()
            }
            if resumeMode == "imu_3dof" {
                startDeviceMotion3DofTracking(token: token)
                return
            }
            let modeSupported = (resumeMode == "face")
                ? ARFaceTrackingConfiguration.isSupported
                : ARWorldTrackingConfiguration.isSupported
            if modeSupported && AVCaptureDevice.authorizationStatus(for: .video) == .authorized {
                startArKitTracking(token: token, mode: resumeMode)
            }
        }
    }

    // MARK: - Status Inspection

    private func cameraPermissionString() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return "granted"
        case .denied, .restricted:
            return "denied"
        case .notDetermined:
            return "prompt"
        @unknown default:
            return "prompt"
        }
    }

    private func buildStatusDictionary() -> [String: Any] {
        let arkitSupported = ARWorldTrackingConfiguration.isSupported
        let faceSupported = ARFaceTrackingConfiguration.isSupported
        let availability = arkitSupported ? "SUPPORTED_INSTALLED" : "UNSUPPORTED_DEVICE_NOT_CAPABLE"
        let camPerm = cameraPermissionString()
        let gyroAvail = motionManager.isGyroAvailable
        let imu3DofAvail = motionManager.isDeviceMotionAvailable

        recordLock.lock()
        let recEnabled = recordingEnabled
        let recCount = recordedPoses.count
        recordLock.unlock()

        stateLock.lock()
        let isRunning = running
        let modeStr = activeMode
        let tState = (!arkitSupported && !faceSupported && !imu3DofAvail && !isRunning) ? "unavailable" : currentTrackingState
        let fReason = currentFailureReason
        let pHz = measuredPoseHz
        let iHz = measuredImuHz
        let repDone = replayCompleted
        let repProg = replayProgress
        let repTot = replayTotal
        let errMsg = lastErrorMessage
        stateLock.unlock()

        let coordSys = (modeStr == "face") ? "screen_center" : "landscape_rh_yup"
        let dofVal: Int
        if isRunning && modeStr == "imu_3dof" {
            dofVal = 3
        } else if isRunning && (modeStr == "world" || modeStr == "face") && tState == "tracking" {
            dofVal = 6
        } else {
            dofVal = 0
        }

        var out: [String: Any] = [
            "platform": "ios",
            "arSupported": arkitSupported,
            "arInstalled": arkitSupported,
            "arkitSupported": arkitSupported,
            "arkitInstalled": arkitSupported,
            "faceSupported": faceSupported,
            "imu3dofSupported": imu3DofAvail,
            "headsetPoseSupported": false,
            "dof": dofVal,
            "coordinateSystem": coordSys,
            "deviceModel": SpatialPosePlugin.cachedDeviceMachine,
            "availability": availability,
            "cameraPermission": camPerm,
            "gyroscopeAvailable": gyroAvail,
            "linearAccelerationAvailable": imu3DofAvail,
            "running": isRunning,
            "mode": modeStr,
            "trackingState": tState,
            "trackingFailureReason": fReason,
            "poseHz": pHz,
            "imuHz": iHz,
            "recording": recEnabled,
            "recordedCount": recCount,
            "replayCompleted": repDone,
            "replayProgress": repProg,
            "replayTotal": repTot
        ]
        if let errMsg = errMsg {
            out["error"] = errMsg
        }
        return out
    }

    // MARK: - Recording & Bridge Event Dispatch

    private func configureRecordingSession(enable: Bool, mode: String) {
        recordLock.lock()
        recordingEnabled = enable
        if enable {
            recordedPoses.removeAll(keepingCapacity: true)
            recordStartMonoMs = 0.0
            lastRecordedMode = mode
        }
        recordLock.unlock()
    }

    private func recordEmittedPoseIfEnabled(
        monoMs: Double,
        cameraTimestampMs: Double,
        coordinateSystem: String,
        px: Double,
        py: Double,
        pz: Double,
        qx: Double,
        qy: Double,
        qz: Double,
        qw: Double,
        stateStr: String,
        reasonStr: String,
        poseHz: Double
    ) {
        recordLock.lock()
        defer { recordLock.unlock() }
        guard recordingEnabled else { return }
        if recordStartMonoMs == 0.0 {
            recordStartMonoMs = monoMs
        }
        guard recordedPoses.count < SpatialPosePlugin.maxRecordedPoses else { return }
        let relMs = max(0.0, monoMs - recordStartMonoMs)
        recordedPoses.append(
            RecordedPoseFrame(
                relMs: relMs,
                monoMs: monoMs,
                cameraTimestampMs: cameraTimestampMs,
                coordinateSystem: coordinateSystem,
                px: px,
                py: py,
                pz: pz,
                qx: qx,
                qy: qy,
                qz: qz,
                qw: qw,
                trackingState: stateStr,
                failureReason: reasonStr,
                poseHz: poseHz
            )
        )
    }

    private func dispatchBridgeEvent(_ eventName: String, token: Int64?, payload: [String: Any]) {
        let targetQueue = (bridge as? CapacitorBridge)?.dispatchQueue ?? DispatchQueue.main
        targetQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let active = self.running && (token == nil || self.sessionToken == token)
            self.stateLock.unlock()
            guard active else { return }
            if self.hasListeners(eventName) {
                self.notifyListeners(eventName, data: payload)
            }
        }
    }

    private func emitPoseEvent(
        token: Int64,
        monoMs: Double,
        cameraTimestampMs: Double,
        coordinateSystem: String,
        px: Double,
        py: Double,
        pz: Double,
        qx: Double,
        qy: Double,
        qz: Double,
        qw: Double,
        stateStr: String,
        reasonStr: String,
        poseHz: Double,
        relocalized: Bool = false,
        dof: Int = 6
    ) {
        stateLock.lock()
        let active = running && sessionToken == token
        let scanActive = roomScanOverrideActive
        let modeSnap = activeMode
        stateLock.unlock()
        guard active else { return }

        recordEmittedPoseIfEnabled(
            monoMs: monoMs,
            cameraTimestampMs: cameraTimestampMs,
            coordinateSystem: coordinateSystem,
            px: px,
            py: py,
            pz: pz,
            qx: qx,
            qy: qy,
            qz: qz,
            qw: qw,
            stateStr: stateStr,
            reasonStr: reasonStr,
            poseHz: poseHz
        )

        let consumer = nativePoseConsumer
        consumer?.onNativePoseSample(
            monoMs: monoMs,
            cameraTimestampMs: cameraTimestampMs,
            coordinateSystem: coordinateSystem,
            px: px,
            py: py,
            pz: pz,
            qx: qx,
            qy: qy,
            qz: qz,
            qw: qw,
            trackingState: stateStr,
            failureReason: reasonStr,
            poseHz: poseHz,
            relocalized: relocalized,
            dof: dof
        )

        // When Native Metal V2 consumes 60Hz pose directly in Swift (and room scan / replay are inactive),
        // throttle WebView bridge "pose" IPC from 60Hz -> 1Hz heartbeat (+ immediate state/dof/relocalized transitions).
        let directOnly = (consumer?.prefersDirectNativePoseOnly == true) && !scanActive && (modeSnap != "replay")
        if directOnly {
            stateLock.lock()
            let stateChanged = relocalized
                || (stateStr != lastBridgePoseState)
                || (reasonStr != lastBridgePoseReason)
                || (dof != lastBridgePoseDof)
            let due = stateChanged || (lastBridgePoseEmitMs <= 0.0) || ((monoMs - lastBridgePoseEmitMs) >= 1000.0)
            if due {
                lastBridgePoseEmitMs = monoMs
                lastBridgePoseState = stateStr
                lastBridgePoseReason = reasonStr
                lastBridgePoseDof = dof
            }
            stateLock.unlock()
            if !due {
                return
            }
        }

        let payload: [String: Any] = [
            "t": monoMs,
            "cameraTimestampMs": cameraTimestampMs,
            "coordinateSystem": coordinateSystem,
            "position": [px, py, pz],
            "orientation": [qx, qy, qz, qw],
            "trackingState": stateStr,
            "trackingFailureReason": reasonStr,
            "poseHz": poseHz,
            "relocalized": relocalized,
            "dof": dof
        ]
        dispatchBridgeEvent("pose", token: token, payload: payload)
    }

    // MARK: - CoreMotion High-Rate (>=100Hz) Gyroscope Stream

    private func startImuStream() {
        guard motionManager.isGyroAvailable else { return }
        motionManager.stopGyroUpdates()

        stateLock.lock()
        imuWindowStartSec = 0.0
        imuWindowSamples = 0
        imuBatchSamples.removeAll(keepingCapacity: true)
        imuBatchSamples.reserveCapacity(4)
        hasLinAccSample = false
        lastLinAccX = 0.0
        lastLinAccY = 0.0
        lastLinAccZ = 0.0
        lastLinAccMag = 0.0
        lastRawGyroDev = .zero
        lastRawGyroTsSec = 0.0
        hwGyroBiasDev = .zero
        hasHwGyroBias = false
        let needAuxLinAcc = !deviceMotion3DofActive && motionManager.isDeviceMotionAvailable
        linAccOnlyStreamActive = needAuxLinAcc
        stateLock.unlock()

        if needAuxLinAcc {
            motionManager.deviceMotionUpdateInterval = 1.0 / 100.0
            motionManager.startDeviceMotionUpdates(using: .xArbitraryZVertical, to: imuQueue) { [weak self] dm, _ in
                guard let self = self, let dm = dm else { return }
                let g = 9.80665
                let axDev = SpatialPosePlugin.finiteOrDefault(dm.userAcceleration.x) * g
                let ayDev = SpatialPosePlugin.finiteOrDefault(dm.userAcceleration.y) * g
                let azDev = SpatialPosePlugin.finiteOrDefault(dm.userAcceleration.z) * g
                let calWx = SpatialPosePlugin.finiteOrDefault(dm.rotationRate.x)
                let calWy = SpatialPosePlugin.finiteOrDefault(dm.rotationRate.y)
                let calWz = SpatialPosePlugin.finiteOrDefault(dm.rotationRate.z)
                let dmTs = dm.timestamp
                self.stateLock.lock()
                // Cross-calibrate 200Hz raw CMGyroData bias against Apple's factory+runtime bias-calibrated
                // CMDeviceMotion.rotationRate (works even while moving, eliminating MEMS bias head-lock drift!)
                if self.lastRawGyroTsSec > 0.0 && abs(dmTs - self.lastRawGyroTsSec) <= 0.018 {
                    let calVec = SIMD3<Double>(calWx, calWy, calWz)
                    let estBias = self.lastRawGyroDev - calVec
                    let estMag = simd_length(estBias)
                    if estMag.isFinite && estMag < 0.25 {
                        if !self.hasHwGyroBias {
                            self.hwGyroBiasDev = estBias
                            self.hasHwGyroBias = true
                        } else {
                            self.hwGyroBiasDev += (estBias - self.hwGyroBiasDev) * 0.12
                        }
                    }
                }
                let uiOri = self.cachedInterfaceOrientation
                let ax: Double
                let ay: Double
                let az: Double = azDev
                switch uiOri {
                case .portrait:
                    ax = axDev; ay = ayDev
                case .portraitUpsideDown:
                    ax = -axDev; ay = -ayDev
                case .landscapeLeft:
                    ax = ayDev; ay = -axDev
                default:
                    ax = -ayDev; ay = axDev
                }
                let mag = sqrt(ax * ax + ay * ay + az * az)
                self.lastLinAccX = ax
                self.lastLinAccY = ay
                self.lastLinAccZ = az
                self.lastLinAccMag = mag.isFinite ? mag : 0.0
                self.hasLinAccSample = true
                self.stateLock.unlock()
            }
        }

        motionManager.gyroUpdateInterval = SpatialPosePlugin.targetImuIntervalSec
        motionManager.startGyroUpdates(to: imuQueue) { [weak self] gyroData, _ in
            guard let self = self, let gyroData = gyroData else { return }

            let tsSec = gyroData.timestamp > 0 ? gyroData.timestamp : ProcessInfo.processInfo.systemUptime

            // Convert portrait CoreMotion gyro (rad/s) into Landscape Right-Handed +Y Up frame:
            // UIInterfaceOrientation.landscapeRight (home on right = Android ROTATION_90): +X = -wy, +Y = +wx, +Z = +wz
            // UIInterfaceOrientation.landscapeLeft  (home on left  = Android ROTATION_270): +X = +wy, +Y = -wx, +Z = +wz
            let rawWxDev = SpatialPosePlugin.finiteOrDefault(gyroData.rotationRate.x)
            let rawWyDev = SpatialPosePlugin.finiteOrDefault(gyroData.rotationRate.y)
            let rawWzDev = SpatialPosePlugin.finiteOrDefault(gyroData.rotationRate.z)

            self.stateLock.lock()
            guard self.running else {
                self.stateLock.unlock()
                return
            }
            self.lastRawGyroDev = SIMD3<Double>(rawWxDev, rawWyDev, rawWzDev)
            self.lastRawGyroTsSec = tsSec
            let wxDev = self.hasHwGyroBias ? (rawWxDev - self.hwGyroBiasDev.x) : rawWxDev
            let wyDev = self.hasHwGyroBias ? (rawWyDev - self.hwGyroBiasDev.y) : rawWyDev
            let wzDev = self.hasHwGyroBias ? (rawWzDev - self.hwGyroBiasDev.z) : rawWzDev
            if self.imuWindowStartSec == 0.0 {
                self.imuWindowStartSec = tsSec
                self.imuWindowSamples = 0
            } else {
                self.imuWindowSamples += 1
                let elapsed = tsSec - self.imuWindowStartSec
                if elapsed >= 0.5 {
                    self.measuredImuHz = Double(self.imuWindowSamples) / elapsed
                    self.imuWindowStartSec = tsSec
                    self.imuWindowSamples = 0
                }
            }
            let currentImuHz = self.measuredImuHz
            let uiOri = self.cachedInterfaceOrientation
            let tokenSnap = self.sessionToken

            // Map portrait CoreMotion gyro (rad/s) accurately into active UI screen RH +Y up frame:
            //   .portrait:           (+wx, +wy, +wz)
            //   .portraitUpsideDown: (-wx, -wy, +wz)
            //   .landscapeRight:     (-wy, +wx, +wz)
            //   .landscapeLeft:      (+wy, -wx, +wz)
            let gx: Double
            let gy: Double
            let gz: Double = wzDev
            switch uiOri {
            case .portrait:
                gx = wxDev
                gy = wyDev
            case .portraitUpsideDown:
                gx = -wxDev
                gy = -wyDev
            case .landscapeLeft:
                gx = wyDev
                gy = -wxDev
            default:
                gx = -wyDev
                gy = wxDev
            }

            let tMs = tsSec * 1000.0
            let linAccMagForNative = self.hasLinAccSample ? self.lastLinAccMag : 0.0
            let scanActiveSnap = self.roomScanOverrideActive
            let consumer = self.nativePoseConsumer
            let directOnlyImu = (consumer?.prefersDirectNativePoseOnly == true) && !scanActiveSnap
            if directOnlyImu {
                if !self.imuBatchSamples.isEmpty {
                    self.imuBatchSamples.removeAll(keepingCapacity: true)
                }
                self.stateLock.unlock()
                consumer?.onNativeImuSample(
                    tMs: tMs,
                    wx: gx,
                    wy: gy,
                    wz: gz,
                    linAccMag: linAccMagForNative,
                    imuHz: currentImuHz
                )
                return
            }
            self.imuBatchSamples.append([tMs, gx, gy, gz])
            if self.imuBatchSamples.count < 4 {
                self.stateLock.unlock()
                consumer?.onNativeImuSample(
                    tMs: tMs,
                    wx: gx,
                    wy: gy,
                    wz: gz,
                    linAccMag: linAccMagForNative,
                    imuHz: currentImuHz
                )
                return
            }
            let batchToSend = self.imuBatchSamples
            self.imuBatchSamples = []
            self.imuBatchSamples.reserveCapacity(4)
            let linAccSnap: [Double]? = self.hasLinAccSample ? [self.lastLinAccX, self.lastLinAccY, self.lastLinAccZ] : nil
            let linAccMagSnap = self.hasLinAccSample ? self.lastLinAccMag : nil
            self.stateLock.unlock()

            consumer?.onNativeImuSample(
                tMs: tMs,
                wx: gx,
                wy: gy,
                wz: gz,
                linAccMag: linAccMagSnap ?? linAccMagForNative,
                imuHz: currentImuHz
            )

            let omega = [gx, gy, gz]
            if let linAcc = linAccSnap, let linAccMag = linAccMagSnap {
                let payload: [String: Any] = [
                    "t": tMs,
                    "omega": omega,
                    "rotationRate": omega,
                    "imuHz": currentImuHz,
                    "samples": batchToSend,
                    "linAcc": linAcc,
                    "linAccMag": linAccMag
                ]
                self.dispatchBridgeEvent("imu", token: tokenSnap, payload: payload)
            } else {
                let payload: [String: Any] = [
                    "t": tMs,
                    "omega": omega,
                    "rotationRate": omega,
                    "imuHz": currentImuHz,
                    "samples": batchToSend
                ]
                self.dispatchBridgeEvent("imu", token: tokenSnap, payload: payload)
            }
        }
    }

    private func stopImuStream() {
        motionManager.stopGyroUpdates()
        stateLock.lock()
        let stopAuxDm = linAccOnlyStreamActive && !deviceMotion3DofActive
        linAccOnlyStreamActive = false
        hasLinAccSample = false
        measuredImuHz = 0.0
        imuBatchSamples.removeAll(keepingCapacity: false)
        stateLock.unlock()
        if stopAuxDm {
            motionManager.stopDeviceMotionUpdates()
        }
    }

    // MARK: - CoreMotion Gravity-Fused 3DoF Orientation Stream (`imu_3dof`, Zero Camera Required)

    private func startDeviceMotion3DofTracking(token: Int64) {
        motionManager.stopDeviceMotionUpdates()
        guard motionManager.isDeviceMotionAvailable else {
            stateLock.lock()
            if sessionToken == token {
                deviceMotion3DofActive = false
                currentTrackingState = motionManager.isGyroAvailable ? "imu_only" : "unavailable"
                currentFailureReason = "none"
            }
            stateLock.unlock()
            return
        }

        stateLock.lock()
        deviceMotion3DofActive = true
        linAccOnlyStreamActive = false
        currentTrackingState = "tracking"
        currentFailureReason = "none"
        poseWindowStartMs = 0.0
        poseWindowFrames = 0
        hasLast3DofQuat = false
        stateLock.unlock()

        motionManager.deviceMotionUpdateInterval = SpatialPosePlugin.targetDeviceMotionIntervalSec
        motionManager.startDeviceMotionUpdates(using: .xArbitraryZVertical, to: imuQueue) { [weak self] motion, _ in
            guard let self = self, let motion = motion else { return }

            let monoNowMs = SpatialPosePlugin.monotonicMs()
            let cmQ = motion.attitude.quaternion
            let qCm = simd_quatf(
                ix: Float(cmQ.x),
                iy: Float(cmQ.y),
                iz: Float(cmQ.z),
                r: Float(cmQ.w)
            )
            let gAccel = 9.80665
            let axDev = SpatialPosePlugin.finiteOrDefault(motion.userAcceleration.x) * gAccel
            let ayDev = SpatialPosePlugin.finiteOrDefault(motion.userAcceleration.y) * gAccel
            let azDev = SpatialPosePlugin.finiteOrDefault(motion.userAcceleration.z) * gAccel

            self.stateLock.lock()
            guard self.running && self.deviceMotion3DofActive && self.sessionToken == token else {
                self.stateLock.unlock()
                return
            }
            let uiOri = self.cachedInterfaceOrientation
            let lax: Double
            let lay: Double
            let laz: Double = azDev
            switch uiOri {
            case .portrait:
                lax = axDev; lay = ayDev
            case .portraitUpsideDown:
                lax = -axDev; lay = -ayDev
            case .landscapeLeft:
                lax = ayDev; lay = -axDev
            default:
                lax = -ayDev; lay = axDev
            }
            let linMag = sqrt(lax * lax + lay * lay + laz * laz)
            self.lastLinAccX = lax
            self.lastLinAccY = lay
            self.lastLinAccZ = laz
            self.lastLinAccMag = linMag.isFinite ? linMag : 0.0
            self.hasLinAccSample = true
            if self.poseWindowStartMs == 0.0 {
                self.poseWindowStartMs = monoNowMs
                self.poseWindowFrames = 0
            } else {
                self.poseWindowFrames += 1
                let elapsedMs = monoNowMs - self.poseWindowStartMs
                if elapsedMs >= 500.0 {
                    self.measuredPoseHz = (Double(self.poseWindowFrames) * 1000.0) / elapsedMs
                    self.poseWindowStartMs = monoNowMs
                    self.poseWindowFrames = 0
                }
            }
            let currentHz = self.measuredPoseHz > 0.0 ? self.measuredPoseHz : 60.0

            // Map CoreMotion reference frame (Z-up) -> OpenGL/ARKit RH Y-up (`landscape_rh_yup`):
            //   q_scr_to_gl = q_ref_to_gl * q_cm * q_scr_to_dev
            // where q_ref_to_gl = RotX(-90 deg) maps +Z_ref -> +Y_gl and +Y_ref -> -Z_gl.
            let qRefToGl = simd_quatf(angle: -Float.pi * 0.5, axis: SIMD3<Float>(1, 0, 0))
            let qScrToDev: simd_quatf
            switch uiOri {
            case .portrait:
                qScrToDev = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            case .portraitUpsideDown:
                qScrToDev = simd_quatf(ix: 0, iy: 0, iz: 1, r: 0)
            case .landscapeLeft:
                qScrToDev = simd_quatf(angle: Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
            default: // .landscapeRight (notch on left, charging port on right)
                qScrToDev = simd_quatf(angle: -Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
            }

            var qGl = simd_normalize(qRefToGl * qCm * qScrToDev)
            if self.hasLast3DofQuat {
                let dot = qGl.imag.x * self.last3DofQuat.imag.x
                    + qGl.imag.y * self.last3DofQuat.imag.y
                    + qGl.imag.z * self.last3DofQuat.imag.z
                    + qGl.real * self.last3DofQuat.real
                if dot < 0.0 {
                    qGl = simd_quatf(ix: -qGl.imag.x, iy: -qGl.imag.y, iz: -qGl.imag.z, r: -qGl.real)
                }
            }
            self.hasLast3DofQuat = true
            self.last3DofQuat = qGl
            self.currentTrackingState = "tracking"
            self.currentFailureReason = "none"
            self.stateLock.unlock()

            self.emitPoseEvent(
                token: token,
                monoMs: monoNowMs,
                cameraTimestampMs: monoNowMs,
                coordinateSystem: "landscape_rh_yup",
                px: 0.0,
                py: 0.0,
                pz: 0.0,
                qx: SpatialPosePlugin.finiteOrDefault(Double(qGl.imag.x)),
                qy: SpatialPosePlugin.finiteOrDefault(Double(qGl.imag.y)),
                qz: SpatialPosePlugin.finiteOrDefault(Double(qGl.imag.z)),
                qw: SpatialPosePlugin.finiteOrDefault(Double(qGl.real), 1.0),
                stateStr: "tracking",
                reasonStr: "none",
                poseHz: currentHz,
                relocalized: false,
                dof: 3
            )
        }
    }

    private func stopDeviceMotion3DofTracking() {
        motionManager.stopDeviceMotionUpdates()
        stateLock.lock()
        deviceMotion3DofActive = false
        hasLast3DofQuat = false
        stateLock.unlock()
    }

    // MARK: - Headless ARKit World & TrueDepth Face Tracking (No Camera View Rendered)

    private func startArKitTracking(token: Int64, mode: String) {
        stateLock.lock()
        guard running && sessionToken == token else {
            stateLock.unlock()
            return
        }
        if arSessionActive {
            stateLock.unlock()
            return
        }
        arSessionActive = true
        currentTrackingState = "initializing"
        currentFailureReason = "none"
        prevTrackingWasLimited = false
        relocalizedEmitCountdown = 0
        poseWindowStartMs = 0.0
        poseWindowFrames = 0
        lastCameraFrameTimestamp = -1.0
        stateLock.unlock()

        arQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let valid = self.running && self.arSessionActive && self.sessionToken == token
            self.stateLock.unlock()
            guard valid else { return }

            let session: ARSession
            if let existing = self.arSession {
                session = existing
            } else {
                let created = ARSession()
                created.delegate = self
                created.delegateQueue = self.arQueue
                self.arSession = created
                session = created
            }

            if mode == "face" {
                let config = ARFaceTrackingConfiguration()
                config.isLightEstimationEnabled = false
                if #available(iOS 13.0, *) {
                    config.maximumNumberOfTrackedFaces = 1
                }
                let supportedFormats = ARFaceTrackingConfiguration.supportedVideoFormats
                if let bestFormat = supportedFormats.max(by: { $0.framesPerSecond < $1.framesPerSecond }) {
                    config.videoFormat = bestFormat // Picks 60fps TrueDepth format on iPhone 12!
                }
                session.run(config, options: [.resetTracking, .removeExistingAnchors])
                SpatialMemTrace.note("arkit:run:\(mode)")
            } else {
                self.stateLock.lock()
                let enableHorizontalPlanes = self.roomScanOverrideActive
                self.stateLock.unlock()
                let config = ARWorldTrackingConfiguration()
                config.worldAlignment = .gravity
                config.planeDetection = enableHorizontalPlanes ? [.horizontal] : []
                config.isLightEstimationEnabled = false
                config.environmentTexturing = .none
                config.frameSemantics = []
                // Lock lens focus to prevent autofocus focus-breathing from pumping monocular VIO Z scale!
                if #available(iOS 11.3, *) {
                    config.isAutoFocusEnabled = false
                }
                if #available(iOS 13.4, *) {
                    config.sceneReconstruction = []
                }
                let supportedFormats = ARWorldTrackingConfiguration.supportedVideoFormats
                if let maxFps = supportedFormats.map({ $0.framesPerSecond }).max() {
                    // Prefer the lowest-resolution 60fps rear camera format for headless SLAM so ISP/memory
                    // bandwidth never competes with 4K 60fps spatial video decode or thermal headroom!
                    let topFpsFormats = supportedFormats.filter { $0.framesPerSecond == maxFps }
                    if let bestFormat = topFpsFormats.min(by: {
                        ($0.imageResolution.width * $0.imageResolution.height) <
                        ($1.imageResolution.width * $1.imageResolution.height)
                    }) {
                        config.videoFormat = bestFormat
                    }
                }
                session.run(config, options: [.resetTracking, .removeExistingAnchors])
                SpatialMemTrace.note("arkit:run:\(mode)")
            }
        }
    }

    public func session(_ session: ARSession, didUpdate frame: ARFrame) {
        // Extract value types immediately so ARFrame camera buffer is released without retention
        let camTs = frame.timestamp
        let transform = frame.camera.transform
        let camTrackingState = frame.camera.trackingState

        let monoNowMs = SpatialPosePlugin.monotonicMs()
        let camTsMs = SpatialPosePlugin.finiteOrDefault(camTs * 1000.0, monoNowMs)

        stateLock.lock()
        guard running && arSessionActive else {
            stateLock.unlock()
            return
        }
        if camTs == lastCameraFrameTimestamp {
            stateLock.unlock()
            return
        }
        lastCameraFrameTimestamp = camTs
        let token = sessionToken
        let modeSnap = activeMode
        let uiOrientation = cachedInterfaceOrientation

        if poseWindowStartMs == 0.0 {
            poseWindowStartMs = monoNowMs
            poseWindowFrames = 0
        } else {
            poseWindowFrames += 1
            let elapsedMs = monoNowMs - poseWindowStartMs
            if elapsedMs >= 1000.0 {
                measuredPoseHz = (Double(poseWindowFrames) * 1000.0) / elapsedMs
                poseWindowStartMs = monoNowMs
                poseWindowFrames = 0
            }
        }
        let currentPoseHz = measuredPoseHz
        stateLock.unlock()

        if modeSnap == "face" {
            let trackedFace = frame.anchors.compactMap({ $0 as? ARFaceAnchor }).first(where: { $0.isTracked })
            if let face = trackedFace {
                let leftCol = face.leftEyeTransform.columns.3
                let rightCol = face.rightEyeTransform.columns.3
                let eyeMidLocal: SIMD4<Float>
                if abs(leftCol.x - rightCol.x) > 0.01 {
                    eyeMidLocal = SIMD4<Float>(
                        0.5 * (leftCol.x + rightCol.x),
                        0.5 * (leftCol.y + rightCol.y),
                        0.5 * (leftCol.z + rightCol.z),
                        1.0
                    )
                } else {
                    eyeMidLocal = SIMD4<Float>(0.0, 0.028, 0.025, 1.0)
                }

                let eyeMidWorld = face.transform * eyeMidLocal
                let viewMat = frame.camera.viewMatrix(for: uiOrientation)
                let pView = viewMat * eyeMidWorld

                // Convert from unmirrored front-camera view space (+X_view = viewer's LEFT, +Y_view = screen UP,
                // -Z_view = out of screen toward viewer) into viewer-facing screen-center space (+X_scr = screen RIGHT,
                // +Y_scr = screen UP, +Z_scr = out of screen toward viewer).
                let camOffsetScr = SpatialPosePlugin.screenCameraOffsetMeters(
                    forMachine: SpatialPosePlugin.cachedDeviceMachine,
                    orientation: uiOrientation
                )
                let xScr = SpatialPosePlugin.finiteOrDefault(Double(camOffsetScr.x - pView.x))
                let yScr = SpatialPosePlugin.finiteOrDefault(Double(camOffsetScr.y + pView.y))
                let zScr = SpatialPosePlugin.finiteOrDefault(Double(camOffsetScr.z - pView.z))

                let faceViewMat = viewMat * face.transform
                let faceQuatView = simd_normalize(simd_quatf(faceViewMat))
                let qx = SpatialPosePlugin.finiteOrDefault(Double(-faceQuatView.imag.x))
                let qy = SpatialPosePlugin.finiteOrDefault(Double(faceQuatView.imag.y))
                let qz = SpatialPosePlugin.finiteOrDefault(Double(-faceQuatView.imag.z))
                let qw = SpatialPosePlugin.finiteOrDefault(Double(faceQuatView.real), 1.0)

                stateLock.lock()
                if sessionToken == token {
                    currentTrackingState = "tracking"
                    currentFailureReason = "none"
                }
                stateLock.unlock()

                emitPoseEvent(
                    token: token,
                    monoMs: monoNowMs,
                    cameraTimestampMs: camTsMs,
                    coordinateSystem: "screen_center",
                    px: xScr,
                    py: yScr,
                    pz: zScr,
                    qx: qx,
                    qy: qy,
                    qz: qz,
                    qw: qw,
                    stateStr: "tracking",
                    reasonStr: "none",
                    poseHz: currentPoseHz
                )
            } else {
                stateLock.lock()
                if sessionToken == token {
                    currentTrackingState = "face_lost"
                    currentFailureReason = "no_face"
                }
                stateLock.unlock()

                emitPoseEvent(
                    token: token,
                    monoMs: monoNowMs,
                    cameraTimestampMs: camTsMs,
                    coordinateSystem: "screen_center",
                    px: 0.0,
                    py: 0.0,
                    pz: 0.0,
                    qx: 0.0,
                    qy: 0.0,
                    qz: 0.0,
                    qw: 1.0,
                    stateStr: "face_lost",
                    reasonStr: "no_face",
                    poseHz: currentPoseHz
                )
            }
            return
        }

        let stateStr: String
        let reasonStr: String
        switch camTrackingState {
        case .normal:
            stateStr = "tracking"
            reasonStr = "none"
        case .limited(let reason):
            stateStr = "limited"
            switch reason {
            case .initializing:
                reasonStr = "initializing"
            case .excessiveMotion:
                reasonStr = "excessive_motion"
            case .insufficientFeatures:
                reasonStr = "insufficient_features"
            case .relocalizing:
                reasonStr = "relocalizing"
            @unknown default:
                reasonStr = "unknown"
            }
        default:
            stateStr = "not_available"
            reasonStr = "camera_unavailable"
        }

        var isRelocalizedFrame = false
        stateLock.lock()
        if sessionToken == token {
            // Only flag genuine relocalization/initialization/tracking-loss (NOT transient single-frame
            // excessive_motion or insufficient_features blinks near fixed occluders!) and emit 1 clean frame.
            let isHardLoss = (stateStr != "tracking") && (
                reasonStr == "relocalizing" ||
                reasonStr == "initializing" ||
                reasonStr == "camera_unavailable" ||
                stateStr == "not_available"
            )
            if isHardLoss {
                prevTrackingWasLimited = true
            } else if stateStr == "tracking" {
                if prevTrackingWasLimited {
                    prevTrackingWasLimited = false
                    relocalizedEmitCountdown = 1
                }
                if relocalizedEmitCountdown > 0 {
                    isRelocalizedFrame = true
                    relocalizedEmitCountdown -= 1
                }
            }
            currentTrackingState = stateStr
            currentFailureReason = reasonStr
        }
        stateLock.unlock()

        // ARKit world & camera coordinates are right-handed, +Y up, natively aligned to UIInterfaceOrientation.landscapeRight.
        // Post-rotate local camera frame around +Z to match active UI orientation (.portrait, .portraitUpsideDown, .landscapeLeft).
        let px = SpatialPosePlugin.finiteOrDefault(Double(transform.columns.3.x))
        let py = SpatialPosePlugin.finiteOrDefault(Double(transform.columns.3.y))
        let pz = SpatialPosePlugin.finiteOrDefault(Double(transform.columns.3.z))

        var rotQuat = simd_quatf(transform)
        switch uiOrientation {
        case .portrait:
            rotQuat = rotQuat * simd_quatf(angle: Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
        case .portraitUpsideDown:
            rotQuat = rotQuat * simd_quatf(angle: -Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
        case .landscapeLeft:
            rotQuat = rotQuat * simd_quatf(ix: 0, iy: 0, iz: 1, r: 0)
        default:
            break
        }
        rotQuat = simd_normalize(rotQuat)

        let qx = SpatialPosePlugin.finiteOrDefault(Double(rotQuat.imag.x))
        let qy = SpatialPosePlugin.finiteOrDefault(Double(rotQuat.imag.y))
        let qz = SpatialPosePlugin.finiteOrDefault(Double(rotQuat.imag.z))
        let qw = SpatialPosePlugin.finiteOrDefault(Double(rotQuat.real), 1.0)

        emitPoseEvent(
            token: token,
            monoMs: monoNowMs,
            cameraTimestampMs: camTsMs,
            coordinateSystem: "landscape_rh_yup",
            px: px,
            py: py,
            pz: pz,
            qx: qx,
            qy: qy,
            qz: qz,
            qw: qw,
            stateStr: stateStr,
            reasonStr: reasonStr,
            poseHz: currentPoseHz,
            relocalized: isRelocalizedFrame
        )
    }

    public func sessionWasInterrupted(_ session: ARSession) {
        stateLock.lock()
        if arSessionActive {
            prevTrackingWasLimited = true
            currentTrackingState = "limited"
            currentFailureReason = "interrupted"
        }
        stateLock.unlock()
    }

    public func sessionInterruptionEnded(_ session: ARSession) {
        stateLock.lock()
        if arSessionActive {
            prevTrackingWasLimited = true
        }
        stateLock.unlock()
    }

    public func session(_ session: ARSession, didFailWithError error: Error) {
        stateLock.lock()
        if arSessionActive {
            lastErrorMessage = error.localizedDescription
            currentTrackingState = "stopped"
        }
        stateLock.unlock()
    }

    private func pauseArSession() {
        arQueue.async { [weak self] in
            self?.arSession?.pause()
            SpatialMemTrace.note("arkit:pause")
        }
    }

    // MARK: - Pose Replay Mode (Matches WO-09 Android SpatialPosePlugin)

    private func parseReplayArray(_ rawItems: [Any]) -> [ReplaySample] {
        var samples: [ReplaySample] = []
        samples.reserveCapacity(rawItems.count)
        for (idx, item) in rawItems.enumerated() {
            guard let dict = item as? [String: Any] else { continue }
            let defaultT = Double(idx) * (1000.0 / 30.0)
            let tMs = SpatialPosePlugin.asDouble(dict["t"], defaultT)

            let pos = dict["position"] as? [Any]
            let px = (pos != nil && pos!.count >= 1) ? SpatialPosePlugin.asDouble(pos![0], 0.0) : 0.0
            let py = (pos != nil && pos!.count >= 2) ? SpatialPosePlugin.asDouble(pos![1], 0.0) : 0.0
            let pz = (pos != nil && pos!.count >= 3) ? SpatialPosePlugin.asDouble(pos![2], 0.0) : 0.0

            let ori = dict["orientation"] as? [Any]
            let qx = (ori != nil && ori!.count >= 1) ? SpatialPosePlugin.asDouble(ori![0], 0.0) : 0.0
            let qy = (ori != nil && ori!.count >= 2) ? SpatialPosePlugin.asDouble(ori![1], 0.0) : 0.0
            let qz = (ori != nil && ori!.count >= 3) ? SpatialPosePlugin.asDouble(ori![2], 0.0) : 0.0
            let qw = (ori != nil && ori!.count >= 4) ? SpatialPosePlugin.asDouble(ori![3], 1.0) : 1.0

            let rawSt = (dict["trackingState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let st = rawSt.isEmpty ? "tracking" : rawSt
            let rawFr = (dict["trackingFailureReason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fr = rawFr.isEmpty ? "none" : rawFr

            let camTsOpt: Double?
            if let rawCamTs = dict["cameraTimestampMs"], !(rawCamTs is NSNull) {
                let parsed = SpatialPosePlugin.asDouble(rawCamTs, Double.nan)
                camTsOpt = parsed.isFinite ? parsed : nil
            } else {
                camTsOpt = nil
            }
            let rawCoord = (dict["coordinateSystem"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let coordSys = rawCoord.isEmpty ? "landscape_rh_yup" : rawCoord

            samples.append(
                ReplaySample(
                    tMs: tMs,
                    cameraTimestampMs: camTsOpt,
                    coordinateSystem: coordSys,
                    px: px,
                    py: py,
                    pz: pz,
                    qx: qx,
                    qy: qy,
                    qz: qz,
                    qw: qw,
                    trackingState: st,
                    failureReason: fr
                )
            )
        }
        return samples
    }

    private func fetchReplaySamplesFromUrl(_ urlStr: String) throws -> [ReplaySample] {
        guard let url = URL(string: urlStr) else {
            throw NSError(domain: "SpatialPosePlugin", code: -1, userInfo: [NSLocalizedDescriptionKey: "Invalid replay URL: \(urlStr)"])
        }
        let sem = DispatchSemaphore(value: 0)
        var fetchedData: Data?
        var fetchedResp: URLResponse?
        var fetchedErr: Error?

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8.0
        cfg.timeoutIntervalForResource = 12.0
        let session = URLSession(configuration: cfg, delegate: PrivateLanUrlSessionDelegate(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        let task = session.dataTask(with: url) { data, resp, err in
            fetchedData = data
            fetchedResp = resp
            fetchedErr = err
            sem.signal()
        }
        task.resume()
        sem.wait()

        if let err = fetchedErr {
            throw err
        }
        if let http = fetchedResp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw NSError(
                domain: "SpatialPosePlugin",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "HTTP \(http.statusCode) fetching replay poses from \(urlStr)"]
            )
        }
        guard let data = fetchedData else {
            throw NSError(domain: "SpatialPosePlugin", code: -2, userInfo: [NSLocalizedDescriptionKey: "Empty replay response"])
        }

        let jsonObj = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        if let arr = jsonObj as? [Any] {
            return parseReplayArray(arr)
        }
        if let root = jsonObj as? [String: Any], let arr = root["poses"] as? [Any] {
            return parseReplayArray(arr)
        }
        throw NSError(domain: "SpatialPosePlugin", code: -3, userInfo: [NSLocalizedDescriptionKey: "Replay JSON missing `poses` array"])
    }

    private func isReplayStillActive(token: Int64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return running && replayLoopActive && sessionToken == token
    }

    private func sleepUntilMonotonicMs(_ targetMs: Double, token: Int64) -> Bool {
        while isReplayStillActive(token: token) {
            let remMs = targetMs - SpatialPosePlugin.monotonicMs()
            if remMs <= 0.0 {
                return true
            }
            if remMs > 2.0 {
                let sleepSec = min(0.020, (remMs - 1.0) / 1000.0)
                Thread.sleep(forTimeInterval: sleepSec)
            } else {
                Thread.sleep(forTimeInterval: 0.0002)
            }
        }
        return false
    }

    private func startPoseReplay(
        token: Int64,
        inlinePoses: JSArray?,
        replayUrl: String?,
        holdFinal: Bool,
        loopReplay: Bool
    ) {
        let rawInlineCopy: [Any]? = inlinePoses?.map { $0 as Any }
        replayQueue.async { [weak self] in
            self?.runPoseReplayOnQueue(
                token: token,
                rawInline: rawInlineCopy,
                replayUrl: replayUrl,
                holdFinal: holdFinal,
                loopReplay: loopReplay
            )
        }
    }

    private func runPoseReplayOnQueue(
        token: Int64,
        rawInline: [Any]?,
        replayUrl: String?,
        holdFinal: Bool,
        loopReplay: Bool
    ) {
        let samples: [ReplaySample]
        do {
            if let rawInline = rawInline, !rawInline.isEmpty {
                samples = parseReplayArray(rawInline)
            } else if let replayUrl = replayUrl, !replayUrl.isEmpty {
                samples = try fetchReplaySamplesFromUrl(replayUrl)
            } else {
                samples = []
            }
        } catch {
            stateLock.lock()
            if sessionToken == token {
                lastErrorMessage = error.localizedDescription
                currentTrackingState = "stopped"
                replayLoopActive = false
            }
            stateLock.unlock()
            return
        }

        guard !samples.isEmpty else {
            stateLock.lock()
            if sessionToken == token {
                lastErrorMessage = "Replay pose sequence is empty"
                currentTrackingState = "stopped"
                replayLoopActive = false
            }
            stateLock.unlock()
            return
        }

        stateLock.lock()
        if sessionToken == token {
            replayTotal = samples.count
        }
        stateLock.unlock()

        var replayWinStartMs: Double = 0.0
        var replayWinFrames: Int = 0

        repeat {
            let baseSampleMs = samples[0].tMs
            let startMonoMs = SpatialPosePlugin.monotonicMs()

            for (idx, s) in samples.enumerated() {
                if !isReplayStillActive(token: token) { break }
                let relMs = max(0.0, s.tMs - baseSampleMs)
                let targetMonoMs = startMonoMs + relMs
                if !sleepUntilMonotonicMs(targetMonoMs, token: token) { break }

                let monoNowMs = SpatialPosePlugin.monotonicMs()
                var currentHz: Double = 30.0

                stateLock.lock()
                if sessionToken == token {
                    if replayWinStartMs == 0.0 {
                        replayWinStartMs = monoNowMs
                        replayWinFrames = 0
                    } else {
                        replayWinFrames += 1
                        let elapsedMs = monoNowMs - replayWinStartMs
                        if elapsedMs >= 500.0 {
                            measuredPoseHz = (Double(replayWinFrames) * 1000.0) / elapsedMs
                            replayWinStartMs = monoNowMs
                            replayWinFrames = 0
                        }
                    }
                    if measuredPoseHz > 0.0 {
                        currentHz = measuredPoseHz
                    }
                    currentTrackingState = s.trackingState
                    currentFailureReason = s.failureReason
                    replayProgress = idx + 1
                }
                stateLock.unlock()

                emitPoseEvent(
                    token: token,
                    monoMs: monoNowMs,
                    cameraTimestampMs: s.cameraTimestampMs ?? monoNowMs,
                    coordinateSystem: s.coordinateSystem,
                    px: s.px,
                    py: s.py,
                    pz: s.pz,
                    qx: s.qx,
                    qy: s.qy,
                    qz: s.qz,
                    qw: s.qw,
                    stateStr: s.trackingState,
                    reasonStr: s.failureReason,
                    poseHz: currentHz
                )
            }
        } while loopReplay && isReplayStillActive(token: token)

        if isReplayStillActive(token: token) {
            stateLock.lock()
            if sessionToken == token {
                replayCompleted = true
            }
            stateLock.unlock()

            if holdFinal, let last = samples.last {
                let holdIntervalMs = 1000.0 / 30.0
                var nextHoldMs = SpatialPosePlugin.monotonicMs() + holdIntervalMs
                while isReplayStillActive(token: token) {
                    if !sleepUntilMonotonicMs(nextHoldMs, token: token) { break }
                    let monoNowMs = SpatialPosePlugin.monotonicMs()
                    nextHoldMs = monoNowMs + holdIntervalMs
                    emitPoseEvent(
                        token: token,
                        monoMs: monoNowMs,
                        cameraTimestampMs: last.cameraTimestampMs ?? monoNowMs,
                        coordinateSystem: last.coordinateSystem,
                        px: last.px,
                        py: last.py,
                        pz: last.pz,
                        qx: last.qx,
                        qy: last.qy,
                        qz: last.qz,
                        qw: last.qw,
                        stateStr: last.trackingState,
                        reasonStr: last.failureReason,
                        poseHz: 30.0
                    )
                }
            }
        }
    }

    // MARK: - Native Kernel Direct Control

    public func ensureNativeTracking(mode requestedMode: String = "world") {
        let mode = requestedMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if mode == "replay" || mode == "manual" {
            return
        }

        stateLock.lock()
        if running && activeMode == mode && (arSessionActive || deviceMotion3DofActive) {
            stateLock.unlock()
            return
        }
        stateLock.unlock()

        stopActiveLoopsForRestart()

        stateLock.lock()
        sessionToken &+= 1
        let token = sessionToken
        running = true
        activeMode = mode
        currentTrackingState = "initializing"
        currentFailureReason = "none"
        stateLock.unlock()

        if mode != "face" {
            startImuStream()
        } else {
            stopImuStream()
        }

        if mode == "imu_3dof" {
            startDeviceMotion3DofTracking(token: token)
            return
        }

        if mode == "world" {
            if ARWorldTrackingConfiguration.isSupported {
                let authStatus = AVCaptureDevice.authorizationStatus(for: .video)
                if authStatus == .authorized {
                    startArKitTracking(token: token, mode: "world")
                    return
                } else if authStatus == .notDetermined {
                    if SpatialGameLoopRunner.shared.isEvalActive {
                        if motionManager.isDeviceMotionAvailable {
                            stateLock.lock()
                            if sessionToken == token {
                                activeMode = "imu_3dof"
                            }
                            stateLock.unlock()
                            startDeviceMotion3DofTracking(token: token)
                        } else {
                            stateLock.lock()
                            if sessionToken == token {
                                currentTrackingState = "permission_denied"
                            }
                            stateLock.unlock()
                        }
                        return
                    }
                    AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                        guard let self = self else { return }
                        if granted {
                            self.startArKitTracking(token: token, mode: "world")
                        } else if self.motionManager.isDeviceMotionAvailable {
                            self.stateLock.lock()
                            if self.sessionToken == token {
                                self.activeMode = "imu_3dof"
                            }
                            self.stateLock.unlock()
                            self.startDeviceMotion3DofTracking(token: token)
                        } else {
                            self.stateLock.lock()
                            if self.sessionToken == token {
                                self.currentTrackingState = "permission_denied"
                            }
                            self.stateLock.unlock()
                        }
                    }
                    return
                }
            }
            if motionManager.isDeviceMotionAvailable {
                stateLock.lock()
                if sessionToken == token {
                    activeMode = "imu_3dof"
                }
                stateLock.unlock()
                startDeviceMotion3DofTracking(token: token)
            } else {
                stateLock.lock()
                if sessionToken == token {
                    currentTrackingState = motionManager.isGyroAvailable ? "imu_only" : "unavailable"
                }
                stateLock.unlock()
            }
        }
    }

    public func resetNativeTracking(reason: String, mode requestedMode: String? = nil) {
        let trimmedMode = (requestedMode ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        stateLock.lock()
        let currentMode = activeMode
        let isRunning = running
        stateLock.unlock()

        let effectiveMode = trimmedMode.isEmpty ? (currentMode == "idle" ? "world" : currentMode) : trimmedMode
        nativePoseConsumer?.onNativeTrackingReset(reason: reason, mode: effectiveMode)

        if effectiveMode != "replay" && effectiveMode != "manual" && (!isRunning || (trimmedMode != "" && trimmedMode != currentMode)) {
            ensureNativeTracking(mode: effectiveMode)
        }
    }

    // MARK: - Teardown Helpers

    private func stopActiveLoopsForRestart() {
        stateLock.lock()
        arSessionActive = false
        deviceMotion3DofActive = false
        replayLoopActive = false
        measuredPoseHz = 0.0
        lastBridgePoseEmitMs = 0.0
        lastBridgePoseState = ""
        lastBridgePoseReason = ""
        lastBridgePoseDof = -1
        stateLock.unlock()

        recordLock.lock()
        recordingEnabled = false
        recordLock.unlock()

        stopImuStream()
        stopDeviceMotion3DofTracking()
        pauseArSession()
    }

    private func stopAllTracking() {
        stateLock.lock()
        sessionToken &+= 1
        running = false
        arSessionActive = false
        deviceMotion3DofActive = false
        replayLoopActive = false
        activeMode = "idle"
        currentTrackingState = "stopped"
        currentFailureReason = "none"
        measuredPoseHz = 0.0
        lastBridgePoseEmitMs = 0.0
        lastBridgePoseState = ""
        lastBridgePoseReason = ""
        lastBridgePoseDof = -1
        stateLock.unlock()

        recordLock.lock()
        recordingEnabled = false
        recordLock.unlock()

        stopImuStream()
        stopDeviceMotion3DofTracking()
        pauseArSession()
    }

    private let arScanCiContext = CIContext(options: [.useSoftwareRenderer: false])
    private var roomScanOverrideActive: Bool = false
    private var preScanWasRunning: Bool = false
    private var preScanMode: String = "idle"

    private func buildRearWorldScanConfig(enablePlanes: Bool) -> ARWorldTrackingConfiguration {
        let config = ARWorldTrackingConfiguration()
        config.worldAlignment = .gravity
        config.planeDetection = enablePlanes ? [.horizontal] : []
        config.isLightEstimationEnabled = false
        config.environmentTexturing = .none
        config.frameSemantics = []
        if #available(iOS 11.3, *) {
            config.isAutoFocusEnabled = false
        }
        if #available(iOS 13.4, *) {
            config.sceneReconstruction = []
        }
        let supportedFormats = ARWorldTrackingConfiguration.supportedVideoFormats
        if let maxFps = supportedFormats.map({ $0.framesPerSecond }).max() {
            let topFpsFormats = supportedFormats.filter { $0.framesPerSecond == maxFps }
            if let bestFormat = topFpsFormats.min(by: {
                ($0.imageResolution.width * $0.imageResolution.height) <
                ($1.imageResolution.width * $1.imageResolution.height)
            }) {
                config.videoFormat = bestFormat
            }
        }
        return config
    }

    public func beginArRoomScanSession(completion: @escaping (Bool, String) -> Void) {
        guard ARWorldTrackingConfiguration.isSupported else {
            completion(false, "arkit_unsupported")
            return
        }
        let activateRearWorldScan = { [weak self] in
            guard let self = self else {
                completion(false, "deallocated")
                return
            }
            self.stateLock.lock()
            if !self.roomScanOverrideActive {
                self.preScanWasRunning = self.running
                self.preScanMode = self.activeMode
                self.roomScanOverrideActive = true
            }
            let alreadyWorldAr = self.running && self.arSessionActive && self.activeMode == "world"
            self.stateLock.unlock()

            if alreadyWorldAr {
                self.arQueue.async { [weak self] in
                    guard let self = self, let session = self.arSession else { return }
                    let cfg = self.buildRearWorldScanConfig(enablePlanes: true)
                    session.run(cfg, options: [])
                }
            } else {
                self.ensureNativeTracking(mode: "world")
            }
            completion(true, "arkit")
        }

        let authStatus = AVCaptureDevice.authorizationStatus(for: .video)
        switch authStatus {
        case .authorized:
            activateRearWorldScan()
        case .notDetermined:
            if SpatialGameLoopRunner.shared.isEvalActive {
                completion(false, "eval_no_camera_prompt")
                return
            }
            AVCaptureDevice.requestAccess(for: .video) { granted in
                if granted {
                    activateRearWorldScan()
                } else {
                    completion(false, "camera_permission_denied")
                }
            }
        default:
            completion(false, "camera_permission_denied")
        }
    }

    public func endArRoomScanSession() {
        stateLock.lock()
        guard roomScanOverrideActive else {
            stateLock.unlock()
            return
        }
        roomScanOverrideActive = false
        let wasRunning = preScanWasRunning
        let prevMode = preScanMode
        let stillWorldAr = running && arSessionActive && activeMode == "world"
        stateLock.unlock()

        if !wasRunning || prevMode == "idle" || prevMode == "manual" {
            stopAllTracking()
        } else if prevMode != "world" {
            ensureNativeTracking(mode: prevMode)
        } else if stillWorldAr {
            arQueue.async { [weak self] in
                guard let self = self, let session = self.arSession else { return }
                let cfg = self.buildRearWorldScanConfig(enablePlanes: false)
                session.run(cfg, options: [])
            }
        }
    }

    /// Captures a lightweight pose-tagged camera frame + ARPlaneAnchor floorY from the live ARSession
    /// for 5-10s real-environment spherical room stitching (100% local device sandbox only).
    public func captureCurrentArScanFrame() -> [String: Any]? {
        stateLock.lock()
        let active = running && arSessionActive && activeMode == "world"
        let uiOrientation = cachedInterfaceOrientation
        stateLock.unlock()
        guard active, let session = arSession, let frame = session.currentFrame else {
            return nil
        }
        let cam = frame.camera
        // Post-rotate ARKit's landscapeRight sensor camera transform by active UIInterfaceOrientation
        // so scan pose & image orientation match `landscape_rh_yup` (`buildCameraBasisFromEulerDeg` YXZ) 1:1.
        var rotQuat = simd_quatf(cam.transform)
        switch uiOrientation {
        case .portrait:
            rotQuat = rotQuat * simd_quatf(angle: Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
        case .portraitUpsideDown:
            rotQuat = rotQuat * simd_quatf(angle: -Float.pi * 0.5, axis: SIMD3<Float>(0, 0, 1))
        case .landscapeLeft:
            rotQuat = rotQuat * simd_quatf(ix: 0, iy: 0, iz: 1, r: 0)
        default:
            break
        }
        rotQuat = simd_normalize(rotQuat)
        let fwd = rotQuat.act(SIMD3<Float>(0, 0, -1))
        let rightV = rotQuat.act(SIMD3<Float>(1, 0, 0))
        let upV = rotQuat.act(SIMD3<Float>(0, 1, 0))
        let sinPitch = min(max(Double(fwd.y), -1.0), 1.0)
        let pitchDeg = asin(sinPitch) * 180.0 / Double.pi
        let yawDeg = atan2(Double(-fwd.x), Double(-fwd.z)) * 180.0 / Double.pi
        let rollDeg = atan2(Double(rightV.y), Double(upV.y)) * 180.0 / Double.pi

        let isPortrait = (uiOrientation == .portrait || uiOrientation == .portraitUpsideDown)
        let intr = cam.intrinsics
        let imgRes = cam.imageResolution
        var hfovDeg = isPortrait ? 52.0 : 66.0
        if isPortrait {
            if intr.columns.1.y > 10.0 && imgRes.height > 10.0 {
                hfovDeg = 2.0 * atan(Double(imgRes.height) / (2.0 * Double(intr.columns.1.y))) * 180.0 / Double.pi
            }
        } else {
            if intr.columns.0.x > 10.0 && imgRes.width > 10.0 {
                hfovDeg = 2.0 * atan(Double(imgRes.width) / (2.0 * Double(intr.columns.0.x))) * 180.0 / Double.pi
            }
        }

        let camY = cam.transform.columns.3.y
        var lowestFloorDeltaY: Float? = nil
        for anchor in frame.anchors {
            if let plane = anchor as? ARPlaneAnchor, plane.alignment == .horizontal {
                let dy = plane.transform.columns.3.y - camY
                if dy < -0.45 && dy > -2.30 {
                    if lowestFloorDeltaY == nil || dy < lowestFloorDeltaY! {
                        lowestFloorDeltaY = dy
                    }
                }
            }
        }

        let rawCi = CIImage(cvPixelBuffer: frame.capturedImage)
        let orientedCi: CIImage
        switch uiOrientation {
        case .portrait:
            orientedCi = rawCi.oriented(.right)
        case .portraitUpsideDown:
            orientedCi = rawCi.oriented(.left)
        case .landscapeLeft:
            orientedCi = rawCi.oriented(.down)
        default:
            orientedCi = rawCi
        }
        let srcExtent = orientedCi.extent
        guard srcExtent.width >= 16 && srcExtent.height >= 16 else { return nil }
        // Claude branch 12-13: 512x384 scan frames (was 256x192) - twice the angular detail in the stitched room
        // (synthetic bench SSIM 0.784 -> 0.825); roomScanner.js sizes the panorama from the frame width (up to 2048).
        let targetW: CGFloat = isPortrait ? 384.0 : 512.0
        let targetH: CGFloat = isPortrait ? 512.0 : 384.0
        let zeroed = orientedCi.transformed(by: CGAffineTransform(translationX: -srcExtent.origin.x, y: -srcExtent.origin.y))
        let scaled = zeroed.transformed(by: CGAffineTransform(
            scaleX: targetW / srcExtent.width,
            y: targetH / srcExtent.height
        ))
        guard let cgImg = arScanCiContext.createCGImage(scaled, from: CGRect(x: 0, y: 0, width: targetW, height: targetH)),
              let jpegData = UIImage(cgImage: cgImg).jpegData(compressionQuality: 0.78) else {
            return nil
        }

        // Claude branch round 19: the camera position (ARKit world, metres) lets roomScanner.js undo the handheld
        // parallax (the phone circles ~0.2-0.4 m around the user during the sweep; synthetic bench +3.4 dB).
        let camPos = cam.transform.columns.3
        var out: [String: Any] = [
            "ok": true,
            "jpegBase64": jpegData.base64EncodedString(),
            "yawDeg": yawDeg,
            "pitchDeg": pitchDeg,
            "rollDeg": rollDeg,
            "hfovDeg": min(max(hfovDeg, 38.0), 110.0),
            "position": [Double(camPos.x), Double(camPos.y), Double(camPos.z)]
        ]
        if let floorY = lowestFloorDeltaY {
            out["floorY"] = Double(floorY)
        }
        return out
    }
}

private final class PrivateLanUrlSessionDelegate: NSObject, URLSessionDelegate {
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
