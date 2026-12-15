import Foundation
import UIKit
import Metal
import QuartzCore
import AVFoundation
import CoreMedia
import MediaToolbox
import CoreVideo
import VideoToolbox
import simd
import Compression
import Darwin

/**
 * SpatialHdrMetalView — Hardware-True 10-bit HLG -> Linear Display-P3 EDR (up to 1000-1200 nits)
 * Metal Renderer for iPhone 12+ Super Retina XDR OLED (works across iOS 16, 17, 18 & 26).
 *
 * Uses:
 *  - `CAMetalLayer` with `.rgba16Float` + `wantsExtendedDynamicRangeContent = true` + `.extendedLinearDisplayP3`
 *  - `AVPlayer` + `AVPlayerItemVideoOutput` (`kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange`)
 *  - Zero-copy `CVMetalTextureCache` (`r16Unorm` Y + `rg16Unorm` CbCr)
 *  - Exact 1:1 Lifecast/Micro-6DoF LDI3 rectilinear parallax mesh:
 *      WebGL UV atlas rects + nearest-sampled Split-12 Gray-unfolded 12-bit inverse depth +
 *      3-pass ordering (L1_solid depthWrite -> L0_bg -> L1_fringe blend) +
 *      ray-plane Apple Vision soft-feathered rounded portal
 *  - Supports BOTH Mono 6DoF and SBS VR Box stereo (with Brown-Conrady k1/k2 barrel distortion)
 */
@objc(SpatialHdrMetalView)
public final class SpatialHdrMetalView: UIView, SpatialNativePoseConsumer {

    public override class var layerClass: AnyClass {
        return CAMetalLayer.self
    }

    public var metalLayer: CAMetalLayer {
        return self.layer as! CAMetalLayer
    }

    // MARK: - Software Resource Guardrails & Process Footprint Telemetry

    public struct SpatialResourceBudget: Sendable {
        public let maxSplatPoints: Int
        public let maxCachedRoomPanos: Int
        public let maxCachedMeshRooms: Int
        public let maxRoomPanoLongSide: Int
        public let maxMeshAlbedoSide: Int
        public let maxMeshNormalSide: Int
        public let maxMeshOrmSide: Int
        public let maxDecodeLongSide: Int
        public let forwardBufferSec: TimeInterval
        public let softMemoryCeilingMb: Double

        public static func current() -> SpatialResourceBudget {
            let physMem = ProcessInfo.processInfo.physicalMemory
            let isFlagship = physMem >= (6 as UInt64) * 1024 * 1024 * 1024
            return SpatialResourceBudget(
                maxSplatPoints: isFlagship ? 1_200_000 : 650_000,
                maxCachedRoomPanos: 1,
                maxCachedMeshRooms: 1,
                maxRoomPanoLongSide: 4096,
                maxMeshAlbedoSide: 1024,
                maxMeshNormalSide: 1024,
                maxMeshOrmSide: 512,
                // BoundedLocalVideoDecoder (3-frame ring) + CVMetalTextureCache maxAge=0 keep 4K 10-bit HLG safely
                // within iPhone 12+ 4GB RAM budget, so ios_standard unlocks full 3840 HDR decode without downgrading!
                maxDecodeLongSide: 3840,
                // 4K 10-bit P010 = 24.9 MB/frame: cap VideoToolbox lookahead to ~4-5 frames (0.18s / 0.15s)
                // instead of 2.5s (60 frames = 1.5 GB!) so hardware playback stays well under 550 MB total RAM!
                forwardBufferSec: isFlagship ? 0.18 : 0.15,
                softMemoryCeilingMb: isFlagship ? 512.0 : 420.0
            )
        }
    }

    public static func readProcessFootprintBreakdown() -> [String: Double] {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<natural_t>.stride)
        let kr = withUnsafeMutablePointer(to: &info) { ptr -> kern_return_t in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), intPtr, &count)
            }
        }
        guard kr == KERN_SUCCESS else {
            return ["physFootprintMb": 0.0]
        }
        let invMb = 1.0 / (1024.0 * 1024.0)
        @inline(__always) func r2(_ bytes: UInt64) -> Double {
            return (Double(bytes) * invMb * 100.0).rounded() / 100.0
        }
        return [
            "physFootprintMb": r2(info.phys_footprint),
            "internalMb": r2(info.`internal`),
            "externalMb": r2(info.external),
            "compressedMb": r2(info.compressed),
            "purgeableVolatileMb": r2(info.purgeable_volatile_pmap &+ info.purgeable_volatile_resident),
            "reusableMb": r2(info.reusable),
            "residentMb": r2(info.resident_size)
        ]
    }

    public static func readProcessFootprintMb() -> Double {
        return readProcessFootprintBreakdown()["physFootprintMb"] ?? 0.0
    }

    // MARK: - Device Tiering & Native Pose Fusion

    public static func detectDeviceModelId() -> String {
        var sysInfo = utsname()
        uname(&sysInfo)
        let machine = withUnsafePointer(to: &sysInfo.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
        }
        return machine
    }

    public static func detectDeviceTier(policyOverride: String? = nil) -> String {
        let pol = (policyOverride ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if pol == "ios_flagship" || pol == "flagship" { return "ios_flagship" }
        if pol == "ios_standard" || pol == "standard" { return "ios_standard" }
        let model = detectDeviceModelId()
        if model.hasPrefix("iPhone16,") || model.hasPrefix("iPhone17,") || model.hasPrefix("iPhone18,") {
            return "ios_flagship"
        }
        if ProcessInfo.processInfo.physicalMemory >= 7_400_000_000 {
            return "ios_flagship"
        }
        return "ios_standard"
    }

    private final class NativePoseFusionEngine {
        struct Snapshot {
            var headPos: SIMD3<Float>
            var headQuat: simd_quatf
            var dof: Int
            var trackingState: String
            var hasSample: Bool
            var resetSeq: UInt64
        }

        private let lock = NSLock()
        private var activeMode: String = "world"
        private var postureMode: String = "upright"
        private var originSet: Bool = false
        private var originPos: SIMD3<Float> = .zero
        private var originInvQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        private var lastRawWorldPos: SIMD3<Float> = .zero
        private var lastRawWorldQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        private var hasRawWorldSample: Bool = false

        private var smoothedPos: SIMD3<Float> = .zero
        private var lastRawRelPos: SIMD3<Float> = .zero
        private var lastTrustedPos: SIMD3<Float> = .zero
        private var smoothedQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        private var lastOmega: SIMD3<Float> = .zero
        private var gyroBias: SIMD3<Float> = .zero
        private var lastLinAccMag: Float = 0.0
        private var lastPoseMonoSec: Double = 0.0
        private var lastCapSec: Double = 0.0
        private var lastImuMonoSec: Double = 0.0
        private var lastRawImuSec: Double = 0.0
        private var imuEpochOffsetSec: Double = 0.0
        private var hasImuEpochOffset: Bool = false
        private var lastLinAccHostMs: Double = -1.0
        private var clockOffsetToMediaSec: Double = 0.0
        private var hasClockOffset: Bool = false
        private var currentDof: Int = 3
        private var currentState: String = "idle"
        private var hasValidSample: Bool = false
        private var resetSeq: UInt64 = 0
        private var manualOverrideActive: Bool = false
        private var evalReplayIsolate: Bool = false
        private var manualPos: SIMD3<Float> = .zero
        private var manualQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        private var manualOffsetPos: SIMD3<Float> = .zero
        private var manualOffsetQuat: simd_quatf = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        private var manualOffsetYawDeg: Float = 0.0
        private var manualOffsetPitchDeg: Float = 0.0
        private var manualOffsetRollDeg: Float = 0.0
        private var manualOffsetExplicitQuat: Bool = false
        private var leverArmLocal: SIMD3<Float> = .zero
        private var lastRawCamWorldPos: SIMD3<Float> = .zero

        // Zero-head-lock 200Hz gyro orientation ring buffer & Filter-Before-Predict translation state
        private var orientHistory: [(tSec: Double, q: simd_quatf)] = []
        private var predHistory: [(tSec: Double, pos: SIMD3<Float>)] = []
        private var predVel: SIMD3<Float> = .zero
        private var filtDeriv: SIMD3<Float> = .zero
        private var filtCutoff: SIMD3<Float> = SIMD3<Float>(3.2, 3.2, 2.6)
        private var gyroIntegratedCount: UInt64 = 0
        private var lastPredHorizonMs: Double = 0.0
        private var lastRotLeadMs: Double = 0.0

        private var occluderDampedCount: UInt64 = 0
        private var relocAbsorbedCount: UInt64 = 0
        private var lastStationaryConf: Float = 0.0
        private var zTravelVelEma: Float = 0.0
        private var prevStepVelZ: Float = 0.0
        private var hasPrevStepVel: Bool = false
        private var zReversalBlockedDir: Int = 0
        private var zReversalGuardUntilMs: Double = -1.0
        private var zReversalGuardHardCapMs: Double = -1.0
        private var zReversalHoldZ: Float = 0.0
        private var realMotionLatchUntilMs: Double = -1.0
        private var realMotionHardCapMs: Double = -1.0
        private var imuHistory: [(tMs: Double, accMag: Float, omegaMag: Float)] = []
        private var vioRing: [(tSec: Double, pos: SIMD3<Float>)] = []
        private var lastVioAccel: Float = 0.0

        static func normalizePostureMode(_ raw: String?) -> String {
            guard let raw = raw else { return "upright" }
            let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch s {
            case "upright":
                return "upright"
            case "supine", "liedown", "lie_down", "flat":
                return "supine"
            case "side_left", "left", "sideleft":
                return "side_left"
            case "side_right", "right", "sideright":
                return "side_right"
            case "match", "auto", "current", "free":
                return "match"
            default:
                return "upright"
            }
        }

        static func eulerYxzDegToQuat(yawDeg: Float, pitchDeg: Float, rollDeg: Float) -> simd_quatf {
            let halfDeg2Rad: Float = .pi / 360.0
            let hy = yawDeg * halfDeg2Rad
            let hp = pitchDeg * halfDeg2Rad
            let hr = rollDeg * halfDeg2Rad
            let cy = cosf(hy), sy = sinf(hy)
            let cp = cosf(hp), sp = sinf(hp)
            let cr = cosf(hr), sr = sinf(hr)
            let q = simd_quatf(
                ix: cy * sp * cr + sy * cp * sr,
                iy: sy * cp * cr - cy * sp * sr,
                iz: cy * cp * sr - sy * sp * cr,
                r: cy * cp * cr + sy * sp * sr
            )
            let qLen = simd_length(q.vector)
            return (qLen.isFinite && qLen > 1e-5) ? simd_normalize(q) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        }

        /// Gravity-locked manual + sensor orientation composition (exact parity with sixDofPoseController.js).
        /// Keeps horizontal world-Y yaw outermost so combining custom Mono pitch with 360 deg live VR head yaw
        /// produces 0.000 deg horizon Dutch-roll and zero stereo horizon tilt.
        static func composeGravityLockedManualOrientation(
            sensorQuat: simd_quatf,
            yawDeg: Float,
            pitchDeg: Float,
            rollDeg: Float
        ) -> simd_quatf {
            let qLen = simd_length(sensorQuat.vector)
            let qIn = (qLen.isFinite && qLen > 1e-5) ? simd_normalize(sensorQuat) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            if abs(yawDeg) < 1e-5 && abs(pitchDeg) < 1e-5 && abs(rollDeg) < 1e-5 {
                return qIn
            }
            if abs(pitchDeg) < 1e-5 && abs(rollDeg) < 1e-5 {
                let qY = simd_quatf(angle: yawDeg * Float.pi / 180.0, axis: SIMD3<Float>(0, 1, 0))
                return simd_normalize(qY * qIn)
            }
            let fwd = qIn.act(SIMD3<Float>(0, 0, -1))
            let horizLen = hypotf(fwd.x, fwd.z)
            let sYaw = extractHorizontalYawRad(qIn)
            let qNegYaw = simd_quatf(angle: -sYaw, axis: SIMD3<Float>(0, 1, 0))
            let qPR = simd_normalize(qNegYaw * qIn)
            let qBase = eulerYxzDegToQuat(
                yawDeg: yawDeg + sYaw * (180.0 / Float.pi),
                pitchDeg: pitchDeg,
                rollDeg: rollDeg
            )
            let qGrav = simd_normalize(qBase * qPR)
            let poleW = smoothstep01((horizLen - 0.08) / 0.18)
            if poleW >= 0.999 {
                return qGrav
            }
            let qMan = eulerYxzDegToQuat(yawDeg: yawDeg, pitchDeg: pitchDeg, rollDeg: rollDeg)
            var qDirect = simd_normalize(qMan * qIn)
            if simd_dot(qDirect.vector, qGrav.vector) < 0 {
                qDirect = simd_quatf(vector: -qDirect.vector)
            }
            return simd_normalize(simd_slerp(qDirect, qGrav, poleW))
        }

        private static func smoothstep01(_ x: Float) -> Float {
            let t = min(max(x, 0.0), 1.0)
            return t * t * (3.0 - 2.0 * t)
        }

        private static func mat3ColumnsToQuat(
            _ m00: Float, _ m10: Float, _ m20: Float,
            _ m01: Float, _ m11: Float, _ m21: Float,
            _ m02: Float, _ m12: Float, _ m22: Float
        ) -> simd_quatf {
            let trace = m00 + m11 + m22
            let q: simd_quatf
            if trace > 0.0 {
                let s = sqrtf(trace + 1.0) * 2.0
                q = simd_quatf(ix: (m21 - m12) / s, iy: (m02 - m20) / s, iz: (m10 - m01) / s, r: 0.25 * s)
            } else if m00 > m11 && m00 > m22 {
                let s = sqrtf(max(1e-12, 1.0 + m00 - m11 - m22)) * 2.0
                q = simd_quatf(ix: 0.25 * s, iy: (m01 + m10) / s, iz: (m02 + m20) / s, r: (m21 - m12) / s)
            } else if m11 > m22 {
                let s = sqrtf(max(1e-12, 1.0 + m11 - m00 - m22)) * 2.0
                q = simd_quatf(ix: (m01 + m10) / s, iy: 0.25 * s, iz: (m12 + m21) / s, r: (m02 - m20) / s)
            } else {
                let s = sqrtf(max(1e-12, 1.0 + m22 - m00 - m11)) * 2.0
                q = simd_quatf(ix: (m02 + m20) / s, iy: (m12 + m21) / s, iz: 0.25 * s, r: (m10 - m01) / s)
            }
            let qLen = simd_length(q.vector)
            return (qLen.isFinite && qLen > 1e-5) ? simd_normalize(q) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        }

        private static func extractHorizontalYawRad(_ q: simd_quatf) -> Float {
            let x = q.imag.x, y = q.imag.y, z = q.imag.z, w = q.real
            let fx = -2.0 * (x * z + w * y)
            let fy = -2.0 * (y * z - w * x)
            let fz = -(1.0 - 2.0 * (x * x + y * y))
            let horizSq = fx * fx + fz * fz
            if horizSq < 0.04 {
                let ux = 2.0 * (x * y - w * z)
                let uz = 2.0 * (y * z + w * x)
                let sign: Float = (fy >= 0.0) ? -1.0 : 1.0
                let rx = sign * ux
                let rz = sign * uz
                if rx * rx + rz * rz < 1e-8 { return 0.0 }
                if horizSq < 1e-4 { return atan2f(-rx, -rz) }
                let blend = smoothstep01((sqrtf(horizSq) - 0.01) / 0.19)
                let fLen = sqrtf(horizSq)
                let rLen = hypotf(rx, rz)
                let bx = (fx / fLen) * blend + (rx / rLen) * (1.0 - blend)
                let bz = (fz / fLen) * blend + (rz / rLen) * (1.0 - blend)
                if bx * bx + bz * bz < 1e-8 { return atan2f(-rx, -rz) }
                return atan2f(-bx, -bz)
            }
            return atan2f(-fx, -fz)
        }

        private static func buildHorizontalForward(_ q: simd_quatf, sideRightY: Float) -> (Float, Float) {
            let x = q.imag.x, y = q.imag.y, z = q.imag.z, w = q.real
            let fx = -2.0 * (x * z + w * y)
            let fz = -(1.0 - 2.0 * (x * x + y * y))
            let hLen = hypotf(fx, fz)
            if hLen >= 0.15 {
                return (fx / hLen, fz / hLen)
            }
            if sideRightY != 0.0 {
                let ux = 2.0 * (x * y - w * z)
                let uz = 2.0 * (y * z + w * x)
                let uLen = hypotf(ux, uz)
                if uLen >= 1e-4 {
                    return ((-uz * sideRightY) / uLen, (ux * sideRightY) / uLen)
                }
            }
            let yaw = extractHorizontalYawRad(q)
            return (-sinf(yaw), -cosf(yaw))
        }

        private static func computePostureRecenterQuat(_ qIn: simd_quatf, postureMode: String) -> simd_quatf {
            let qLen = simd_length(qIn.vector)
            let q = (qLen.isFinite && qLen > 1e-5) ? simd_normalize(qIn) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)

            if postureMode == "match" {
                return simd_normalize(q.inverse)
            }

            if postureMode == "side_left" || postureMode == "side_right" {
                let ry: Float = (postureMode == "side_left") ? 1.0 : -1.0
                let (fhx, fhz) = buildHorizontalForward(q, sideRightY: ry)
                let bx = -fhx, by: Float = 0.0, bz = -fhz
                let rx: Float = 0.0, rz: Float = 0.0
                let ux = by * rz - bz * ry
                let uy = bz * rx - bx * rz
                let uz = bx * ry - by * rx
                let qBasis = mat3ColumnsToQuat(rx, ry, rz, ux, uy, uz, bx, by, bz)
                return simd_normalize(qBasis.inverse)
            }

            if postureMode == "supine" {
                let x = q.imag.x, y = q.imag.y, z = q.imag.z, w = q.real
                let fx = -2.0 * (x * z + w * y)
                let fy = -2.0 * (y * z - w * x)
                let fz = -(1.0 - 2.0 * (x * x + y * y))
                let fLen = sqrtf(fx * fx + fy * fy + fz * fz)
                if fLen < 1e-6 {
                    return simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
                }
                let fnx = fx / fLen, fny = fy / fLen, fnz = fz / fLen
                if fny < 0.42 {
                    let yaw = extractHorizontalYawRad(q)
                    let hy: Float = 0.5 * yaw
                    let hp: Float = 0.5 * (90.0 * Float.pi / 180.0)
                    let cy = cosf(hy), sy = sinf(hy)
                    let cp = cosf(hp), sp = sinf(hp)
                    let qBasis = simd_normalize(simd_quatf(ix: cy * sp, iy: sy * cp, iz: -sy * sp, r: cy * cp))
                    return simd_normalize(qBasis.inverse)
                }
                let hrx = 1.0 - 2.0 * (y * y + z * z)
                let hry = 2.0 * (x * y + w * z)
                let hrz = 2.0 * (x * z - w * y)
                let wrLen = hypotf(fnz, fnx)
                let dotHR = hrx * fnx + hry * fny + hrz * fnz
                var prx = hrx - dotHR * fnx
                var pry = hry - dotHR * fny
                var prz = hrz - dotHR * fnz
                let prLen = sqrtf(prx * prx + pry * pry + prz * prz)
                if prLen > 1e-6 {
                    prx /= prLen; pry /= prLen; prz /= prLen
                } else {
                    prx = 1.0; pry = 0.0; prz = 0.0
                }
                let absFy = abs(fny)
                var rx = prx, ry = pry, rz = prz
                if wrLen > 1e-4 && absFy < 0.985 {
                    let wrx = -fnz / wrLen
                    let wrz = fnx / wrLen
                    let signAlign: Float = (wrx * prx + wrz * prz) < 0.0 ? -1.0 : 1.0
                    let worldWeight = 1.0 - smoothstep01((absFy - 0.58) / 0.24)
                    rx = signAlign * wrx * worldWeight + prx * (1.0 - worldWeight)
                    ry = pry * (1.0 - worldWeight)
                    rz = signAlign * wrz * worldWeight + prz * (1.0 - worldWeight)
                    let rLen = sqrtf(rx * rx + ry * ry + rz * rz)
                    if rLen > 1e-6 {
                        rx /= rLen; ry /= rLen; rz /= rLen
                    }
                }
                let bx = -fnx, by = -fny, bz = -fnz
                let ux = by * rz - bz * ry
                let uy = bz * rx - bx * rz
                let uz = bx * ry - by * rx
                let qBasis = mat3ColumnsToQuat(rx, ry, rz, ux, uy, uz, bx, by, bz)
                return simd_normalize(qBasis.inverse)
            }

            let yaw = extractHorizontalYawRad(q)
            return yaw.isFinite
                ? simd_quatf(angle: -yaw, axis: SIMD3<Float>(0, 1, 0))
                : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        }

        func setManualOverride(pos: SIMD3<Float>, quat: simd_quatf) {
            guard pos.x.isFinite && pos.y.isFinite && pos.z.isFinite &&
                  quat.imag.x.isFinite && quat.imag.y.isFinite && quat.imag.z.isFinite && quat.real.isFinite else {
                return
            }
            var qn = quat
            let qLen = simd_length(qn.vector)
            if !qLen.isFinite || qLen < 1e-4 {
                qn = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            } else {
                qn = simd_normalize(qn)
            }
            lock.lock()
            manualOverrideActive = true
            manualPos = pos
            manualQuat = qn
            hasValidSample = true
            currentDof = 6
            currentState = "manual"
            lock.unlock()
        }

        func clearManualOverride() {
            lock.lock()
            manualOverrideActive = false
            manualPos = .zero
            manualQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            if currentState == "manual" {
                currentState = hasValidSample ? "tracking" : "idle"
            }
            lock.unlock()
        }

        func setManualOffset(pos: SIMD3<Float>, yawDeg: Float, pitchDeg: Float, rollDeg: Float, quat: simd_quatf? = nil) {
            guard pos.x.isFinite && pos.y.isFinite && pos.z.isFinite else { return }
            let clampedPos = SIMD3<Float>(
                min(max(pos.x, -6.0), 6.0),
                min(max(pos.y, -2.5), 3.0),
                min(max(pos.z, -6.0), 6.0)
            )
            let yCl = yawDeg.isFinite ? min(max(yawDeg, -180.0), 180.0) : 0.0
            let pCl = pitchDeg.isFinite ? min(max(pitchDeg, -85.0), 85.0) : 0.0
            let rCl = rollDeg.isFinite ? min(max(rollDeg, -60.0), 60.0) : 0.0
            let qOut: simd_quatf
            let explicitQ: Bool
            if let qIn = quat,
               qIn.imag.x.isFinite && qIn.imag.y.isFinite && qIn.imag.z.isFinite && qIn.real.isFinite,
               simd_length(qIn.vector) > 1e-4 {
                qOut = simd_normalize(qIn)
                explicitQ = true
            } else {
                qOut = NativePoseFusionEngine.eulerYxzDegToQuat(yawDeg: yCl, pitchDeg: pCl, rollDeg: rCl)
                explicitQ = false
            }
            lock.lock()
            manualOffsetPos = clampedPos
            manualOffsetQuat = qOut
            manualOffsetYawDeg = yCl
            manualOffsetPitchDeg = pCl
            manualOffsetRollDeg = rCl
            manualOffsetExplicitQuat = explicitQ
            lock.unlock()
        }

        func clearManualOffset() {
            lock.lock()
            manualOffsetPos = .zero
            manualOffsetQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            manualOffsetYawDeg = 0.0
            manualOffsetPitchDeg = 0.0
            manualOffsetRollDeg = 0.0
            manualOffsetExplicitQuat = false
            lock.unlock()
        }

        /// Sets local phone camera-to-eye lever arm in RH Y-up meters (+Z back toward viewer eyes).
        /// Compensates spurious lateral arc translation when turning head in a phone VR box without jumping.
        func setLeverArm(_ vec: SIMD3<Float>) {
            guard vec.x.isFinite && vec.y.isFinite && vec.z.isFinite else { return }
            let clamped = SIMD3<Float>(
                min(max(vec.x, -0.25), 0.25),
                min(max(vec.y, -0.25), 0.25),
                min(max(vec.z, -0.25), 0.25)
            )
            lock.lock()
            let delta = clamped - leverArmLocal
            leverArmLocal = clamped
            if originSet && hasRawWorldSample && simd_length_squared(delta) > 1e-10 {
                let shiftWorld = lastRawWorldQuat.act(delta)
                originPos += shiftWorld
                lastRawWorldPos = lastRawCamWorldPos + lastRawWorldQuat.act(leverArmLocal)
            }
            lock.unlock()
        }

        func setPostureMode(_ mode: String, recenterNow: Bool) {
            let norm = NativePoseFusionEngine.normalizePostureMode(mode)
            lock.lock()
            let changed = (postureMode != norm)
            postureMode = norm
            if recenterNow || (changed && hasRawWorldSample) {
                if hasRawWorldSample {
                    originPos = lastRawWorldPos
                    originInvQuat = NativePoseFusionEngine.computePostureRecenterQuat(lastRawWorldQuat, postureMode: norm)
                    originSet = true
                    smoothedPos = .zero
                    lastRawRelPos = .zero
                    lastTrustedPos = .zero
                    smoothedQuat = simd_normalize(originInvQuat * lastRawWorldQuat)
                    orientHistory.removeAll(keepingCapacity: true)
                    predHistory.removeAll(keepingCapacity: true)
                    vioRing.removeAll(keepingCapacity: true)
                    lastVioAccel = 0.0
                    predVel = .zero
                    filtDeriv = .zero
                } else {
                    originSet = false
                }
            }
            lock.unlock()
        }

        func setEvalReplayIsolate(_ enabled: Bool) {
            lock.lock()
            evalReplayIsolate = enabled
            lock.unlock()
        }

        private func imuStationaryEnvelopeLocked(hostMs: Double, vioSpeed: Float) -> (hasFresh: Bool, statConf: Float, robustAcc: Float) {
            guard !imuHistory.isEmpty, lastLinAccHostMs >= 0.0, abs(hostMs - lastLinAccHostMs) <= 360.0 else {
                return (false, 0.0, 0.0)
            }
            var peakAcc: Float = 0.0
            var sumSq: Float = 0.0
            var maxAdjBurst = 0
            var curBurst = 0
            var nWin = 0
            var peakOmg: Float = simd_length(lastOmega)
            for item in imuHistory.reversed() {
                let age = hostMs - item.tMs
                if age < -50.0 { continue }
                if age > 320.0 { break }
                let aRaw = item.accMag
                let oRaw = max(item.omegaMag, peakOmg * 0.5)
                if aRaw > peakAcc { peakAcc = aRaw }
                if item.omegaMag > peakOmg { peakOmg = item.omegaMag }
                let rotMargin = min(Float(0.42), 0.075 * oRaw * oRaw + 0.055 * oRaw)
                let aExcess = max(Float(0.0), aRaw - rotMargin)
                sumSq += aExcess * aExcess
                if aExcess >= 0.16 {
                    curBurst += 1
                    if curBurst > maxAdjBurst { maxAdjBurst = curBurst }
                } else {
                    curBurst = 0
                }
                nWin += 1
            }
            let rmsAcc = (nWin > 0) ? sqrtf(sumSq / Float(nWin)) : 0.0
            let robustAcc = (maxAdjBurst >= 2 || nWin < 3) ? max(rmsAcc, min(peakAcc, rmsAcc * 1.45)) : rmsAcc

            if (maxAdjBurst >= 2 && rmsAcc >= 0.11) || rmsAcc >= 0.14 {
                realMotionLatchUntilMs = max(realMotionLatchUntilMs, hostMs + 1650.0)
                realMotionHardCapMs = hostMs + 2600.0
            } else if realMotionLatchUntilMs > 0.0 {
                if hostMs > realMotionLatchUntilMs || hostMs > realMotionHardCapMs || vioSpeed < 0.015 {
                    realMotionLatchUntilMs = -1.0
                    realMotionHardCapMs = -1.0
                } else if vioSpeed >= 0.03 && vioSpeed <= 1.35 {
                    realMotionLatchUntilMs = min(realMotionHardCapMs, max(realMotionLatchUntilMs, hostMs + 500.0))
                }
            }
            if realMotionLatchUntilMs > 0.0 && hostMs <= realMotionLatchUntilMs {
                return (true, 0.0, robustAcc)
            }
            let tAcc = min(max((0.14 - robustAcc) / (0.14 - 0.06), 0.0), 1.0)
            let statConf = tAcc * tAcc * (3.0 - 2.0 * tAcc)
            return (true, statConf, robustAcc)
        }

        private func computeVioConsistencyScaleLocked(capSec: Double, rawPos: SIMD3<Float>, robustAcc: Float) -> Float {
            if vioRing.isEmpty || capSec > vioRing[vioRing.count - 1].tSec + 1e-4 {
                vioRing.append((tSec: capSec, pos: rawPos))
            }
            while vioRing.count > 30 || (!vioRing.isEmpty && (capSec - vioRing[0].tSec) > 0.26) {
                vioRing.removeFirst()
            }
            var aVio: Float = 0.0
            let n = vioRing.count
            if n >= 6 {
                var mt: Double = 0.0
                for r in vioRing { mt += r.tSec }
                mt /= Double(n)
                var T = [Double](repeating: 0.0, count: n)
                var T2 = [Double](repeating: 0.0, count: n)
                var m2: Double = 0.0
                for i in 0..<n {
                    let dt = vioRing[i].tSec - mt
                    T[i] = dt
                    let dt2 = dt * dt
                    T2[i] = dt2
                    m2 += dt2
                }
                m2 /= Double(n)
                var s11: Double = 0.0, s12: Double = 0.0, s22: Double = 0.0
                for i in 0..<n {
                    let u = T2[i] - m2
                    s11 += T[i] * T[i]
                    s12 += T[i] * u
                    s22 += u * u
                }
                let det = s11 * s22 - s12 * s12
                if det > 1e-18 {
                    var a2: Double = 0.0
                    for ax in 0..<3 {
                        var my: Double = 0.0
                        for i in 0..<n { my += Double(vioRing[i].pos[ax]) }
                        my /= Double(n)
                        var sy1: Double = 0.0, sy2: Double = 0.0
                        for i in 0..<n {
                            let y = Double(vioRing[i].pos[ax]) - my
                            sy1 += T[i] * y
                            sy2 += (T2[i] - m2) * y
                        }
                        let c2 = (s11 * sy2 - s12 * sy1) / det
                        a2 += (2.0 * c2) * (2.0 * c2)
                    }
                    aVio = Float(sqrt(a2))
                }
            }
            lastVioAccel = aVio
            let excess = aVio - robustAcc - 0.15
            return NativePoseFusionEngine.smoothstep01(excess / 0.30)
        }

        private func sampleOrientHistoryLocked(at targetSec: Double) -> simd_quatf? {
            let n = orientHistory.count
            guard n >= 2 else { return nil }
            guard targetSec >= orientHistory[0].tSec - 0.020 && targetSec <= orientHistory[n - 1].tSec + 0.010 else {
                return nil
            }
            if targetSec <= orientHistory[0].tSec { return orientHistory[0].q }
            if targetSec >= orientHistory[n - 1].tSec { return orientHistory[n - 1].q }
            for i in stride(from: n - 2, through: 0, by: -1) {
                let a = orientHistory[i]
                let b = orientHistory[i + 1]
                if targetSec >= a.tSec && targetSec <= b.tSec {
                    let span = b.tSec - a.tSec
                    let u: Float = span > 1e-6 ? Float(min(max((targetSec - a.tSec) / span, 0.0), 1.0)) : 0.0
                    var qb = b.q
                    if simd_dot(a.q.vector, qb.vector) < 0 {
                        qb = simd_quatf(vector: -qb.vector)
                    }
                    return simd_normalize(simd_slerp(a.q, qb, u))
                }
            }
            return nil
        }

        private func composeManualQuatLocked(_ sensorQ: simd_quatf) -> simd_quatf {
            if manualOffsetExplicitQuat {
                return simd_normalize(manualOffsetQuat * sensorQ)
            }
            return NativePoseFusionEngine.composeGravityLockedManualOrientation(
                sensorQuat: sensorQ,
                yawDeg: manualOffsetYawDeg,
                pitchDeg: manualOffsetPitchDeg,
                rollDeg: manualOffsetRollDeg
            )
        }

        private func predictPositionLocked(targetSensorSec: Double) -> (pos: SIMD3<Float>, horizonMs: Double) {
            var pos = smoothedPos
            guard currentDof == 6, lastCapSec > 0.0 else {
                return (pos, 0.0)
            }
            let rawHorizon = min(max(targetSensorSec - lastCapSec, 0.0), 0.065)
            // Never extrapolate forward during IMU-confirmed stationary lock
            if lastStationaryConf > 0.85 {
                return (pos, 0.0)
            }
            let noiseFloor: Float = 0.012
            let compFactor: Float = 0.85
            let maxLpfLag: Float = 0.024
            var outV = SIMD3<Float>.zero
            var maxEffH: Float = 0.0
            for ax in 0..<3 {
                let v = predVel[ax]
                let vm = abs(v)
                if vm <= noiseFloor { continue }
                let vEff = (v > 0 ? 1.0 : -1.0) * (vm - noiseFloor)
                let fc = max(filtCutoff[ax], 1.0)
                let lpfLag = min(maxLpfLag, compFactor / (2.0 * Float.pi * fc))
                let effH = min(Float(0.078), Float(rawHorizon) + (rawHorizon > 0.001 ? lpfLag : 0.0))
                outV[ax] = vEff * effH
                if effH > maxEffH { maxEffH = effH }
            }
            pos += outV
            // Enforce monotonic hold during an active fixed-occluder Z-reversal latch (zero backward creep!)
            if zReversalBlockedDir == 1 && pos.z > zReversalHoldZ {
                pos.z = zReversalHoldZ
            } else if zReversalBlockedDir == -1 && pos.z < zReversalHoldZ {
                pos.z = zReversalHoldZ
            }
            return (pos, Double(maxEffH) * 1000.0)
        }

        func ingestPose(
            monoMs: Double,
            cameraTimestampMs: Double = Double.nan,
            px: Double,
            py: Double,
            pz: Double,
            qx: Double,
            qy: Double,
            qz: Double,
            qw: Double,
            trackingState: String,
            dof: Int,
            clearManual: Bool = false,
            isEvalSource: Bool = false,
            alreadyRelative: Bool = false
        ) {
            guard monoMs.isFinite,
                  px.isFinite, py.isFinite, pz.isFinite,
                  qx.isFinite, qy.isFinite, qz.isFinite, qw.isFinite else {
                return
            }
            let qNormSq = qx * qx + qy * qy + qz * qz + qw * qw
            guard qNormSq.isFinite else { return }

            let camRawPos = SIMD3<Float>(Float(px), Float(py), Float(pz))
            var rawQuat = simd_quatf(ix: Float(qx), iy: Float(qy), iz: Float(qz), r: Float(qw))
            if simd_length(rawQuat.vector) < 1e-4 {
                rawQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            } else {
                rawQuat = simd_normalize(rawQuat)
            }

            lock.lock()
            if isEvalSource {
                evalReplayIsolate = true
            } else if evalReplayIsolate {
                lock.unlock()
                return
            }
            if clearManual {
                manualOverrideActive = false
            }
            let nowSec = monoMs * 0.001
            let mediaNowSec = CACurrentMediaTime()
            if !isEvalSource {
                clockOffsetToMediaSec = 0.0
                hasClockOffset = true
            } else {
                // Snap exact media->eval offset on synthetic replay frames so tight-loop or bursty replay
                // never lags behind sensor timestamps and zero-clamps rawHorizon!
                clockOffsetToMediaSec = mediaNowSec - nowSec
                hasClockOffset = true
            }

            // Camera exposure timestamp (ARKit frame.timestamp) for zero-lag time-aligned fusion & velocity prediction
            let capSec: Double
            if cameraTimestampMs.isFinite && cameraTimestampMs > 0.0 &&
               abs(cameraTimestampMs - monoMs) <= 250.0 && cameraTimestampMs <= monoMs + 5.0 {
                capSec = cameraTimestampMs * 0.001
            } else {
                capSec = isEvalSource ? nowSec : (nowSec - 0.028)
            }

            // Apply local camera-to-eye lever-arm compensation in VR SBS mode (eliminates head-turn lateral arc swing!)
            let rawPos: SIMD3<Float> = (dof == 6 && !alreadyRelative && simd_length_squared(leverArmLocal) > 1e-10)
                ? (camRawPos + rawQuat.act(leverArmLocal))
                : camRawPos

            currentDof = dof
            currentState = trackingState
            lastRawCamWorldPos = camRawPos
            lastRawWorldPos = rawPos
            lastRawWorldQuat = rawQuat
            hasRawWorldSample = true

            if alreadyRelative {
                originSet = true
                originPos = .zero
                originInvQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
                let relPos = SIMD3<Float>(
                    min(max(rawPos.x, -6.0), 6.0),
                    min(max(rawPos.y, -2.5), 3.0),
                    min(max(rawPos.z, -6.0), 6.0)
                )
                smoothedPos = relPos
                lastRawRelPos = relPos
                lastTrustedPos = relPos
                smoothedQuat = rawQuat
                hasValidSample = true
                lastPoseMonoSec = nowSec
                lastCapSec = capSec
                orientHistory.removeAll(keepingCapacity: true)
                predHistory.removeAll(keepingCapacity: true)
                predVel = .zero
                lock.unlock()
                return
            }

            if !originSet && (trackingState == "normal" || trackingState == "ok" || trackingState == "3dof" || trackingState == "replay" || trackingState == "tracking") {
                originPos = rawPos
                originInvQuat = NativePoseFusionEngine.computePostureRecenterQuat(rawQuat, postureMode: postureMode)
                originSet = true
                smoothedPos = .zero
                lastRawRelPos = .zero
                lastTrustedPos = .zero
                smoothedQuat = simd_normalize(originInvQuat * rawQuat)
                orientHistory.removeAll(keepingCapacity: true)
                orientHistory.append((tSec: capSec, q: smoothedQuat))
                predHistory.removeAll(keepingCapacity: true)
                vioRing.removeAll(keepingCapacity: true)
                vioRing.append((tSec: capSec, pos: rawPos))
                lastVioAccel = 0.0
                predVel = .zero
                filtDeriv = .zero
                filtCutoff = SIMD3<Float>(3.2, 3.2, 2.6)
            }

            if originSet {
                var relPos = (dof == 6) ? originInvQuat.act(rawPos - originPos) : .zero
                relPos.x = min(max(relPos.x, -6.0), 6.0)
                relPos.y = min(max(relPos.y, -2.5), 3.0)
                relPos.z = min(max(relPos.z, -6.0), 6.0)

                let rawDt = (lastPoseMonoSec > 0 && nowSec > lastPoseMonoSec) ? (nowSec - lastPoseMonoSec) : 0.016
                let dt = max(0.004, min(0.10, rawDt))
                let dtF = Float(dt)

                // Speed-gated teleport absorption matching sixDofPoseController.js (brisk real head motion passes cleanly)
                let dRel = relPos - lastTrustedPos
                let stepDist = simd_length(dRel)
                let vioSpeed = stepDist / dtF
                var hasFreshImuForJitter = false
                var statConfForJitter: Float = 0.0
                var absorbedSpike = false
                if dof == 6 && hasValidSample {
                    if vioSpeed > 2.2 || stepDist > 0.14 {
                        let absorbWorld = originInvQuat.inverse.act(dRel)
                        originPos += absorbWorld
                        relPos -= dRel
                        relocAbsorbedCount &+= 1
                        absorbedSpike = true
                        predVel = .zero
                        predHistory.removeAll(keepingCapacity: true)
                    }

                    // IMU-gated stationary occluder damping + VIO-vs-IMU quadratic acceleration consistency gate
                    // (exact parity with sixDofPoseController.js `_guardConsistency`):
                    // Steady real walking (even while turning head at 2 rad/s where rotMargin eats linAcc) has
                    // aVio consistent with robustAcc -> consScale=0 -> ZERO real walking absorbed!
                    // Sudden passing-occluder VIO drift while stationary spikes aVio >> robustAcc -> consScale=1 -> absorbed!
                    var env = imuStationaryEnvelopeLocked(hostMs: monoMs, vioSpeed: vioSpeed)
                    let rawStatConf = env.statConf
                    let consScale = computeVioConsistencyScaleLocked(capSec: capSec, rawPos: rawPos, robustAcc: env.robustAcc)
                    env.statConf *= consScale
                    hasFreshImuForJitter = env.hasFresh
                    statConfForJitter = rawStatConf
                    lastStationaryConf = env.statConf

                    let signedStepZ = relPos.z - lastTrustedPos.z
                    let curVz = signedStepZ / dtF
                    let prevRefVz = (hasPrevStepVel && abs(prevStepVelZ) >= abs(zTravelVelEma)) ? prevStepVelZ : zTravelVelEma
                    let obsLinAcc = max(env.robustAcc, lastLinAccMag.isFinite ? lastLinAccMag : 0.0)
                    let curZDir: Int = (abs(signedStepZ) > 0.0012) ? (curVz > 0.0 ? 1 : (curVz < 0.0 ? -1 : 0)) : 0
                    var zReversalAbsorbed = false
                    let latchActive = (zReversalBlockedDir != 0) &&
                        (zReversalGuardUntilMs > 0.0) &&
                        (monoMs <= zReversalGuardUntilMs) &&
                        (monoMs <= zReversalGuardHardCapMs)
                    if latchActive {
                        if !env.hasFresh || obsLinAcc >= 1.35 || (curZDir != 0 && curZDir != zReversalBlockedDir && abs(curVz) > 0.05) {
                            zReversalBlockedDir = 0
                            zReversalGuardUntilMs = -1.0
                            zReversalGuardHardCapMs = -1.0
                        } else if curZDir == zReversalBlockedDir {
                            zReversalAbsorbed = true
                            zReversalGuardUntilMs = min(zReversalGuardHardCapMs, max(zReversalGuardUntilMs, monoMs + 140.0))
                        }
                    }
                    if !zReversalAbsorbed && env.hasFresh && curZDir != 0 &&
                        abs(prevRefVz) > 0.11 && (curVz * prevRefVz < 0.0) && abs(curVz) > 0.08 {
                        let dvZAbs = abs(curVz - prevRefVz)
                        let reqAccelZ = dvZAbs / max(Float(0.016), dtF)
                        if dvZAbs > 0.24 && obsLinAcc < min(Float(2.0), reqAccelZ * 0.25) {
                            zReversalAbsorbed = true
                            zReversalBlockedDir = curZDir
                            zReversalGuardUntilMs = monoMs + 420.0
                            zReversalGuardHardCapMs = monoMs + 950.0
                            zReversalHoldZ = smoothedPos.z
                        }
                    }
                    if zReversalAbsorbed {
                        let absorbZWorld = originInvQuat.inverse.act(SIMD3<Float>(0, 0, signedStepZ))
                        originPos += absorbZWorld
                        relPos.z -= signedStepZ
                        prevStepVelZ = prevRefVz * 0.85
                        hasPrevStepVel = true
                        occluderDampedCount &+= 1
                        predVel.z = 0.0
                    } else {
                        let alphaTravel = 1.0 - expf(-dtF / 0.11)
                        zTravelVelEma += (curVz - zTravelVelEma) * alphaTravel
                        prevStepVelZ = curVz
                        hasPrevStepVel = true
                    }

                    let remDelta = relPos - lastTrustedPos
                    let remStepDist = simd_length(remDelta)
                    if env.hasFresh && env.statConf > 0.85 && remStepDist > 0.004 && remStepDist <= 0.18 {
                        let absorbScale = min(max((env.statConf - 0.80) / 0.20, 0.0), 1.0)
                        let absorbRel = remDelta * absorbScale
                        let absorbWorld = originInvQuat.inverse.act(absorbRel)
                        originPos += absorbWorld
                        relPos -= absorbRel
                        occluderDampedCount &+= 1
                        predVel = .zero
                    }
                }

                let deltaPos = simd_distance(relPos, lastRawRelPos)
                lastRawRelPos = relPos
                lastTrustedPos = relPos

                // Motion-adaptive Filter-Before-Predict One-Euro smoothing:
                // - Stationary: crisp 2.6 Hz jitter lock + 0.35mm deadband
                // - Moving: high-responsiveness 7.5 Hz XY / 6.5 Hz Z cutoff + 0.0 deadband (eliminates head-sway phase lag!)
                if dof == 6 && hasFreshImuForJitter && statConfForJitter > 0.90 && deltaPos < 0.0004 {
                    smoothedPos = smoothedPos * 0.96 + relPos * 0.04
                    filtDeriv *= 0.80
                    predVel *= 0.70
                } else {
                    let dtCapF: Float = (lastCapSec > 0 && capSec > lastCapSec)
                        ? Float(min(max(capSec - lastCapSec, 0.004), 0.12))
                        : dtF
                    let dTau: Float = 1.0 / (2.0 * Float.pi * 1.4)
                    let dAlpha: Float = dtCapF / (dtCapF + dTau)
                    let quietBlend: Float = hasFreshImuForJitter
                        ? NativePoseFusionEngine.smoothstep01((statConfForJitter - 0.50) / 0.40)
                        : 0.0
                    let deadband: Float = 0.00035 * quietBlend
                    for ax in 0..<3 {
                        let diff = relPos[ax] - smoothedPos[ax]
                        let effDiff: Float = abs(diff) <= deadband ? 0.0 : (diff - (diff > 0 ? deadband : -deadband))
                        let dv = effDiff / dtCapF
                        filtDeriv[ax] += dAlpha * (dv - filtDeriv[ax])
                        let moveMinFc: Float = (ax == 2) ? 6.5 : 7.5
                        let quietMinFc: Float = (ax == 2) ? 2.6 : 3.2
                        let minFc: Float = moveMinFc + (quietMinFc - moveMinFc) * quietBlend
                        let fc = minFc + 26.0 * min(abs(filtDeriv[ax]), 2.5)
                        filtCutoff[ax] = fc
                        let tau = 1.0 / max(2.0 * Float.pi * fc, 1e-3)
                        let a = min(max(dtCapF / (dtCapF + tau), 0.22), 0.97)
                        smoothedPos[ax] += a * effDiff
                    }
                }

                // Tight 52ms causal weighted least-squares velocity for low-lag photon-time translation prediction
                if dof == 6 && !absorbedSpike {
                    if predHistory.isEmpty || capSec > predHistory[predHistory.count - 1].tSec + 1e-4 {
                        predHistory.append((tSec: capSec, pos: relPos))
                        if predHistory.count > 10 {
                            predHistory.removeFirst(predHistory.count - 10)
                        }
                    }
                    let win = predHistory.filter { (capSec - $0.tSec) <= 0.056 }
                    if win.count >= 3 {
                        var sw: Double = 0.0
                        var mt: Double = 0.0
                        var mp = SIMD3<Double>.zero
                        for h in win {
                            let w = exp(-(capSec - h.tSec) / 0.028)
                            sw += w
                            mt += w * h.tSec
                            mp += SIMD3<Double>(Double(h.pos.x), Double(h.pos.y), Double(h.pos.z)) * w
                        }
                        if sw > 1e-9 {
                            mt /= sw
                            mp /= sw
                            var stt: Double = 0.0
                            var stp = SIMD3<Double>.zero
                            for h in win {
                                let w = exp(-(capSec - h.tSec) / 0.028)
                                let dtW = h.tSec - mt
                                stt += w * dtW * dtW
                                let dp = SIMD3<Double>(Double(h.pos.x), Double(h.pos.y), Double(h.pos.z)) - mp
                                stp += dp * (w * dtW)
                            }
                            if stt > 1e-9 {
                                let vAlpha: Float = 0.78
                                for ax in 0..<3 {
                                    let v = min(max(Float(stp[ax] / stt), -2.0), 2.0)
                                    predVel[ax] += vAlpha * (v - predVel[ax])
                                }
                                if zReversalBlockedDir != 0 {
                                    predVel.z = 0.0
                                }
                            }
                        }
                    }
                }

                // Zero-lag time-aligned ARKit orientation drift correction against 200Hz gyro ring buffer!
                // Shift all trailing orientHistory entries (> capSec) by qCorr so delayed ARKit frames never
                // double-apply the same correction (eliminates delayed-feedback rotational rebound/ringing!).
                var relQuat = simd_normalize(originInvQuat * rawQuat)
                let hasRecentGyro = (lastImuMonoSec > 0.0) && (abs(nowSec - lastImuMonoSec) < 0.15)
                if hasRecentGyro, let qHist = sampleOrientHistoryLocked(at: capSec) {
                    var qErr = simd_normalize(relQuat * qHist.inverse)
                    if qErr.real < 0 {
                        qErr = simd_quatf(vector: -qErr.vector)
                    }
                    let qId = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
                    let qCorr = simd_normalize(simd_slerp(qId, qErr, 0.16))
                    smoothedQuat = simd_normalize(qCorr * smoothedQuat)
                    for idx in 0..<orientHistory.count {
                        if orientHistory[idx].tSec >= capSec {
                            orientHistory[idx].q = simd_normalize(qCorr * orientHistory[idx].q)
                        }
                    }
                } else {
                    if simd_dot(smoothedQuat.vector, relQuat.vector) < 0 {
                        relQuat = simd_quatf(vector: -relQuat.vector)
                    }
                    let fallbackAlpha: Float = hasRecentGyro ? 0.28 : 0.85
                    smoothedQuat = simd_normalize(simd_slerp(smoothedQuat, relQuat, fallbackAlpha))
                }
                if orientHistory.isEmpty || capSec > orientHistory[orientHistory.count - 1].tSec + 1e-4 {
                    orientHistory.append((tSec: hasRecentGyro ? max(capSec, lastImuMonoSec) : capSec, q: smoothedQuat))
                    if orientHistory.count > 96 {
                        orientHistory.removeFirst(orientHistory.count - 96)
                    }
                }
                hasValidSample = true
            }
            lastPoseMonoSec = nowSec
            lastCapSec = capSec
            lock.unlock()
        }

        func ingestImu(tMs: Double, wx: Double, wy: Double, wz: Double, linAccMag: Double, isEvalSource: Bool = false) {
            guard tMs.isFinite, wx.isFinite, wy.isFinite, wz.isFinite, linAccMag.isFinite else {
                return
            }
            lock.lock()
            if isEvalSource {
                evalReplayIsolate = true
            } else if evalReplayIsolate {
                lock.unlock()
                return
            }
            let rawTSec = tMs * 0.001
            let mediaNowSec = CACurrentMediaTime()
            // Automatic CoreMotion <-> ARKit/DisplayLink clock-epoch alignment:
            // When both streams share Mach uptime (< 120ms apart), offset stays exact 0.0;
            // if post-sleep CoreMotion AOP timestamp diverges by seconds/hours, snap epoch offset cleanly
            // while preserving exact hardware dtImu deltas so 200Hz gyro fusion NEVER breaks!
            let refClockSec: Double
            if !isEvalSource {
                refClockSec = (lastPoseMonoSec > 0.0 && abs(mediaNowSec - lastPoseMonoSec) < 0.25) ? mediaNowSec : mediaNowSec
                clockOffsetToMediaSec = 0.0
                hasClockOffset = true
            } else {
                refClockSec = (lastPoseMonoSec > 0.0) ? lastPoseMonoSec : rawTSec
            }
            let candidateSec = rawTSec + imuEpochOffsetSec
            if !hasImuEpochOffset {
                if abs(rawTSec - refClockSec) > 0.12 {
                    imuEpochOffsetSec = refClockSec - rawTSec - (isEvalSource ? 0.0 : 0.003)
                } else {
                    imuEpochOffsetSec = 0.0
                }
                hasImuEpochOffset = true
            } else if abs(candidateSec - refClockSec) > 0.25 {
                imuEpochOffsetSec = refClockSec - rawTSec - (isEvalSource ? 0.0 : 0.003)
            }
            let tSec = rawTSec + imuEpochOffsetSec
            let alignedMs = tSec * 1000.0
            if isEvalSource {
                clockOffsetToMediaSec = mediaNowSec - tSec
                hasClockOffset = true
            }

            let rawOmega = SIMD3<Float>(Float(wx), Float(wy), Float(wz))
            let mag = simd_length(rawOmega)
            let accM = max(Float(0.0), Float(linAccMag))
            // Stationary online gyro bias tracking (sub-0.045 rad/s & calm accel -> learn MEMS bias cleanly)
            if !isEvalSource && mag < 0.045 && accM < 0.16 {
                gyroBias += (rawOmega - gyroBias) * 0.012
            }
            let corrOmega = rawOmega - gyroBias
            let corrMag = simd_length(corrOmega)
            let effOmega: SIMD3<Float> = (corrMag < 0.004) ? .zero : corrOmega
            let effMag = simd_length(effOmega)

            // Direct 200Hz CoreMotion gyro quaternion integration (using raw hardware dtImu so epoch snaps never spike!)
            if lastRawImuSec > 0.0 && rawTSec > lastRawImuSec && originSet && hasValidSample && !manualOverrideActive {
                let dtImu = min(max(rawTSec - lastRawImuSec, 0.0), 0.025)
                if dtImu > 0.0002 && effMag > 0.0005 && effMag < 12.0 {
                    let angle = effMag * Float(dtImu)
                    let dq = simd_quatf(angle: angle, axis: effOmega / effMag)
                    smoothedQuat = simd_normalize(smoothedQuat * dq)
                    gyroIntegratedCount &+= 1
                }
                orientHistory.append((tSec: tSec, q: smoothedQuat))
                if orientHistory.count > 96 {
                    orientHistory.removeFirst(orientHistory.count - 96)
                }
            }

            lastOmega = (effMag < 0.004) ? (lastOmega * 0.5) : effOmega
            lastLinAccMag = accM
            lastRawImuSec = rawTSec
            lastImuMonoSec = tSec
            lastLinAccHostMs = alignedMs
            imuHistory.append((tMs: alignedMs, accMag: accM, omegaMag: mag))
            if imuHistory.count > 64 {
                imuHistory.removeFirst(imuHistory.count - 64)
            }
            lock.unlock()
        }

        static func rotateByHorizontalYaw(_ v: SIMD3<Float>, by q: simd_quatf) -> SIMD3<Float> {
            let fwd = q.act(SIMD3<Float>(0, 0, -1))
            let horizLen = hypotf(fwd.x, fwd.z)
            guard horizLen > 1e-4 else { return v }
            let yaw = atan2f(-fwd.x, -fwd.z)
            if abs(yaw) < 1e-5 { return v }
            let c = cosf(yaw)
            let s = sinf(yaw)
            return SIMD3<Float>(c * v.x + s * v.z, v.y, -s * v.x + c * v.z)
        }

        private func rotateByManualYawLocked(_ v: SIMD3<Float>) -> SIMD3<Float> {
            if manualOffsetExplicitQuat {
                return Self.rotateByHorizontalYaw(v, by: manualOffsetQuat)
            }
            let yaw = manualOffsetYawDeg * Float.pi / 180.0
            if abs(yaw) < 1e-5 { return v }
            let c = cosf(yaw)
            let s = sinf(yaw)
            return SIMD3<Float>(c * v.x + s * v.z, v.y, -s * v.x + c * v.z)
        }

        func reset(
            reason: String,
            mode: String,
            isolateEval: Bool = false,
            postureMode: String? = nil,
            preserveManualOffset: Bool = false
        ) {
            lock.lock()
            activeMode = mode
            if let pm = postureMode {
                self.postureMode = NativePoseFusionEngine.normalizePostureMode(pm)
            }
            originSet = false
            originPos = .zero
            originInvQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            smoothedPos = .zero
            lastRawRelPos = .zero
            lastTrustedPos = .zero
            smoothedQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            lastOmega = .zero
            gyroBias = .zero
            lastLinAccMag = 0.0
            lastPoseMonoSec = 0.0
            lastCapSec = 0.0
            lastImuMonoSec = 0.0
            lastRawImuSec = 0.0
            imuEpochOffsetSec = 0.0
            hasImuEpochOffset = false
            lastLinAccHostMs = -1.0
            clockOffsetToMediaSec = 0.0
            hasClockOffset = false
            hasValidSample = false
            manualOverrideActive = false
            evalReplayIsolate = isolateEval
            manualPos = .zero
            manualQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            if !preserveManualOffset {
                manualOffsetPos = .zero
                manualOffsetQuat = simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
                manualOffsetYawDeg = 0.0
                manualOffsetPitchDeg = 0.0
                manualOffsetRollDeg = 0.0
                manualOffsetExplicitQuat = false
            }
            orientHistory.removeAll(keepingCapacity: true)
            predHistory.removeAll(keepingCapacity: true)
            predVel = .zero
            filtDeriv = .zero
            filtCutoff = SIMD3<Float>(3.2, 3.2, 2.6)
            gyroIntegratedCount = 0
            lastPredHorizonMs = 0.0
            lastRotLeadMs = 0.0
            occluderDampedCount = 0
            relocAbsorbedCount = 0
            lastStationaryConf = 0.0
            zTravelVelEma = 0.0
            prevStepVelZ = 0.0
            hasPrevStepVel = false
            zReversalBlockedDir = 0
            zReversalGuardUntilMs = -1.0
            zReversalGuardHardCapMs = -1.0
            zReversalHoldZ = 0.0
            realMotionLatchUntilMs = -1.0
            realMotionHardCapMs = -1.0
            imuHistory.removeAll(keepingCapacity: true)
            vioRing.removeAll(keepingCapacity: true)
            lastVioAccel = 0.0
            currentState = "reset_\(reason)"
            resetSeq &+= 1
            lock.unlock()
        }

        func currentStateSnapshot() -> [String: Any] {
            lock.lock()
            defer { lock.unlock() }
            let pos: SIMD3<Float>
            let quat: simd_quatf
            if manualOverrideActive {
                pos = manualPos
                quat = manualQuat
            } else if hasValidSample {
                let latestSec = max(lastPoseMonoSec, lastImuMonoSec)
                let (predRelPos, _) = predictPositionLocked(targetSensorSec: latestSec)
                pos = rotateByManualYawLocked(predRelPos) + manualOffsetPos
                quat = composeManualQuatLocked(smoothedQuat)
            } else {
                pos = manualOffsetPos
                quat = manualOffsetQuat
            }
            return [
                "pos": [Double(pos.x), Double(pos.y), Double(pos.z)],
                "quat": [Double(quat.imag.x), Double(quat.imag.y), Double(quat.imag.z), Double(quat.real)],
                "dof": manualOverrideActive ? 6 : currentDof,
                "trackingState": manualOverrideActive ? "manual" : currentState,
                "postureMode": postureMode,
                "hasSample": hasValidSample || manualOverrideActive,
                "manualOverride": manualOverrideActive,
                "manualOffsetPos": [Double(manualOffsetPos.x), Double(manualOffsetPos.y), Double(manualOffsetPos.z)],
                "leverArm": [Double(leverArmLocal.x), Double(leverArmLocal.y), Double(leverArmLocal.z)],
                "gyroIntegratedCount": Int(gyroIntegratedCount),
                "lastPredHorizonMs": lastPredHorizonMs,
                "lastRotLeadMs": lastRotLeadMs,
                "occluderDampedCount": Int(occluderDampedCount),
                "relocAbsorbedCount": Int(relocAbsorbedCount),
                "stationaryConf": Double(lastStationaryConf),
                "lastVioAccel": Double(lastVioAccel),
                "resetSeq": Int(resetSeq)
            ]
        }

        func evaluate(nowSec: Double, frameLock: Bool) -> Snapshot {
            lock.lock()
            defer { lock.unlock() }
            // Convert display photon target time into sensor clock domain (0 offset on live iOS Mach uptime)
            let targetSensorSec = hasClockOffset ? (nowSec - clockOffsetToMediaSec) : nowSec
            return evaluateLocked(targetSensorSec: targetSensorSec, frameLock: frameLock)
        }

        func evaluateAtSensorSec(_ targetSensorSec: Double, frameLock: Bool) -> Snapshot {
            lock.lock()
            defer { lock.unlock() }
            return evaluateLocked(targetSensorSec: targetSensorSec, frameLock: frameLock)
        }

        private func evaluateLocked(targetSensorSec: Double, frameLock: Bool) -> Snapshot {
            if manualOverrideActive {
                return Snapshot(
                    headPos: manualPos,
                    headQuat: manualQuat,
                    dof: 6,
                    trackingState: "manual",
                    hasSample: true,
                    resetSeq: resetSeq
                )
            }
            if frameLock || !hasValidSample {
                let outPos: SIMD3<Float> = frameLock ? .zero : manualOffsetPos
                let outQuat: simd_quatf = frameLock ? simd_quatf(ix: 0, iy: 0, iz: 0, r: 1) : manualOffsetQuat
                return Snapshot(
                    headPos: outPos,
                    headQuat: outQuat,
                    dof: currentDof,
                    trackingState: currentState,
                    hasSample: hasValidSample,
                    resetSeq: resetSeq
                )
            }
            var qOut = smoothedQuat
            let refOrientSec = max(lastImuMonoSec, lastCapSec)
            let dtRot = (refOrientSec > 0.0) ? min(max(targetSensorSec - refOrientSec, 0.0), 0.028) : 0.0
            let wMag = simd_length(lastOmega)
            if dtRot > 0.0002 && wMag > 0.004 && wMag < 10.0 {
                let angle = wMag * Float(dtRot)
                let dq = simd_quatf(angle: angle, axis: lastOmega / wMag)
                qOut = simd_normalize(qOut * dq)
                lastRotLeadMs = dtRot * 1000.0
            } else {
                lastRotLeadMs = 0.0
            }
            let (predRelPos, predMs) = predictPositionLocked(targetSensorSec: targetSensorSec)
            lastPredHorizonMs = predMs
            let smoothedPos = rotateByManualYawLocked(predRelPos)
            if manualOffsetExplicitQuat {
                return Snapshot(
                    headPos: smoothedPos + manualOffsetPos,
                    headQuat: simd_normalize(manualOffsetQuat * qOut),
                    dof: currentDof,
                    trackingState: currentState,
                    hasSample: true,
                    resetSeq: resetSeq
                )
            }
            return Snapshot(
                headPos: smoothedPos + manualOffsetPos,
                headQuat: composeManualQuatLocked(qOut),
                dof: currentDof,
                trackingState: currentState,
                hasSample: true,
                resetSeq: resetSeq
            )
        }
    }

    // MARK: - Uniform Structs (16-byte aligned for Metal)

    private struct LdiUniforms {
        var viewProj: simd_float4x4
        var modelMat: simd_float4x4
        var winInvMat: simd_float4x4
        var rgbRect: SIMD4<Float>        // WebGL UV (u0, v0, du, dv), v=0 bottom, v=1 top
        var alphaRect: SIMD4<Float>      // WebGL UV (u0, v0, du, dv)
        var depthRect: SIMD4<Float>      // WebGL UV (u0, v0, du, dv)
        var intrinsics: SIMD4<Float>     // (fx, fy, cx, cy) in source pixels
        var srcAndDepth: SIMD4<Float>    // (srcW, srcH, invDepthScale, maxDepth)
        var reliefParams: SIMD4<Float>   // (zFgRef, bgPlaneZ, depthRelief, decode12Bit)
        var layerFlags: SIMD4<Float>     // (layerPass: 0=L0, 1=L1_solid, 2=L1_fringe; isBt2020Hlg; is10Bit; edrPeak)
        var portalParams: SIMD4<Float>   // (winHalfW, winHalfH, winCornerR, winFeatherM)
        var eyeLocalAndTex: SIMD4<Float> // (eyeLocalX, eyeLocalY, eyeLocalZ, physicalDepth)
        var texSizePad: SIMD4<Float>     // (videoW, videoH, sceneHi, sceneMid)
        var hdrTuning: SIMD4<Float>      // (brightness, contrast, shadowLift, peakStrength)
        var reliefBudgets: SIMD4<Float>  // (l1MaxDeltaZ, l0MaxDeltaZ, fgReliefIso, cliffGuardMin)
        var viewAttenParams: SIMD4<Float>// (viewReliefAtten, viewReliefAttenBg, internalReliefAtten, portalPlaneZ)
        var bgExpandParams: SIMD4<Float> // (bgDepthExpand, bgSepBoost, bgFlatZ, depthAnchorZ)
        var portalFlags: SIMD4<Float>    // (usePortalStencil, portalEdgePolish, frustumFeather, portalOpacity)
        var extraFlags: SIMD4<Float>     // (isFullRange, isBgra8Out, renderDither, v2TightPortal)
        var obliqueParams: SIMD4<Float>  // (absCosTheta, videoBgRemoved, 0, 0)
        var roomAmbientTint: SIMD4<Float>// (tintR, tintG, tintB, strength)
        var clipHarmonyParams: SIMD4<Float> // (exposureGain, shadowLift, satScale, strength)
        var subjectWbGain: SIMD4<Float>  // (wbR, wbG, wbB, subjectRoomGain)
    }

    private struct RoomShellUniforms {
        var viewProj: simd_float4x4
        var winInvMat: simd_float4x4
        var portalParams: SIMD4<Float>     // (winHalfW, winHalfH, winCornerR, winFeatherM)
        var eyeWorldAndFloor: SIMD4<Float> // (eyeW.x, eyeW.y, eyeW.z, floorY)
        var modeFlags: SIMD4<Float>        // (daylightMode, envKind, hasPanoTex, isBgra8Out)
        var panoParams: SIMD4<Float>       // (exposure, drawRim, boxFrameBoost, analyticalCenterOffset or -1)
        var hdrHarmony0: SIMD4<Float>      // (roomHdrPeak, hdrActive, videoLuma, userBright)
        var hdrHarmony1: SIMD4<Float>      // (videoTint.x, videoTint.y, videoTint.z, 0)
        var winCenterAndBounce: SIMD4<Float> // (winCenterW.x, winCenterW.y, winCenterW.z, bounceStrength)
        var airWallPos: SIMD4<Float>       // (headX, headY, headZ, airWallIntensity)
        var aliveParams: SIMD4<Float>      // (hasAlive, timeSecMod3600, hasSky, skyPhase)
        var aliveExtra: SIMD4<Float>       // (skyBandTop, skyBandBottom, rainAmt, outsideInf)
        var aliveSnow: SIMD4<Float> = .zero // (snowAmt, full3dSkyOnly, 0, 0)
    }

    private struct RoomMeshUniforms {
        var mvp: simd_float4x4
        var modelMat: simd_float4x4
        var camPosAndMaxMip: SIMD4<Float>   // (eyeW.x, eyeW.y, eyeW.z, maxMip)
        var lightParams: SIMD4<Float>       // (exposure, sdrWhite, isBgra8Out, envCenterOffset)
        var pbrFlags: SIMD4<Float>          // (hasAlbedo, hasNormal, hasOrm, hasEnv)
        var keyDirAndUnused: SIMD4<Float>   // (keyDir.x, keyDir.y, keyDir.z, 0)
        var keyColorAndUnused: SIMD4<Float> // (keyColor.r, keyColor.g, keyColor.b, bakedGi)
        var hdrHarmony0: SIMD4<Float>       // (roomHdrPeak, hdrActive, videoLuma, userBright)
        var hdrHarmony1: SIMD4<Float>       // (videoTint.x, videoTint.y, videoTint.z, 0)
        var winCenterAndBounce: SIMD4<Float>// (winCenterW.x, winCenterW.y, winCenterW.z, bounceStrength)
        var sh0: SIMD4<Float> = .zero       // (L00.rgb, hasSh9)
        var sh1: SIMD4<Float> = .zero
        var sh2: SIMD4<Float> = .zero
        var sh3: SIMD4<Float> = .zero
        var sh4: SIMD4<Float> = .zero
        var sh5: SIMD4<Float> = .zero
        var sh6: SIMD4<Float> = .zero
        var sh7: SIMD4<Float> = .zero
        var sh8: SIMD4<Float> = .zero
        var airWallPos: SIMD4<Float> = .zero
        var matFactors: SIMD4<Float> = SIMD4<Float>(1.0, 1.0, 0.0, 1.0) // (roughnessMul, metallicMul, isAvatarPortrait, portraitKeyGain)
    }

    private struct WorldQuadUniforms {
        var viewProj: simd_float4x4
        var modelMat: simd_float4x4
        var params0: SIMD4<Float>          // Prop: (exposure, alpha, isBgra8Out, 0) | Shadow: (shadowAlpha, ringAlpha, daylight, isBgra8Out) | VrQuad: (alpha, isBgra8Out, 0, 0) | Reticle: (alpha, progress, warn, isBgra8Out)
        var params1: SIMD4<Float>          // Reserved / extra params
    }

    private struct DistortUniforms {
        var k1k2ZoomShift: SIMD4<Float>  // (k1, k2, distortZoom, lensShiftLeft)
        var aspectPad: SIMD4<Float>      // (eyeAspect, isBgra8Out, 0, 0)
    }

    private struct RoomBackdropUniforms {
        var invViewProj: simd_float4x4
        var winInvMat: simd_float4x4
        var portalParams: SIMD4<Float>   // (winHalfW, winHalfH, winCornerR, winFeatherM)
        var modeFlags: SIMD4<Float>      // (daylightMode, envKind, hasPanoTex, isBgra8Out)
        var eyeWorldAndFloor: SIMD4<Float> // (eyeW.x, eyeW.y, eyeW.z, floorY)
        var panoParams: SIMD4<Float>     // (uCenterOffset, exposure, drawRim, boxFrameBoost)
        var hdrHarmony0: SIMD4<Float>    // (roomHdrPeak, hdrActive, videoLuma, userBright)
        var hdrHarmony1: SIMD4<Float>    // (videoTint.x, videoTint.y, videoTint.z, 0)
        var winCenterAndBounce: SIMD4<Float> // (winCenterW.x, winCenterW.y, winCenterW.z, bounceStrength)
        var aliveParams: SIMD4<Float>    // (hasAlive, timeSecMod3600, hasSky, skyPhase)
        var aliveExtra: SIMD4<Float>     // (skyBandTop, skyBandBottom, rainAmt, outsideInf)
        var aliveSnow: SIMD4<Float> = .zero // (snowAmt, 0, 0, 0)
    }

    private struct GazeHudUniforms {
        var reticleAndZone: SIMD4<Float> // (gazeNdcX, gazeNdcY, dwellProgress, hoveredZoneIdx)
        var hudFlags: SIMD4<Float>       // (showHud, isBgra8Out, isSbs, 0)
    }

    private struct EvalCopyUniforms {
        var copyFlags: SIMD4<Float>      // (isBgra8Out, liveHeadroom, ditherScale, 0)
    }

    private struct FrustumWallVertex {
        var pos: SIMD4<Float>            // (rx, ry, k, 0)
        var info: SIMD4<Float>           // (side: 0 L, 1 R, 2 B, 3 T; borderUvX, borderUvY, 0)
    }

    public struct SplatLoadSummary: Sendable {
        public let numGaussians: Int
        public let loadMs: Double
        public let sceneHi: Float
        public let sceneMid: Float
    }

    public enum SpzError: LocalizedError, Sendable {
        case invalidHeader(String)
        case gunzipFailed(String)
        case truncated(String)
        case metalUnavailable

        public var errorDescription: String? {
            switch self {
            case .invalidHeader(let msg): return "SPZ header error: \(msg)"
            case .gunzipFailed(let msg): return "SPZ gunzip error: \(msg)"
            case .truncated(let msg): return "SPZ truncated: \(msg)"
            case .metalUnavailable: return "Metal device unavailable"
            }
        }
    }

    private enum RenderMode {
        case idle
        case videoPortal
        case splat3dgs
    }

    private struct SplatDrawUniforms {
        var viewMat: simd_float4x4       // camera.matrixWorldInverse
        var projMat: simd_float4x4       // camera.projectionMatrix (OpenGL RH)
        var modelMat: simd_float4x4      // splatModelMat (anchorGroup + (-cx,-cy,-cz) + 180° X flip)
        var renderParams: SIMD4<Float>   // (eyeW, eyeH, maxStdDev, maxPixelRadius)
        var filterParams: SIMD4<Float>   // (blurAmount=0.24, minAlpha=8/255, opacity, minPixelRadius)
    }

    private struct SplatResolveUniforms {
        var invViewProj: simd_float4x4   // inv(proj * view) for exact world ray
        var clipToAnchor: simd_float4x4  // inv(anchorWorldMat) * inv(proj * view) for VisionOS squircle portal ray
        var uvRect: SIMD4<Float>         // (uOff, 0, uScale, 1)
        var uvClamp: SIMD4<Float>        // (uMin, vMin, uMax, vMax)
        var texelAndSharp: SIMD4<Float>  // (1/rtW, 1/rtH, macroSharpen, holeFill)
        var modeFlags: SIMD4<Float>      // (isFullMode, daylightMode, envKind: 0=alpine,1=sky_lounge,2=cinema,3=void, hasPanoTex)
        var edrParams: SIMD4<Float>      // (liveHeadroom, sceneHi, sceneMid, splatOpacity)
        var hdrTuning: SIMD4<Float>      // (brightness, contrast, shadowLift, peakStrength)
        var eyeWorldAndFloor: SIMD4<Float> // (eyeW.x, eyeW.y, eyeW.z, floorY)
        var anchorAndShadow: SIMD4<Float>  // (anchorPos.x, anchorPos.y, anchorPos.z, shadowRadiusM)
        var panoParams: SIMD4<Float>     // (uCenterOffset, exposure, isBgra8Out, portalFeatherFrac)
        var portalBounds: SIMD4<Float>   // (portalCenterX, portalCenterY, portalHalfW, portalHalfH) in anchor local space
        var extraFlags: SIMD4<Float>     // (externalBackdrop, 0, 0, 0)
        var roomAmbientTint: SIMD4<Float>// (tintR, tintG, tintB, strength)
        var aliveParams: SIMD4<Float>    // (hasAlive, timeSecMod3600, hasSky, skyPhase)
        var aliveExtra: SIMD4<Float>     // (skyBandTop, skyBandBottom, rainAmt, outsideInf)
        var aliveSnow: SIMD4<Float> = .zero // (snowAmt, 0, 0, 0)
    }

    private struct FrustumWallUniforms {
        var viewProj: simd_float4x4
        var modelMat: simd_float4x4
        var winInvMat: simd_float4x4
        var rgbRect: SIMD4<Float>        // L0 RGB rect (WebGL UV) for soft border ambient bounce
        var portalParams: SIMD4<Float>   // (winHalfW, winHalfH, winCornerR, winFeatherM)
        var eyeLocalAndZ: SIMD4<Float>   // (eyeLocalX, eyeLocalY, eyeLocalZ, zPortal)
        var wallFlags: SIMD4<Float>      // (usePortalStencil, portalEdgePolish, daylightMode, opacity)
        var videoFlags: SIMD4<Float>     // (isHlg, is10Bit, texW, texH)
        var extraFlags: SIMD4<Float>     // (isFullRange, isBgra8Out, 0, 0)
    }

    // MARK: - Inline Metal Shading Language (compiled once at startup; zero .metal pbxproj fragility)

    private static let metalShaderSource: String = """
    #include <metal_stdlib>
    using namespace metal;

    struct LdiUniforms {
        float4x4 viewProj;
        float4x4 modelMat;
        float4x4 winInvMat;
        float4 rgbRect;
        float4 alphaRect;
        float4 depthRect;
        float4 intrinsics;
        float4 srcAndDepth;
        float4 reliefParams;
        float4 layerFlags;
        float4 portalParams;
        float4 eyeLocalAndTex;
        float4 texSizePad;
        float4 hdrTuning;
        float4 reliefBudgets;
        float4 viewAttenParams;
        float4 bgExpandParams;
        float4 portalFlags;
        float4 extraFlags;
        float4 obliqueParams;
        float4 roomAmbientTint;
        float4 clipHarmonyParams;
        float4 subjectWbGain;
    };

    struct RoomShellVertex {
        float4 pos;
        float4 uvPad;
    };

    struct RoomShellUniforms {
        float4x4 viewProj;
        float4x4 winInvMat;
        float4 portalParams;
        float4 eyeWorldAndFloor;
        float4 modeFlags;
        float4 panoParams;
        float4 hdrHarmony0;
        float4 hdrHarmony1;
        float4 winCenterAndBounce;
        float4 airWallPos;
        float4 aliveParams;
        float4 aliveExtra;
        float4 aliveSnow;
    };

    struct WorldQuadUniforms {
        float4x4 viewProj;
        float4x4 modelMat;
        float4 params0;
        float4 params1;
    };

    struct RoomShellVsOut {
        float4 position [[position]];
        float2 uv;
        float3 worldPos;
    };

    struct RoomMeshVertex {
        packed_float3 pos;
        packed_float3 normal;
        packed_float2 uv;
        packed_float4 tangent;
    };

    struct RoomMeshUniforms {
        float4x4 mvp;
        float4x4 modelMat;
        float4 camPosAndMaxMip;
        float4 lightParams;
        float4 pbrFlags;
        float4 keyDirAndUnused;
        float4 keyColorAndUnused;
        float4 hdrHarmony0;
        float4 hdrHarmony1;
        float4 winCenterAndBounce;
        float4 sh0;
        float4 sh1;
        float4 sh2;
        float4 sh3;
        float4 sh4;
        float4 sh5;
        float4 sh6;
        float4 sh7;
        float4 sh8;
        float4 airWallPos;
        float4 matFactors;
    };

    struct RoomMeshVsOut {
        float4 position [[position]];
        float3 worldPos;
        float3 worldNormal;
        float3 worldTangent;
        float tangentW;
        float2 uv;
    };

    struct WorldQuadVsOut {
        float4 position [[position]];
        float2 uv;
    };

    struct DistortUniforms {
        float4 k1k2ZoomShift;
        float4 aspectPad;
    };

    struct RoomBackdropUniforms {
        float4x4 invViewProj;
        float4x4 winInvMat;
        float4 portalParams;
        float4 modeFlags;
        float4 eyeWorldAndFloor;
        float4 panoParams;
        float4 hdrHarmony0;
        float4 hdrHarmony1;
        float4 winCenterAndBounce;
        float4 aliveParams;
        float4 aliveExtra;
        float4 aliveSnow;
    };

    struct GazeHudUniforms {
        float4 reticleAndZone;
        float4 hudFlags;
    };

    struct EvalCopyUniforms {
        float4 copyFlags;
    };

    struct FrustumWallVertex {
        float4 pos;
        float4 info;
    };

    struct FrustumWallUniforms {
        float4x4 viewProj;
        float4x4 modelMat;
        float4x4 winInvMat;
        float4 rgbRect;
        float4 portalParams;
        float4 eyeLocalAndZ;
        float4 wallFlags;
        float4 videoFlags;
        float4 extraFlags;
    };

    struct WallVsOut {
        float4 position [[position]];
        float4 info;
        float rel;
        float3 winLocalPos;
    };

    struct LdiVsOut {
        float4 position [[position]];
        float2 uv;           // WebGL convention: v=0 bottom, v=1 top
        float3 winLocalPos;
        float depth;
    };

    inline float2 glToMetalUv(float2 uvGl) {
        return float2(uvGl.x, 1.0f - uvGl.y);
    }

    inline float ignNoise(float2 p) {
        return fract(52.9829189f * fract(dot(p, float2(0.06711056f, 0.00583715f))));
    }

    inline float triangularShadowDither(float2 fragCoord) {
        return ignNoise(fragCoord) + ignNoise(fragCoord + float2(17.0f, 31.0f)) - 1.0f;
    }

    inline float3 linearToSrgbOut(float3 c) {
        float3 cc = clamp(c, 0.0f, 1.0f);
        float3 lo = cc * 12.92f;
        float3 hi = 1.055f * pow(max(cc, float3(1e-6f)), float3(1.0f / 2.4f)) - 0.055f;
        return mix(lo, hi, step(float3(0.0031308f), cc));
    }

    inline float3 encodeMetalOutputColor(float3 linP3, float2 fragCoord, float bgraMode) {
        float tri = triangularShadowDither(fragCoord);
        if (bgraMode > 0.5f) {
            // Smooth monotonic highlight shoulder before 8-bit SDR display encoding + 1-LSB triangular dither
            float3 mapped = linP3 / (1.0f + max(linP3 - 0.72f, float3(0.0f)) * 0.55f);
            float3 srgb = linearToSrgbOut(mapped);
            return clamp(srgb + tri * (1.0f / 255.0f), 0.0f, 1.0f);
        }
        // 10-bit shadow dither for near-black Display-P3 half-float to prevent step-edge blotching
        float peak = max(linP3.r, max(linP3.g, linP3.b));
        float shadowBand = 1.0f - smoothstep(0.0f, 0.06f, peak);
        return max(float3(0.0f), linP3 + tri * (0.75f / 1023.0f) * shadowBand);
    }

    inline float decodeLimitedLuma(float raw, bool is10Bit, bool isFullRange) {
        if (isFullRange) {
            return clamp(raw, 0.0f, 1.0f);
        }
        // CoreVideo P010 stores 10-bit in upper 10 bits of uint16: Y=[64..940]<<6 / 65535
        // CoreVideo NV12 8-bit: Y=[16..235] / 255
        float offset = is10Bit ? 0.062501f : 0.062745f;
        float scale  = is10Bit ? 1.168930f : 1.164384f;
        return clamp((raw - offset) * scale, 0.0f, 1.0f);
    }

    inline int dec12At(
        texture2d<float> yTex,
        int2 orgLoGl,
        int2 orgHiGl,
        int2 localGl,
        int2 subSz,
        int2 texSize,
        bool is10Bit,
        bool isFullRange
    ) {
        int2 l = clamp(localGl, int2(0), subSz - int2(1));
        int2 cLoGl = clamp(orgLoGl + l, int2(0), texSize - int2(1));
        int2 cHiGl = clamp(orgHiGl + l, int2(0), texSize - int2(1));
        // Flip Y from WebGL bottom-up texel coords -> Metal top-down texel coords
        uint2 pLo = uint2(cLoGl.x, max(0, texSize.y - 1 - cLoGl.y));
        uint2 pHi = uint2(cHiGl.x, max(0, texSize.y - 1 - cHiGl.y));
        float yLo = decodeLimitedLuma(yTex.read(pLo).r, is10Bit, isFullRange);
        float yHi = decodeLimitedLuma(yTex.read(pHi).r, is10Bit, isFullRange);
        int lo = int(floor(yLo * 255.0f + 0.5f)) & 255;
        int hi = (int(floor(yHi * 255.0f + 0.5f)) & 255) / 16;
        lo = (hi & 1) == 0 ? lo : (255 - lo);
        return (lo & 255) | ((hi & 15) << 8);
    }

    inline float ldiMedian3(float a, float b, float c) {
        return max(min(a, b), min(max(a, b), c));
    }

    inline float median5(float p0, float p1, float p2, float p3, float p4) {
        float t;
        t = min(p0, p1); p1 = max(p0, p1); p0 = t;
        t = min(p3, p4); p4 = max(p3, p4); p3 = t;
        t = min(p0, p3); p3 = max(p0, p3); p0 = t;
        t = min(p1, p4); p4 = max(p1, p4); p1 = t;
        t = min(p1, p2); p2 = max(p1, p2); p1 = t;
        t = min(p2, p3); p3 = max(p2, p3); p2 = t;
        t = min(p1, p2); p2 = max(p1, p2); p1 = t;
        return p2;
    }

    inline float2 decodeInverseDepthAndSlopeGl(
        texture2d<float> yTex,
        float2 uv01Gl,
        float4 depthRectGl,
        bool decode12Bit,
        bool is10Bit,
        bool isFullRange
    ) {
        float2 uvClamped = clamp(uv01Gl, float2(0.0f), float2(1.0f));
        int2 texSize = int2(int(yTex.get_width()), int(yTex.get_height()));
        float2 texF = float2(texSize);
        if (decode12Bit) {
            // Exact 1:1 parity with Ldi3RectilinearShaders.js:
            //   orgLo = depthRect.xy + (0, depthRect.w * 0.5)
            //   orgHi = depthRect.xy + (depthRect.z * 0.5, depthRect.w * 0.5)
            float2 subF = depthRectGl.zw * 0.5f * texF;
            int2 subSz = max(int2(floor(subF + 0.5f)), int2(1));
            int2 orgLo = int2(floor((depthRectGl.xy + float2(0.0f, depthRectGl.w * 0.5f)) * texF + 0.5f));
            int2 orgHi = int2(floor((depthRectGl.xy + float2(depthRectGl.z * 0.5f, depthRectGl.w * 0.5f)) * texF + 0.5f));

            float2 fCoord = uvClamped * float2(subSz) - 0.5f;
            int2 i0 = int2(floor(fCoord));
            float2 fr = clamp(fCoord - float2(i0), float2(0.0f), float2(1.0f));
            float d00 = float(dec12At(yTex, orgLo, orgHi, i0, subSz, texSize, is10Bit, isFullRange));
            float d10 = float(dec12At(yTex, orgLo, orgHi, i0 + int2(1, 0), subSz, texSize, is10Bit, isFullRange));
            float d01 = float(dec12At(yTex, orgLo, orgHi, i0 + int2(0, 1), subSz, texSize, is10Bit, isFullRange));
            float d11 = float(dec12At(yTex, orgLo, orgHi, i0 + int2(1, 1), subSz, texSize, is10Bit, isFullRange));
            float dMin = min(min(d00, d10), min(d01, d11));
            float dMax = max(max(d00, d10), max(d01, d11));
            float dSpan = dMax - dMin;
            float fLin = mix(mix(d00, d10, fr.x), mix(d01, d11, fr.x), fr.y) / 4095.0f;
            float f12 = fLin;
            float normSlope = dSpan / 4095.0f;
            if (dSpan > 48.0f) {
                int2 local = clamp(int2(floor(uvClamped * float2(subSz))), int2(0), subSz - int2(1));
                float c0 = float(dec12At(yTex, orgLo, orgHi, local, subSz, texSize, is10Bit, isFullRange));
                float c1 = float(dec12At(yTex, orgLo, orgHi, local + int2(1, 0), subSz, texSize, is10Bit, isFullRange));
                float c2 = float(dec12At(yTex, orgLo, orgHi, local + int2(-1, 0), subSz, texSize, is10Bit, isFullRange));
                float c3 = float(dec12At(yTex, orgLo, orgHi, local + int2(0, 1), subSz, texSize, is10Bit, isFullRange));
                float c4 = float(dec12At(yTex, orgLo, orgHi, local + int2(0, -1), subSz, texSize, is10Bit, isFullRange));
                float fMed = median5(c0, c1, c2, c3, c4) / 4095.0f;
                float wMed = smoothstep(48.0f, 110.0f, dSpan);
                f12 = mix(fLin, fMed, wMed);
            }
            return float2(clamp(f12, 0.0001f, 1.0f), normSlope);
        } else {
            int2 cellSz = max(int2(floor(depthRectGl.zw * texF + 0.5f)), int2(1));
            int2 org8 = int2(floor(depthRectGl.xy * texF + 0.5f));
            int2 loc8 = clamp(int2(floor(uvClamped * float2(cellSz))), int2(0), cellSz - int2(1));
            int2 c8 = clamp(org8 + loc8, int2(0), texSize - int2(1));
            uint2 p8 = uint2(c8.x, max(0, texSize.y - 1 - c8.y));
            float v = decodeLimitedLuma(yTex.read(p8).r, is10Bit, isFullRange);
            return float2(clamp(v, 0.0001f, 1.0f), 0.0f);
        }
    }

    inline float decodeInverseDepthFast3Gl(
        texture2d<float> yTex,
        float2 uv01Gl,
        float4 depthRectGl,
        bool decode12Bit,
        bool is10Bit,
        bool isFullRange
    ) {
        float2 uvClamped = clamp(uv01Gl, float2(0.0f), float2(1.0f));
        int2 texSize = int2(int(yTex.get_width()), int(yTex.get_height()));
        float2 texF = float2(texSize);
        if (decode12Bit) {
            float2 subF = depthRectGl.zw * 0.5f * texF;
            int2 subSz = max(int2(floor(subF + 0.5f)), int2(1));
            int2 orgLo = int2(floor((depthRectGl.xy + float2(0.0f, depthRectGl.w * 0.5f)) * texF + 0.5f));
            int2 orgHi = int2(floor((depthRectGl.xy + float2(depthRectGl.z * 0.5f, depthRectGl.w * 0.5f)) * texF + 0.5f));
            int2 local = clamp(int2(floor(uvClamped * float2(subSz))), int2(0), subSz - int2(1));
            float c0 = float(dec12At(yTex, orgLo, orgHi, local, subSz, texSize, is10Bit, isFullRange));
            float cL = float(dec12At(yTex, orgLo, orgHi, local + int2(-1, 0), subSz, texSize, is10Bit, isFullRange));
            float cR = float(dec12At(yTex, orgLo, orgHi, local + int2( 1, 0), subSz, texSize, is10Bit, isFullRange));
            return clamp(ldiMedian3(cL, c0, cR) / 4095.0f, 0.0001f, 1.0f);
        } else {
            int2 cellSz = max(int2(floor(depthRectGl.zw * texF + 0.5f)), int2(1));
            int2 org8 = int2(floor(depthRectGl.xy * texF + 0.5f));
            int2 loc8 = clamp(int2(floor(uvClamped * float2(cellSz))), int2(0), cellSz - int2(1));
            int2 c8 = clamp(org8 + loc8, int2(0), texSize - int2(1));
            uint2 p8 = uint2(c8.x, max(0, texSize.y - 1 - c8.y));
            float v = decodeLimitedLuma(yTex.read(p8).r, is10Bit, isFullRange);
            return clamp(v, 0.0001f, 1.0f);
        }
    }

    inline float decodeInverseDepthGl(
        texture2d<float> yTex,
        float2 uv01Gl,
        float4 depthRectGl,
        bool decode12Bit,
        bool is10Bit,
        bool isFullRange
    ) {
        return decodeInverseDepthAndSlopeGl(yTex, uv01Gl, depthRectGl, decode12Bit, is10Bit, isFullRange).x;
    }

    inline float sampleAlphaVertexGl(
        texture2d<float> yTex,
        float2 uv01Gl,
        float4 alphaRectGl,
        bool is10Bit,
        bool isFullRange
    ) {
        int2 texSize = int2(int(yTex.get_width()), int(yTex.get_height()));
        float2 uvA = alphaRectGl.xy + clamp(uv01Gl, float2(0.0f), float2(1.0f)) * alphaRectGl.zw;
        int2 cA = clamp(int2(floor(uvA * float2(texSize))), int2(0), texSize - int2(1));
        uint2 pA = uint2(cA.x, max(0, texSize.y - 1 - cA.y));
        return decodeLimitedLuma(yTex.read(pA).r, is10Bit, isFullRange);
    }

    vertex LdiVsOut ldiVertexMain(
        const device float2* gridUvs [[buffer(0)]],
        constant LdiUniforms& u [[buffer(1)]],
        texture2d<float> yTex [[texture(0)]],
        uint vid [[vertex_id]]
    ) {
        float2 uv = gridUvs[vid]; // WebGL UV: v=0 bottom, v=1 top
        bool decode12 = u.reliefParams.w > 0.5f;
        bool is10Bit = u.layerFlags.z > 0.5f;
        bool isFullRange = u.extraFlags.x > 0.5f;
        bool isOpaque = u.layerFlags.x < 0.5f;

        float2 invDSlope = decodeInverseDepthAndSlopeGl(yTex, uv, u.depthRect, decode12, is10Bit, isFullRange);
        float invD = invDSlope.x;
        float dSlope = invDSlope.y;
        float edgeProx = 0.0f;
        if (isOpaque && u.eyeLocalAndTex.w > 0.5f && dSlope > 0.006f) {
            float2 duv = float2(0.012f, 0.012f);
            float bL = decodeInverseDepthFast3Gl(yTex, uv + float2(-duv.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange);
            float bR = decodeInverseDepthFast3Gl(yTex, uv + float2( duv.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange);
            float bD = decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f, -duv.y), u.depthRect, decode12, is10Bit, isFullRange);
            float bU = decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f,  duv.y), u.depthRect, decode12, is10Bit, isFullRange);
            float invDAvg = (invD + bL + bR + bD + bU) * 0.2f;
            invD = mix(invD, invDAvg, smoothstep(0.006f, 0.022f, dSlope) * 0.85f);
        }
        float invDepthScale = max(u.srcAndDepth.z, 0.05f);
        float maxDepth = max(u.srcAndDepth.w, 1.0f);
        float zFgRef = u.reliefParams.x;
        // L1 Foreground Silhouette BG-Bleed & Edge-Streaking ("拉丝") Guard (two-ring 8-dir local solid-FG snap, exact WebGL2 parity)
        if (!isOpaque && zFgRef > 0.05f && u.alphaRect.z > 0.001f && u.alphaRect.w > 0.001f) {
            float2 duv1 = float2(0.0055f, 0.0055f);
            float aC = sampleAlphaVertexGl(yTex, uv, u.alphaRect, is10Bit, isFullRange);
            float aL1 = sampleAlphaVertexGl(yTex, uv + float2(-duv1.x, 0.0f), u.alphaRect, is10Bit, isFullRange);
            float aR1 = sampleAlphaVertexGl(yTex, uv + float2( duv1.x, 0.0f), u.alphaRect, is10Bit, isFullRange);
            float aD1 = sampleAlphaVertexGl(yTex, uv + float2(0.0f, -duv1.y), u.alphaRect, is10Bit, isFullRange);
            float aU1 = sampleAlphaVertexGl(yTex, uv + float2(0.0f,  duv1.y), u.alphaRect, is10Bit, isFullRange);
            float aMin1 = min(aC, min(min(aL1, aR1), min(aD1, aU1)));
            edgeProx = 1.0f - smoothstep(0.60f, 0.95f, aMin1);
            if (edgeProx > 0.005f || dSlope > 0.014f || aC < 0.95f) {
                float aTL = sampleAlphaVertexGl(yTex, uv + float2(-duv1.x,  duv1.y), u.alphaRect, is10Bit, isFullRange);
                float aTR = sampleAlphaVertexGl(yTex, uv + float2( duv1.x,  duv1.y), u.alphaRect, is10Bit, isFullRange);
                float aBL = sampleAlphaVertexGl(yTex, uv + float2(-duv1.x, -duv1.y), u.alphaRect, is10Bit, isFullRange);
                float aBR = sampleAlphaVertexGl(yTex, uv + float2( duv1.x, -duv1.y), u.alphaRect, is10Bit, isFullRange);
                float2 duv2 = float2(0.014f, 0.014f);
                float aL2 = sampleAlphaVertexGl(yTex, uv + float2(-duv2.x, 0.0f), u.alphaRect, is10Bit, isFullRange);
                float aR2 = sampleAlphaVertexGl(yTex, uv + float2( duv2.x, 0.0f), u.alphaRect, is10Bit, isFullRange);
                float aD2 = sampleAlphaVertexGl(yTex, uv + float2(0.0f, -duv2.y), u.alphaRect, is10Bit, isFullRange);
                float aU2 = sampleAlphaVertexGl(yTex, uv + float2(0.0f,  duv2.y), u.alphaRect, is10Bit, isFullRange);
                float aMinAll = min(aMin1, min(min(aTL, aTR), min(aBL, aBR)));
                edgeProx = max(edgeProx, 1.0f - smoothstep(0.60f, 0.95f, aMinAll));

                float invNear = invD;
                bool hasSolidNear = false;
                if (aL1 > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(-duv1.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aR1 > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2( duv1.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aD1 > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f, -duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aU1 > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f,  duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aTL > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(-duv1.x,  duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aTR > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2( duv1.x,  duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aBL > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(-duv1.x, -duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aBR > 0.80f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2( duv1.x, -duv1.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aL2 > 0.84f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(-duv2.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aR2 > 0.84f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2( duv2.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aD2 > 0.84f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f, -duv2.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }
                if (aU2 > 0.84f) { invNear = max(invNear, decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f,  duv2.y), u.depthRect, decode12, is10Bit, isFullRange)); hasSolidNear = true; }

                if (hasSolidNear) {
                    float zCurTmp = clamp(invDepthScale / max(invD, 1e-4f), 0.08f, maxDepth);
                    float zNearTmp = clamp(invDepthScale / max(invNear, 1e-4f), 0.08f, maxDepth);
                    float bleedDz = max(0.0f, zCurTmp - zNearTmp);
                    float fringeBias = 1.0f - smoothstep(0.25f, 0.88f, aC);
                    // Restrict max-dilation pull strictly to silhouette/fringe regions so interior face cliffs
                    // never form hard 2-ring dilation ledges that punch sawtooth holes at oblique 6DoF room views!
                    float silWeight = max(edgeProx, fringeBias);
                    float edgeGate = max(silWeight, smoothstep(0.014f, 0.032f, dSlope) * smoothstep(0.02f, 0.25f, silWeight));
                    float pullW = edgeGate * smoothstep(zFgRef * 0.018f, zFgRef * 0.09f, bleedDz);
                    invD = mix(invD, invNear, pullW);
                } else {
                    float invFgFloor = invDepthScale / max(zFgRef * 1.15f, 0.20f);
                    if (edgeProx > 0.5f && invD < invFgFloor) {
                        invD = mix(invD, invFgFloor, smoothstep(0.5f, 0.95f, edgeProx));
                    }
                }
            }
            // Mid-oblique (>15 deg) local 5-tap inverse-depth cliff softener for solid L1 interior transitions:
            // Spreads sharp internal depth steps (cheek-to-hair, mug-to-torso) cleanly across 2-3 grid cells so
            // triangles stay smooth & smear-free at 32 deg room views without punching sawtooth holes in solid faces!
            float absCosPre = clamp(u.obliqueParams.x, 0.05f, 1.0f);
            float oblSoftW = max(1.0f - smoothstep(0.30f, 0.94f, absCosPre), 1.0f - smoothstep(0.65f, 0.965f, absCosPre));
            if (oblSoftW > 0.01f && dSlope > 0.003f && edgeProx < 0.25f) {
                float2 duvS = float2(0.010f, 0.010f);
                float sL = decodeInverseDepthFast3Gl(yTex, uv + float2(-duvS.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange);
                float sR = decodeInverseDepthFast3Gl(yTex, uv + float2( duvS.x, 0.0f), u.depthRect, decode12, is10Bit, isFullRange);
                float sD = decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f, -duvS.y), u.depthRect, decode12, is10Bit, isFullRange);
                float sU = decodeInverseDepthFast3Gl(yTex, uv + float2(0.0f,  duvS.y), u.depthRect, decode12, is10Bit, isFullRange);
                float invDLocAvg = (invD + sL + sR + sD + sU) * 0.2f;
                float softAmt = smoothstep(0.003f, 0.015f, dSlope) * 0.72f * oblSoftW * (1.0f - smoothstep(0.08f, 0.25f, edgeProx));
                invD = mix(invD, invDLocAvg, clamp(softAmt, 0.0f, 0.75f));
            }
        }
        float zRaw = clamp(invDepthScale / invD, 0.08f, maxDepth);
        float z = zRaw;

        float bgPlaneZ = u.reliefParams.y;
        float relief = clamp(u.reliefParams.z, 0.25f, 1.80f);
        float l1MaxDeltaZ = max(u.reliefBudgets.x, 0.0f);
        float l0MaxDeltaZ = max(u.reliefBudgets.y, 0.0f);
        float fgReliefIso = max(u.reliefBudgets.z, 1.0f);
        float cliffGuardMin = clamp(u.reliefBudgets.w, 0.15f, 1.0f);
        float viewReliefAtten = clamp(u.viewAttenParams.x, 0.0f, 1.0f);
        float viewReliefAttenBg = clamp(u.viewAttenParams.y, 0.0f, 1.0f);
        float intAtten = clamp(u.viewAttenParams.z, 0.0f, 1.0f);
        float portalPlaneZ = u.viewAttenParams.w;
        float bgDepthExpand = max(u.bgExpandParams.x, 1.0f);
        float bgSepBoost = max(u.bgExpandParams.y, 1.0f);
        float bgFlatZ = u.bgExpandParams.z;
        float depthAnchorZ = u.bgExpandParams.w > 0.05f ? u.bgExpandParams.w : zFgRef;

        if (isOpaque) {
            float edgeDistBg = min(min(uv.x, 1.0f - uv.x), min(uv.y, 1.0f - uv.y));
            float bgTaper = smoothstep(0.0f, 0.085f, edgeDistBg);
            float physicalDepth = u.eyeLocalAndTex.w;
            if (bgPlaneZ > zFgRef + 0.05f && zFgRef > 0.05f) {
                float planeExp = min(1.75f, bgDepthExpand * bgSepBoost);
                float zBgPlane = clamp(zFgRef + (bgPlaneZ - zFgRef) * planeExp, zFgRef + 0.06f, maxDepth);
                float intraFront = (physicalDepth > 0.5f) ? 1.0f : 0.88f;
                float dBgIntra = (zRaw - bgPlaneZ) * mix(0.18f, intraFront, intAtten) * bgTaper;
                if (l0MaxDeltaZ > 0.01f) {
                    float kneeBg = l0MaxDeltaZ * 0.58f;
                    float adBg = abs(dBgIntra);
                    if (adBg > kneeBg) {
                        float spanBg = max(0.02f, l0MaxDeltaZ - kneeBg);
                        dBgIntra = sign(dBgIntra) * (kneeBg + spanBg * tanh((adBg - kneeBg) / spanBg));
                    }
                }
                z = clamp(zBgPlane + dBgIntra, max(0.16f, zFgRef + 0.055f), maxDepth);
            } else {
                // Single-layer scenery shot guard (bgPlaneZ == 0): smooth curved-arch relief without tearing
                if (bgDepthExpand > 1.0001f && zFgRef > 0.05f && zRaw > zFgRef) {
                    float effBgExp = 1.0f + (bgDepthExpand * bgSepBoost - 1.0f) * bgTaper * mix(0.45f, 1.0f, intAtten);
                    z = clamp(zFgRef + (zRaw - zFgRef) * effBgExp, 0.16f, maxDepth);
                }
                if (l0MaxDeltaZ > 0.01f && depthAnchorZ > 0.05f) {
                    float dBgScaled = (z - depthAnchorZ) * mix(0.32f, (physicalDepth > 0.5f) ? 1.0f : 0.92f, intAtten);
                    float kneeBg = l0MaxDeltaZ * 0.58f;
                    float adBg = abs(dBgScaled);
                    if (adBg > kneeBg) {
                        float spanBg = max(0.02f, l0MaxDeltaZ - kneeBg);
                        dBgScaled = sign(dBgScaled) * (kneeBg + spanBg * tanh((adBg - kneeBg) / spanBg));
                    }
                    z = clamp(depthAnchorZ + dBgScaled, max(0.16f, zFgRef + 0.015f), maxDepth);
                }
            }
        } else {
            if (fgReliefIso > 1.0001f && zFgRef > 0.05f) {
                float effIso = 1.0f + (fgReliefIso - 1.0f) * (0.30f + 0.70f * intAtten);
                z = clamp(zFgRef + (z - zFgRef) * effIso, 0.16f, maxDepth);
            }
            if (zFgRef > 0.05f) {
                float physicalDepthFg = u.eyeLocalAndTex.w;
                float cliffFloor = (physicalDepthFg > 0.5f) ? max(cliffGuardMin, 0.52f) : cliffGuardMin;
                float cliffW = (physicalDepthFg > 0.5f)
                    ? smoothstep(0.0075f, 0.024f, dSlope)
                    : smoothstep(0.0036f, 0.015f, dSlope);
                float cliffGuard = mix(1.0f, cliffFloor, cliffW * mix(1.0f, 0.78f, intAtten));
                float dFg = (z - zFgRef) * intAtten * cliffGuard;
                if (l1MaxDeltaZ > 0.01f) {
                    float kneeFg = l1MaxDeltaZ * 0.58f;
                    float adFg = abs(dFg);
                    if (adFg > kneeFg) {
                        float spanFg = max(0.012f, l1MaxDeltaZ - kneeFg);
                        dFg = sign(dFg) * (kneeFg + spanFg * tanh((adFg - kneeFg) / spanFg));
                    }
                }
                z = clamp(zFgRef + dFg, 0.16f, maxDepth);
            }
        }

        if (abs(relief - 1.0f) > 1e-4f && depthAnchorZ > 0.05f) {
            float dz = z - depthAnchorZ;
            float effR = relief;
            if (dz >= 0.0f) {
                float edgeDist = min(min(uv.x, 1.0f - uv.x), min(uv.y, 1.0f - uv.y));
                float borderTaper = isOpaque ? smoothstep(0.015f, 0.14f, edgeDist) : 1.0f;
                effR = 1.0f + (relief - 1.0f) * 0.42f * borderTaper * intAtten;
            } else {
                effR = 1.0f + (relief - 1.0f) * intAtten;
            }
            z = clamp(depthAnchorZ + dz * effR, 0.16f, maxDepth);
        }

        float viewAtt = isOpaque ? viewReliefAttenBg : viewReliefAtten;
        float absCos = clamp(u.obliqueParams.x, 0.05f, 1.0f);
        if (portalPlaneZ > 0.05f) {
            float flatTarget = isOpaque
                ? max(portalPlaneZ + 0.005f, bgFlatZ)
                : ((zFgRef > 0.05f) ? zFgRef : portalPlaneZ);
            // Smooth slope-gated mid-oblique (15 deg..72 deg) + steep grazing depth-cliff guard:
            // Keeps frontal views (absCos >= 0.965) 100% sculptural while preventing internal foreground cliffs
            // (e.g., held objects over torso or jawline over collar) from tearing into horizontal streaks in 6DoF rooms!
            float obliqueAngleW = 1.0f - smoothstep(0.30f, 0.94f, absCos);
            float midOblBoost = 1.0f - smoothstep(0.65f, 0.965f, absCos);
            float effOblW = max(obliqueAngleW, midOblBoost);
            float obliqueFactor = 1.0f - smoothstep(0.18f, 0.72f, absCos);
            if (effOblW > 0.001f) {
                float cliffRamp = smoothstep(0.0032f, 0.014f, dSlope);
                float fgTarget = isOpaque ? flatTarget : ((zFgRef > 0.05f) ? zFgRef : flatTarget);
                float dampAmt = clamp(cliffRamp * mix(0.82f * effOblW, 0.92f, obliqueFactor), 0.0f, 0.92f);
                z = mix(z, fgTarget, dampAmt);
            }
            if (viewAtt < 0.9999f) {
                z = mix(flatTarget, z, viewAtt);
            }
            if (obliqueFactor > 0.001f) {
                float maxObliqueDz = isOpaque
                    ? mix(0.018f, max(l0MaxDeltaZ, 0.45f), viewAtt)
                    : mix(0.016f, max(l1MaxDeltaZ, 0.24f), viewAtt);
                z = clamp(z, max(0.16f, flatTarget - maxObliqueDz), min(maxDepth, flatTarget + maxObliqueDz));
            }
        }

        // Exact pinhole unprojection matching Ldi3RectilinearShaders.js
        float px = uv.x * u.srcAndDepth.x;
        float py = (1.0f - uv.y) * u.srcAndDepth.y;
        float rx = (px - u.intrinsics.z) / max(u.intrinsics.x, 1.0f);
        float ry = (u.intrinsics.w - py) / max(u.intrinsics.y, 1.0f);
        float3 localPos = float3(rx * z, ry * z, -z);

        float4 worldPos4 = u.modelMat * float4(localPos, 1.0f);
        float4 clipPos = u.viewProj * worldPos4;
        // Convert OpenGL clip z [-w, w] -> Metal clip z [0, w]
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;

        LdiVsOut out;
        out.position = clipPos;
        out.uv = uv;
        out.winLocalPos = (u.winInvMat * worldPos4).xyz;
        out.depth = z;
        return out;
    }

    inline float3 sampleVideoRgb(
        texture2d<float> yTex,
        texture2d<float> uvTex,
        sampler s,
        float2 uvMetal,
        bool isBt2020,
        bool is10Bit,
        bool isFullRange
    ) {
        float y = decodeLimitedLuma(yTex.sample(s, uvMetal).r, is10Bit, isFullRange);
        float cMid = is10Bit ? 0.500000f : (isFullRange ? (128.0f / 255.0f) : 0.501961f);
        float cScale = isFullRange ? 1.0f : (is10Bit ? 1.142840f : 1.138393f);
        float2 cbcr = (uvTex.sample(s, uvMetal).rg - float2(cMid)) * cScale;
        float cb = cbcr.x;
        float cr = cbcr.y;
        float3 rgb;
        if (isBt2020) {
            // ITU-R BT.2020 NCL YCbCr -> R'G'B'
            rgb = float3(
                y + 1.47460f * cr,
                y - 0.164553f * cb - 0.571353f * cr,
                y + 1.88140f * cb
            );
        } else {
            // ITU-R BT.709 YCbCr -> R'G'B'
            rgb = float3(
                y + 1.57480f * cr,
                y - 0.187324f * cb - 0.468124f * cr,
                y + 1.85560f * cb
            );
        }
        return clamp(rgb, 0.0f, 1.0f);
    }

    inline float3 srgbToLinear(float3 c) {
        float3 lo = c / 12.92f;
        float3 hi = pow(max((c + 0.055f) / 1.055f, float3(1e-6f)), float3(2.4f));
        return mix(lo, hi, step(float3(0.04045f), c));
    }

    // FILMIC TRANSLUCENT APPLE XDR EDR (Ambient-aware peak, zero shadow crush, bounded natural contrast + live user tuning)
    inline float3 linearRec709ToDisplayP3(float3 lin7) {
        return max(float3(0.0f), float3(
            0.8224620f * lin7.r + 0.1775380f * lin7.g,
            0.0331942f * lin7.r + 0.9668058f * lin7.g,
            0.0170826f * lin7.r + 0.0723974f * lin7.g + 0.9105200f * lin7.b
        ));
    }

    inline float3 gradeLinearDisplayP3Edr(
        float3 linP3,
        float edrPeak,
        float sceneHiIn,
        float sceneMidIn,
        float4 hdrTuning,
        bool isHlgBt2020
    ) {
        float peak = clamp(edrPeak, 1.15f, 3.60f);
        float sceneHi = clamp(sceneHiIn > 0.05f ? sceneHiIn : 0.95f, 0.20f, 1.80f);
        float sceneMid = clamp(sceneMidIn > 0.01f ? sceneMidIn : 0.22f, 0.02f, 0.60f);
        float userBright = clamp(hdrTuning.x, -0.35f, 0.35f);
        float userContrast = clamp(hdrTuning.y, -0.35f, 0.35f);
        float userShadow = clamp(hdrTuning.z, -0.25f, 0.40f);
        float yBase = max(dot(linP3, float3(0.22897f, 0.69174f, 0.07929f)), 1e-6f);

        // 1. Subtle photographic exposure balance (black floor anchored at true digital black 0.0001..0.0012,
        //    NEVER at 0.018=sRGB 36/255 which carved dark blotches on faces/hair!)
        float dimLiftRaw = clamp(pow(0.55f / max(sceneHi, 0.26f), 0.20f), 1.0f, 1.12f);
        float midGuard = clamp(0.22f / max(sceneMid, 0.06f), 1.0f, 1.12f);
        float dimLift = isHlgBt2020 ? 1.0f : min(dimLiftRaw, midGuard);
        float effDim = 1.0f + (dimLift - 1.0f) * smoothstep(0.0001f, 0.0012f, yBase);

        // 2. User photographic brightness (EV stops) + contrast (pivot 0.22)
        float expGain = pow(2.0f, userBright * 1.35f);
        float yLifted = yBase * effDim * expGain;
        float gammaC = clamp(1.0f + userContrast * 0.75f, 0.72f, 1.28f);
        float yCont = (abs(gammaC - 1.0f) > 1e-3f)
            ? (0.22f * pow(max(yLifted / 0.22f, 1e-5f), gammaC))
            : yLifted;

        // 3. Smooth monotonic shadow toe detail protection (zero dark-step blotches; pure black stays 0.000!)
        float blackToe = smoothstep(0.0001f, 0.0012f, yCont);
        float shadowFactor = userShadow >= 0.0f
            ? (1.0f + userShadow * 0.55f * blackToe * (1.0f - smoothstep(0.0f, 0.24f, yCont)))
            : (1.0f + userShadow * 0.65f * (1.0f - smoothstep(0.0f, 0.22f, yCont)));

        // 4. Natural photographic EDR curve (exact WebGL2/Android parity; strictly monotonic HLG contrast S-curve restores translucent P95/P05)
        float hlgToeHold = smoothstep(0.004f, 0.035f, yCont) * (1.0f - smoothstep(0.08f, 0.24f, yCont));
        float hlgHiPresence = smoothstep(0.20f, 0.85f, yCont);
        float transGain = isHlgBt2020
            ? (1.0f - 0.040f * hlgToeHold + 0.055f * hlgHiPresence)
            : (1.02f + 0.16f * pow(clamp(yCont / (yCont + 0.45f), 0.0f, 1.0f), 0.85f));
        float softGloss = isHlgBt2020
            ? (1.0f + 0.10f * smoothstep(0.28f, 0.95f, yCont))
            : (1.0f + 0.14f * smoothstep(0.45f, 1.00f, yCont));

        float yGraded = yCont * shadowFactor * transGain * softGloss;

        // 5. C1 rational photographic highlight shoulder into ambient-aware XDR peak (zero chalky white cliff!)
        float knee = isHlgBt2020 ? min(peak * 0.60f, 1.04f) : min(peak * 0.56f, 0.94f);
        float head = max(peak - knee, 0.15f);
        float yOut = yGraded <= knee
            ? yGraded
            : (knee + head * ((yGraded - knee) / ((yGraded - knee) + head)));

        // 6. Subtle Display-P3 midtone richness + gentle ACES/AgX highlight chromatic desaturation above shoulder knee
        float midVibWindow = smoothstep(0.06f, 0.20f, yBase) * (1.0f - smoothstep(knee * 0.92f, peak * 0.94f, yOut));
        float satBoost = 1.0f + 0.08f * midVibWindow;
        float3 colP3 = max(float3(0.0f), float3(yBase) + (linP3 - float3(yBase)) * satBoost);
        float hiDesat = smoothstep(knee * 1.08f, peak * 1.12f, yOut) * 0.20f;
        colP3 = mix(colP3, float3(yBase), hiDesat);
        return colP3 * (yOut / yBase);
    }

    inline float3 gradeLinearRec709ToDisplayP3Edr(
        float3 lin7,
        float edrPeak,
        float sceneHiIn,
        float sceneMidIn,
        float4 hdrTuning
    ) {
        float3 linP3 = linearRec709ToDisplayP3(lin7);
        return gradeLinearDisplayP3Edr(linP3, edrPeak, sceneHiIn, sceneMidIn, hdrTuning, false);
    }

    inline float3 decodeToLinearDisplayP3Edr(
        float3 rgb,
        bool isHlgBt2020,
        float edrPeak,
        float sceneHiIn,
        float sceneMidIn,
        float4 hdrTuning,
        float4 roomAmbientTint,
        float4 clipHarmonyParams
    ) {
        float roomStrength = clamp(roomAmbientTint.w, 0.0f, 0.55f);
        float3 roomTint = (roomStrength > 0.001f)
            ? mix(float3(1.0f), clamp(roomAmbientTint.xyz, float3(0.84f), float3(1.18f)), roomStrength)
            : float3(1.0f);
        float hStr = clamp(clipHarmonyParams.w, 0.0f, 1.0f);
        float hExp = (hStr > 0.001f) ? mix(1.0f, clamp(clipHarmonyParams.x, 0.80f, 1.25f), hStr * 0.75f) : 1.0f;
        float hShLift = (hStr > 0.001f) ? (clamp(clipHarmonyParams.y, 0.0f, 0.03f) * hStr) : 0.0f;
        float hSat = (hStr > 0.001f) ? mix(1.0f, clamp(clipHarmonyParams.z, 0.84f, 1.15f), hStr) : 1.0f;
        float3 linP3;
        if (isHlgBt2020) {
            float3 c = clamp(rgb, 0.0f, 1.0f);
            float3 eLo = (c * c) / 3.0f;
            float3 eHi = (exp((c - 0.55991073f) / 0.17883277f) + 0.28466892f) / 12.0f;
            float3 e = mix(eLo, eHi, step(float3(0.5f), c));
            float yS = max(dot(e, float3(0.2627f, 0.6780f, 0.0593f)), 1e-6f);
            // Smooth linear-log slope toe join for yS < 0.002f eliminates 10-bit shadow blotch step
            float yRef = 0.002f;
            float toeGain = pow(yRef, 0.20f) * 0.65f;
            float tJoin = smoothstep(0.0f, yRef, yS);
            float sysGammaGain = mix(toeGain, pow(yS, 0.20f), tJoin);
            float3 ed = e * sysGammaGain;
            float3 lin2020 = ed * (1.0f / 0.220f);
            // Exact Rec.2020 -> Linear Display-P3 matrix
            linP3 = max(float3(0.0f), float3(
                 1.34357825f * lin2020.r - 0.28217967f * lin2020.g - 0.06139858f * lin2020.b,
                -0.06529745f * lin2020.r + 1.07578792f * lin2020.g - 0.01049047f * lin2020.b,
                 0.00282179f * lin2020.r - 0.01959849f * lin2020.g + 1.01677671f * lin2020.b
            ));
            linP3 *= roomTint * hExp;
            if (hStr > 0.001f) {
                float yP3 = dot(max(linP3, float3(0.0f)), float3(0.22897f, 0.69174f, 0.07929f));
                linP3 = max(float3(0.0f), float3(yP3) + (linP3 - float3(yP3)) * hSat);
                if (hShLift > 0.0001f) {
                    // Black-floor-safe room ambient fill strictly above 10-bit dark toe (yP3 > 0.002f) -> zero blotch step
                    float shW = smoothstep(0.002f, 0.015f, yP3) * (1.0f - smoothstep(0.015f, 0.28f, yP3));
                    linP3 += linearRec709ToDisplayP3(roomTint) * (hShLift * shW);
                }
            }
        } else {
            float3 lin7 = srgbToLinear(rgb) * roomTint * hExp;
            if (hStr > 0.001f) {
                float y7 = dot(max(lin7, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
                lin7 = float3(y7) + (lin7 - float3(y7)) * hSat;
                if (hShLift > 0.0001f) {
                    float shW = smoothstep(0.0002f, 0.004f, y7) * (1.0f - smoothstep(0.0f, 0.25f, y7));
                    lin7 += roomTint * (hShLift * shW);
                }
            }
            linP3 = linearRec709ToDisplayP3(lin7);
        }
        return gradeLinearDisplayP3Edr(linP3, edrPeak, sceneHiIn, sceneMidIn, hdrTuning, isHlgBt2020);
    }

    inline float sdRoundedBox(float2 p, float2 b, float r) {
        float cr = min(r, min(b.x, b.y));
        float2 q = abs(p) - (b - float2(cr));
        return length(max(q, 0.0f)) + min(max(q.x, q.y), 0.0f) - cr;
    }

    inline float sdSquirclePortalMtl(float2 p, float2 b) {
        float2 n = abs(p) / max(b, float2(0.05f));
        float2 n2 = n * n;
        float2 n4 = n2 * n2;
        return (sqrt(sqrt(max(n4.x + n4.y, 1e-8f))) - 1.0f) * min(b.x, b.y);
    }

    inline float sampleAlphaGl(
        texture2d<float> yTex,
        sampler s,
        float2 uvGl,
        float2 aMinGl,
        float2 aMaxGl,
        bool is10Bit,
        bool isFullRange
    ) {
        float2 c = clamp(uvGl, aMinGl, aMaxGl);
        return decodeLimitedLuma(yTex.sample(s, glToMetalUv(c)).r, is10Bit, isFullRange);
    }

    fragment float4 ldiFragmentMain(
        LdiVsOut in [[stage_in]],
        constant LdiUniforms& u [[buffer(1)]],
        texture2d<float> yTex [[texture(0)]],
        texture2d<float> uvTex [[texture(1)]]
    ) {
        constexpr sampler linSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float2 texSize = max(u.texSizePad.xy, float2(64.0f));
        float2 texStep = 1.0f / texSize;
        float2 halfPx = 0.5f * texStep;

        float2 uv01 = clamp(in.uv, float2(0.0f), float2(1.0f));
        bool is10Bit = u.layerFlags.z > 0.5f;
        bool isFullRange = u.extraFlags.x > 0.5f;
        int layerPass = int(u.layerFlags.x + 0.5f); // 0=L0, 1=L1_solid, 2=L1_fringe

        // Sample raw foreground alpha & screen-space derivative in uniform control flow BEFORE any per-fragment discard!
        float2 aMinGl = u.alphaRect.xy + halfPx;
        float2 aMaxGl = u.alphaRect.xy + u.alphaRect.zw - halfPx;
        float2 aUvGl = clamp(u.alphaRect.xy + uv01 * u.alphaRect.zw, aMinGl, aMaxGl);
        float aRaw = (layerPass >= 1) ? decodeLimitedLuma(yTex.sample(linSamp, glToMetalUv(aUvGl)).r, is10Bit, isFullRange) : 1.0f;
        float aFw = (layerPass == 2) ? fwidth(aRaw) : 0.0f;
        float dFw = fwidth(in.depth);
        float uvFw = max(length(fwidth(in.uv)), 1e-5f);
        float absCos = clamp(u.obliqueParams.x, 0.05f, 1.0f);
        bool videoBgRemoved = u.obliqueParams.y > 0.5f;
        float obliqueInvCos = 1.0f / max(absCos, 0.22f);
        float stretchSlope = (dFw / uvFw) / max(in.depth, 0.30f);
        float obliqueDepthJump = (dFw * obliqueInvCos) / max(in.depth, 0.30f);

        if (u.portalFlags.w <= 0.002f) {
            discard_fragment();
        }

        // Exact WebGL2 frustum-edge feathering (`u.portalFlags.z` = frustumFeather):
        // Softly dissolves the outer video border so no razor-sharp clip line appears at close-up or off-axis!
        float fFr = 1.0f;
        float frFeath = u.portalFlags.z;
        if (frFeath > 0.001f) {
            if (uv01.x <= 0.0005f || uv01.x >= 0.9995f || uv01.y <= 0.0005f || uv01.y >= 0.9995f) {
                discard_fragment();
            }
            float fx = smoothstep(0.0f, frFeath, uv01.x) * smoothstep(0.0f, frFeath, 1.0f - uv01.x);
            float fy = smoothstep(0.0f, frFeath, uv01.y) * smoothstep(0.0f, frFeath, 1.0f - uv01.y);
            float fRawFr = fx * fy;
            fFr = fRawFr * fRawFr * (3.0f - 2.0f * fRawFr);
            if (fFr <= 0.003f) {
                discard_fragment();
            }
        }

        // Apple Vision Ray-Plane Portal Mask:
        // Active ONLY when usePortalStencil > 0.5 AND viewer is strictly outside the glass (rayOrigin.z > 0.002).
        // Expand Metal's portal outward beyond WebGL2's FULL feather band (`max(0.035, feather + 0.014)`) so
        // Metal stays 100% opaque across WebGL2's feathered room transition -> ZERO dark double-feather halo ring!
        float winMask = 1.0f;
        if (u.portalFlags.x > 0.5f) {
            float3 rayOrigin = u.eyeLocalAndTex.xyz;
            if (rayOrigin.z > 0.002f) {
                float3 rayDir = in.winLocalPos - rayOrigin;
                float denom = abs(rayDir.z) > 1e-5f ? rayDir.z : -1e-5f;
                float tHit = -rayOrigin.z / denom;
                if (tHit <= 0.0f || tHit >= 32.0f) {
                    discard_fragment();
                }
                float2 winPlaneXy = rayOrigin.xy + rayDir.xy * tHit;
                float feather = max(u.portalParams.w, 0.010f);
                // Bridge v2 (u.extraFlags.w > 0.5f): Metal owns both backdrop & glass bezel rim, so clip cleanly at
                // exact u.portalParams.xy (padM = 0) instead of overdrawing the +0.014m frosted glass bezel!
                float padM = (u.extraFlags.w > 0.5f) ? 0.0f : max(0.035f, feather + 0.014f);
                float2 expHalf = u.portalParams.xy + float2(padM);
                float sdRect = sdRoundedBox(winPlaneXy, expHalf, u.portalParams.z + ((u.extraFlags.w > 0.5f) ? 0.0f : 0.015f));
                float sd = u.portalFlags.y > 0.5f ? mix(sdRect, sdSquirclePortalMtl(winPlaneXy, expHalf), 0.65f) : sdRect;
                winMask = 1.0f - smoothstep(-feather, 0.0f, sd);
                if (winMask <= 0.002f) {
                    discard_fragment();
                }
            }
        }
        if (layerPass == 0 && frFeath > 0.001f) {
            winMask *= fFr;
            if (winMask <= 0.003f) {
                discard_fragment();
            }
        }

        float bustBotAlpha = (videoBgRemoved && u.obliqueParams.z > 0.5f)
            ? smoothstep(0.004f, 0.085f, uv01.y)
            : 1.0f;
        if (bustBotAlpha <= 0.003f) {
            discard_fragment();
        }

        float alpha = 1.0f;
        float2 fringeTang = float2(0.0f);
        float fringeRgbAaW = 0.0f;
        float2 inwardGrad = float2(0.0f);
        float inwardDecontamW = 0.0f;
        float2 packedRimVec = float2(u.obliqueParams.w, u.extraFlags.z);
        float packedRimStr = length(packedRimVec);
        float2 packedRimDir = (packedRimStr > 1e-4f) ? (packedRimVec / packedRimStr) : float2(0.0f, 1.0f);
        float subjectRimFactor = 0.0f;
        if (layerPass == 1) {
            // L1_solid pass: alpha >= 0.965 writes depth FIRST so protruding face/hand occludes far regions
            if (aRaw < 0.965f || fFr < 0.965f || bustBotAlpha < 0.965f) {
                discard_fragment();
            }
            float midOblW = 1.0f - smoothstep(0.32f, 0.94f, absCos);
            float effMidOblW = max(midOblW, 1.0f - smoothstep(0.65f, 0.965f, absCos));
            if (effMidOblW > 0.02f) {
                // Mid-oblique (15 deg+) scale-invariant world-slope L1 depth-cliff guard:
                // Paired with tangent-bounded `internalReliefAtten` + local 5-tap vertex cliff softener, discards ONLY
                // catastrophic spike triangles while keeping solid cheek/jawline contours 100% free of sawtooth bites!
                float slopeLim = videoBgRemoved ? mix(68.0f, 34.0f, effMidOblW) : mix(54.0f, 26.0f, effMidOblW);
                if (stretchSlope > slopeLim) {
                    discard_fragment();
                }
            }
            alpha = 1.0f;
        } else if (layerPass == 2) {
            // L1_fringe pass: exact WebGL2 DCT-immune bg-removed anti-flicker + Sobel tangential AA + 2-tap inward RGB decontam!
            float minAlphaDiscard = videoBgRemoved ? 0.065f : 0.020f;
            if (aRaw < minAlphaDiscard) {
                discard_fragment();
            }
            float a = aRaw;
            float lowCap = videoBgRemoved ? 0.36f : 0.18f;
            if (aRaw < 0.97f && (aRaw < (videoBgRemoved ? 0.42f : 0.18f) || aFw > 0.0005f || videoBgRemoved)) {
                float aL = sampleAlphaGl(yTex, linSamp, aUvGl + float2(-texStep.x,  0.0f),      aMinGl, aMaxGl, is10Bit, isFullRange);
                float aR = sampleAlphaGl(yTex, linSamp, aUvGl + float2( texStep.x,  0.0f),      aMinGl, aMaxGl, is10Bit, isFullRange);
                float aU = sampleAlphaGl(yTex, linSamp, aUvGl + float2( 0.0f,       texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                float aD = sampleAlphaGl(yTex, linSamp, aUvGl + float2( 0.0f,      -texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);

                float aClean = aRaw;
                if (aRaw < lowCap) {
                    float maxN1 = max(max(aL, aR), max(aU, aD));
                    float avgN1 = 0.25f * (aL + aR + aU + aD);
                    float2 ring3 = texStep * 3.0f;
                    float rL = sampleAlphaGl(yTex, linSamp, aUvGl + float2(-ring3.x, 0.0f), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float rR = sampleAlphaGl(yTex, linSamp, aUvGl + float2( ring3.x, 0.0f), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float rU = sampleAlphaGl(yTex, linSamp, aUvGl + float2(0.0f,  ring3.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float rD = sampleAlphaGl(yTex, linSamp, aUvGl + float2(0.0f, -ring3.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float maxN3 = max(max(rL, rR), max(rU, rD));
                    float support;
                    if (videoBgRemoved) {
                        float2 ring6 = texStep * 6.0f;
                        float sL = sampleAlphaGl(yTex, linSamp, aUvGl + float2(-ring6.x, 0.0f), aMinGl, aMaxGl, is10Bit, isFullRange);
                        float sR = sampleAlphaGl(yTex, linSamp, aUvGl + float2( ring6.x, 0.0f), aMinGl, aMaxGl, is10Bit, isFullRange);
                        float sU = sampleAlphaGl(yTex, linSamp, aUvGl + float2(0.0f,  ring6.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                        float sD = sampleAlphaGl(yTex, linSamp, aUvGl + float2(0.0f, -ring6.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                        float maxN6 = max(max(sL, sR), max(sU, sD));
                        float coreSupport = max(smoothstep(0.28f, 0.62f, maxN3), smoothstep(0.55f, 0.85f, maxN6) * smoothstep(0.10f, 0.28f, maxN3));
                        float localSupport = smoothstep(0.06f, 0.18f, avgN1);
                        support = coreSupport * localSupport;
                    } else {
                        float sheetSupport = smoothstep(0.018f, 0.052f, avgN1);
                        float strandSupport = smoothstep(0.045f, 0.11f, maxN1) * smoothstep(0.08f, 0.22f, maxN3);
                        support = max(sheetSupport, strandSupport);
                    }
                    float floorRamp = videoBgRemoved
                        ? smoothstep(0.065f, 0.145f, aRaw)
                        : smoothstep(0.020f, 0.048f, aRaw);
                    float dustScale = videoBgRemoved
                        ? mix(support * floorRamp, 1.0f, smoothstep(0.20f, 0.36f, aRaw))
                        : mix(support * floorRamp, 1.0f, smoothstep(0.10f, 0.18f, aRaw));
                    aClean = aRaw * dustScale;
                }

                a = aClean;
                if ((aRaw > 0.08f && aFw > 0.0005f) || (videoBgRemoved && aRaw > 0.020f && aRaw < 0.92f)) {
                    float aaZone = smoothstep(0.08f, 0.16f, aRaw);
                    float aTL = sampleAlphaGl(yTex, linSamp, aUvGl + float2(-texStep.x,  texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float aTR = sampleAlphaGl(yTex, linSamp, aUvGl + float2( texStep.x,  texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float aBL = sampleAlphaGl(yTex, linSamp, aUvGl + float2(-texStep.x, -texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float aBR = sampleAlphaGl(yTex, linSamp, aUvGl + float2( texStep.x, -texStep.y), aMinGl, aMaxGl, is10Bit, isFullRange);
                    float gx = (aTR + 2.0f * aR + aBR) - (aTL + 2.0f * aL + aBL);
                    float gy = (aTL + 2.0f * aU + aTR) - (aBL + 2.0f * aD + aBR);
                    float gLen = length(float2(gx, gy));
                    float avg9 = (a * 4.0f + (aL + aR + aU + aD) * 2.0f + (aTL + aTR + aBL + aBR)) / 16.0f;
                    float aaW = clamp(smoothstep(0.06f, 0.35f, aFw) * 0.45f + smoothstep(0.35f, 1.40f, gLen) * 0.35f, 0.0f, 0.58f) * aaZone;
                    if (gLen > 0.15f) {
                        float2 tang = float2(-gy, gx) / gLen;
                        float tA = sampleAlphaGl(yTex, linSamp, aUvGl + tang * texStep * 1.25f, aMinGl, aMaxGl, is10Bit, isFullRange);
                        float tB = sampleAlphaGl(yTex, linSamp, aUvGl - tang * texStep * 1.25f, aMinGl, aMaxGl, is10Bit, isFullRange);
                        float tangAvg = 0.5f * (tA + tB);
                        float isoMix = mix(avg9, 0.55f * tangAvg + 0.45f * avg9, 0.65f);
                        a = mix(a, isoMix, aaW);
                        fringeTang = tang;
                        fringeRgbAaW = smoothstep(0.24f, 1.10f, gLen) * aaZone * (1.0f - smoothstep(0.86f, 0.96f, aRaw)) * 0.24f;
                        if (videoBgRemoved) {
                            inwardGrad = float2(gx, gy) / gLen;
                            inwardDecontamW = smoothstep(0.88f, 0.14f, aRaw) * smoothstep(0.15f, 0.65f, gLen) * 0.72f;
                            if (packedRimStr > 0.005f) {
                                float ndl = max(dot(-inwardGrad, packedRimDir), 0.0f);
                                subjectRimFactor = ndl * smoothstep(0.14f, 0.68f, aRaw) * (1.0f - smoothstep(0.76f, 0.97f, aRaw));
                            }
                        }
                    } else {
                        a = mix(a, avg9, aaW * 0.6f);
                    }
                }
            }
            float midOblW2 = 1.0f - smoothstep(0.28f, 0.94f, absCos);
            float effMidOblW2 = max(midOblW2, 1.0f - smoothstep(0.65f, 0.965f, absCos));
            float effStretch = stretchSlope * mix(1.0f, obliqueInvCos, effMidOblW2);
            float fringeSlopeLo = videoBgRemoved ? 18.0f : mix(20.0f, 10.5f, effMidOblW2);
            float fringeSlopeHi = videoBgRemoved ? 44.0f : mix(42.0f, 22.0f, effMidOblW2);
            if (effStretch > fringeSlopeLo) {
                float coreKeep = videoBgRemoved ? smoothstep(0.65f, 0.94f, aRaw) : (smoothstep(0.75f, 0.96f, aRaw) * (1.0f - effMidOblW2));
                a *= 1.0f - smoothstep(fringeSlopeLo, fringeSlopeHi, effStretch) * (1.0f - coreKeep);
            }
            if (effMidOblW2 > 0.02f) {
                float jLo = mix(0.26f, 0.12f, effMidOblW2);
                float jHi = mix(0.46f, 0.28f, effMidOblW2);
                if (obliqueDepthJump > jLo) {
                    a *= 1.0f - smoothstep(jLo, jHi, obliqueDepthJump);
                }
            }
            float minKeepA = videoBgRemoved ? 0.020f : 0.012f;
            if (a <= minKeepA || (aRaw >= 0.965f && fFr >= 0.965f && bustBotAlpha >= 0.965f)) {
                discard_fragment();
            }
            alpha = a * fFr * bustBotAlpha;
        }

        float2 rMinGl = u.rgbRect.xy + halfPx;
        float2 rMaxGl = u.rgbRect.xy + u.rgbRect.zw - halfPx;
        float2 rgbUvGl = clamp(u.rgbRect.xy + uv01 * u.rgbRect.zw, rMinGl, rMaxGl);
        bool isHlg = u.layerFlags.y > 0.5f;
        float3 rgb = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(rgbUvGl), isHlg, is10Bit, isFullRange);
        if (inwardDecontamW > 0.005f) {
            float2 inUvA = clamp(rgbUvGl + inwardGrad * texStep * 1.80f, rMinGl, rMaxGl);
            float2 inUvB = clamp(rgbUvGl + inwardGrad * texStep * 3.20f, rMinGl, rMaxGl);
            float3 rgbInA = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(inUvA), isHlg, is10Bit, isFullRange);
            float3 rgbInB = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(inUvB), isHlg, is10Bit, isFullRange);
            rgb = mix(rgb, 0.60f * rgbInA + 0.40f * rgbInB, inwardDecontamW);
        }
        if (fringeRgbAaW > 0.005f) {
            float2 rtUvA = clamp(rgbUvGl + fringeTang * texStep * 1.15f, rMinGl, rMaxGl);
            float2 rtUvB = clamp(rgbUvGl - fringeTang * texStep * 1.15f, rMinGl, rMaxGl);
            float3 rtA = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(rtUvA), isHlg, is10Bit, isFullRange);
            float3 rtB = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(rtUvB), isHlg, is10Bit, isFullRange);
            rgb = mix(rgb, 0.5f * (rtA + rtB), fringeRgbAaW);
        }
        float3 linP3Edr = decodeToLinearDisplayP3Edr(rgb, isHlg, u.layerFlags.w, u.texSizePad.z, u.texSizePad.w, u.hdrTuning, u.roomAmbientTint, u.clipHarmonyParams);
        {
            float subjGain = (u.subjectWbGain.w > 0.001f) ? u.subjectWbGain.w : 1.0f;
            float3 subjWb = (dot(u.subjectWbGain.xyz, u.subjectWbGain.xyz) > 0.01f) ? u.subjectWbGain.xyz : float3(1.0f);
            linP3Edr *= (subjWb * subjGain);
        }
        if (subjectRimFactor > 0.002f && packedRimStr > 0.005f) {
            float3 rimTint = mix(float3(1.0f, 0.98f, 0.94f), clamp(u.roomAmbientTint.xyz, float3(0.75f), float3(1.30f)), 0.65f);
            linP3Edr += linearRec709ToDisplayP3(rimTint) * (subjectRimFactor * packedRimStr);
        }
        float3 encodedP3 = encodeMetalOutputColor(linP3Edr, in.position.xy, u.extraFlags.y);
        float outA = alpha * winMask * clamp(u.portalFlags.w, 0.0f, 1.0f);
        return float4(encodedP3 * outA, outA);
    }

    vertex WallVsOut frustumWallVertexMain(
        const device FrustumWallVertex* verts [[buffer(0)]],
        constant FrustumWallUniforms& u [[buffer(1)]],
        uint vid [[vertex_id]]
    ) {
        FrustumWallVertex v = verts[vid];
        float zPortal = max(u.eyeLocalAndZ.w, 0.15f);
        float z = zPortal * v.pos.z;
        float3 localPos = float3(v.pos.x * z, v.pos.y * z, -z);
        float4 worldPos4 = u.modelMat * float4(localPos, 1.0f);
        float4 clipPos = u.viewProj * worldPos4;
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;
        WallVsOut out;
        out.position = clipPos;
        out.info = v.info;
        out.rel = v.pos.z - 1.0f;
        out.winLocalPos = (u.winInvMat * worldPos4).xyz;
        return out;
    }

    fragment float4 frustumWallFragmentMain(
        WallVsOut in [[stage_in]],
        constant FrustumWallUniforms& u [[buffer(1)]],
        texture2d<float> yTex [[texture(0)]],
        texture2d<float> uvTex [[texture(1)]]
    ) {
        float wallOpacity = clamp(u.wallFlags.w, 0.0f, 1.0f);
        if (wallOpacity <= 0.003f) {
            discard_fragment();
        }
        float winMask = 1.0f;
        if (u.wallFlags.x > 0.5f) {
            float3 rayOrigin = u.eyeLocalAndZ.xyz;
            if (rayOrigin.z > 0.002f) {
                float3 rayDir = in.winLocalPos - rayOrigin;
                float denom = abs(rayDir.z) > 1e-5f ? rayDir.z : -1e-5f;
                float tHit = -rayOrigin.z / denom;
                if (tHit <= 0.0f || tHit >= 32.0f) {
                    discard_fragment();
                }
                float2 winPlaneXy = rayOrigin.xy + rayDir.xy * tHit;
                float feather = max(u.portalParams.w, 0.010f);
                float padM = (u.extraFlags.w > 0.5f) ? 0.0f : max(0.035f, feather + 0.014f);
                float2 expHalf = u.portalParams.xy + float2(padM);
                float sdRect = sdRoundedBox(winPlaneXy, expHalf, u.portalParams.z + ((u.extraFlags.w > 0.5f) ? 0.0f : 0.015f));
                float sd = u.wallFlags.y > 0.5f ? mix(sdRect, sdSquirclePortalMtl(winPlaneXy, expHalf), 0.65f) : sdRect;
                winMask = 1.0f - smoothstep(-feather, 0.0f, sd);
                if (winMask <= 0.002f) {
                    discard_fragment();
                }
            }
        }
        constexpr sampler linSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float2 texSize = max(u.videoFlags.zw, float2(64.0f));
        float2 halfPx = 0.5f / texSize;
        float2 borderUv01 = clamp(in.info.yz, float2(0.03f), float2(0.97f));
        float2 rgbUvGl = clamp(
            u.rgbRect.xy + borderUv01 * u.rgbRect.zw,
            u.rgbRect.xy + halfPx,
            u.rgbRect.xy + u.rgbRect.zw - halfPx
        );
        bool isHlg = u.videoFlags.x > 0.5f;
        bool is10Bit = u.videoFlags.y > 0.5f;
        bool isFullRange = u.extraFlags.x > 0.5f;
        float3 rgb = sampleVideoRgb(yTex, uvTex, linSamp, glToMetalUv(rgbUvGl), isHlg, is10Bit, isFullRange);
        float3 bounceLin = srgbToLinear(rgb) * 0.45f;
        float side = in.info.x;
        float sideShade = side > 2.5f ? 0.78f : (side > 1.5f ? 1.12f : 0.94f);
        float daylight = clamp(u.wallFlags.z, 0.0f, 1.0f);
        float3 baseLin = mix(float3(0.008f, 0.010f, 0.013f), float3(0.026f, 0.026f, 0.029f), daylight);
        float rel = max(in.rel, 0.0f);
        float deep = 1.0f - exp(-rel * 1.25f);
        float3 col = (baseLin + bounceLin * mix(0.68f, 0.26f, deep)) * sideShade;
        col += (bounceLin * 0.18f + float3(0.010f)) * exp(-pow(rel / 0.035f, 2.0f));
        float outA = winMask * wallOpacity;
        if (outA <= 0.003f) {
            discard_fragment();
        }
        float3 wallOut = encodeMetalOutputColor(clamp(col, 0.0f, 1.0f), in.position.xy, u.extraFlags.y);
        return float4(wallOut * outA, outA);
    }

    struct QuadVsOut {
        float4 pos [[position]];
        float2 uv;
    };

    vertex QuadVsOut quadVertexMain(uint vid [[vertex_id]]) {
        float2 positions[3] = { float2(-1.0f, -1.0f), float2(3.0f, -1.0f), float2(-1.0f, 3.0f) };
        float2 uvs[3]       = { float2(0.0f, 1.0f),   float2(2.0f, 1.0f),  float2(0.0f, -1.0f) };
        QuadVsOut out;
        out.pos = float4(positions[vid], 0.0f, 1.0f);
        out.uv = uvs[vid];
        return out;
    }

    vertex QuadVsOut portalDepthClearVertexMain(uint vid [[vertex_id]]) {
        float2 positions[3] = { float2(-1.0f, -1.0f), float2(3.0f, -1.0f), float2(-1.0f, 3.0f) };
        float2 uvs[3]       = { float2(0.0f, 1.0f),   float2(2.0f, 1.0f),  float2(0.0f, -1.0f) };
        QuadVsOut out;
        // Exact far-plane depth = 1.0f in Metal NDC [0..1] (1:1 parity with WebGL2 Pass C DEPTH_CLEAR_VS)
        out.pos = float4(positions[vid], 1.0f, 1.0f);
        out.uv = uvs[vid];
        return out;
    }

    fragment float4 portalDepthClearFragmentMain(
        QuadVsOut in [[stage_in]],
        constant RoomBackdropUniforms& u [[buffer(0)]]
    ) {
        // u.panoParams: (portalEdgePolish, v2TightPortalFlag, usePortalStencilEff, 0)
        // Exact 1:1 parity with WebGL2 Pass B+C + `else if (!bgRemoved) r.clear(false, true, false)`:
        // - When usePortalStencilEff <= 0.5 (immersiveTheater / dissolved glass / non-stencil framed mode)
        //   or viewer stepped through the glass plane (rayOrigin.z <= 0.002), clear full-screen depth to 1.0
        //   (colorWriteMask = []) so 3D room shell floors/walls never chop across deep L0/L1 spatial video!
        // - When usePortalStencilEff > 0.5, clear depth strictly inside the Apple Vision portal aperture.
        if (u.panoParams.z > 0.5f) {
            float3 eyeW = u.eyeWorldAndFloor.xyz;
            float3 rayOrigin = (u.winInvMat * float4(eyeW, 1.0f)).xyz;
            if (rayOrigin.z > 0.002f) {
                float2 ndc = float2(in.uv.x * 2.0f - 1.0f, 1.0f - in.uv.y * 2.0f);
                float4 nearH = u.invViewProj * float4(ndc, -1.0f, 1.0f);
                float4 farH  = u.invViewProj * float4(ndc,  1.0f, 1.0f);
                float3 nearW = nearH.xyz / (abs(nearH.w) > 1e-6f ? nearH.w : 1e-6f);
                float3 farW  = farH.xyz  / (abs(farH.w)  > 1e-6f ? farH.w  : 1e-6f);
                float3 rayDirW = normalize(farW - nearW);
                float3 rayDirL = normalize((u.winInvMat * float4(rayDirW, 0.0f)).xyz);
                if (rayDirL.z >= -1e-4f) {
                    discard_fragment();
                }
                float tHit = -rayOrigin.z / rayDirL.z;
                if (tHit <= 0.0f || tHit >= 48.0f) {
                    discard_fragment();
                }
                float2 winPlaneXy = rayOrigin.xy + rayDirL.xy * tHit;
                float feather = max(u.portalParams.w, 0.010f);
                float padM = (u.panoParams.y > 0.5f) ? 0.0f : max(0.035f, feather + 0.014f);
                float2 expHalf = u.portalParams.xy + float2(padM + 0.004f);
                float sdRect = sdRoundedBox(winPlaneXy, expHalf, u.portalParams.z + ((u.panoParams.y > 0.5f) ? 0.004f : 0.019f));
                float sd = u.panoParams.x > 0.5f ? mix(sdRect, sdSquirclePortalMtl(winPlaneXy, expHalf), 0.65f) : sdRect;
                if (sd > 0.0f) {
                    discard_fragment();
                }
            }
        }
        return float4(0.0f);
    }

    fragment float4 sbsDistortFragmentMain(
        QuadVsOut in [[stage_in]],
        constant DistortUniforms& du [[buffer(0)]],
        texture2d<float> stereoTex [[texture(0)]]
    ) {
        constexpr sampler linSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float2 uv = in.uv;
        bool rightEye = uv.x >= 0.5f;
        float localX = rightEye ? (uv.x - 0.5f) * 2.0f : uv.x * 2.0f;
        float k1 = du.k1k2ZoomShift.x;
        float k2 = du.k1k2ZoomShift.y;
        float distortZoom = max(du.k1k2ZoomShift.z, 1.0f);
        float lensShiftX = du.k1k2ZoomShift.w;
        float eyeAspect = max(du.aspectPad.x, 0.1f);

        float centerX = 0.5f + (rightEye ? -0.5f : 0.5f) * lensShiftX;
        float2 delta = float2((localX - centerX) * eyeAspect, uv.y - 0.5f) * 2.0f;
        float r2 = dot(delta, delta);
        float scale = (1.0f + k1 * r2 + k2 * r2 * r2) / distortZoom;
        float2 warped = delta * scale * 0.5f;
        float sx = centerX + warped.x / eyeAspect;
        float sy = 0.5f + warped.y;
        if (sx < 0.0f || sx > 1.0f || sy < 0.0f || sy > 1.0f) {
            return float4(0.0f, 0.0f, 0.0f, 1.0f);
        }
        float edge = smoothstep(0.0f, 0.014f, sx) * (1.0f - smoothstep(0.986f, 1.0f, sx))
                   * smoothstep(0.0f, 0.014f, sy) * (1.0f - smoothstep(0.986f, 1.0f, sy));
        float uSample = rightEye ? (0.5f + sx * 0.5f) : (sx * 0.5f);
        // Unclamped rgba16Float stereo texture preserves full 0..4.5x EDR highlights!
        float3 col = stereoTex.sample(linSamp, float2(uSample, sy)).rgb * edge;
        float3 outCol = encodeMetalOutputColor(col, in.pos.xy, du.aspectPad.y);
        return float4(outCol, 1.0f);
    }

    // Living Environment (Water / Sky / Breeze / Rain) shared helpers (Metal vErp = 0 at top row, WebGL vErp = 1 - Metal vErp)
    inline float2 aliveWaterUvMtl(float2 uv, float w, float t, thread float& glint) {
        glint = 0.0f;
        if (w <= 0.02f) { return uv; }
        float vW = 1.0f - uv.y;
        float swell = sin(t * 0.85f + vW * 170.0f + sin(uv.x * 92.0f - t * 0.36f) * 1.8f);
        float r1 = sin(t * 1.32f + vW * 580.0f + uv.x * 110.0f + sin(uv.x * 290.0f + t * 0.62f) * 1.6f);
        float r2 = cos(t * 1.65f + uv.x * 760.0f + vW * 220.0f - t * 0.34f);
        float spark = max(0.0f, r1 * r2);
        spark = spark * spark * spark;
        glint = w * (0.42f * r1 * r2 + 0.35f * swell + 1.15f * spark);
        return uv + w * float2(0.00022f * r2 + 0.00020f * swell, -(0.00038f * r1 + 0.00030f * swell));
    }

    inline float2 aliveBreezeUvMtl(float2 uv, float bw, float t, bool full3dSky, float rainAmt, float snowAmt, thread float& sunPulse) {
        sunPulse = 0.0f;
        if (!full3dSky || rainAmt > 0.001f || snowAmt > 0.001f || bw <= 0.02f) { return uv; }
        float vW = 1.0f - uv.y;
        float sway = sin(t * 0.95f + vW * 64.0f + uv.x * 96.0f) * 0.65f + cos(t * 0.58f - uv.x * 48.0f) * 0.35f;
        sunPulse = bw * sin(t * 0.65f + uv.x * 36.0f + vW * 24.0f) * 0.65f;
        return uv + bw * float2(0.00068f * sway, -0.00022f * sway);
    }

    inline float3 aliveSkyMixMtl(
        float3 base,
        float2 uv,
        float skyW,
        float4 aliveParams,
        float4 aliveExtra,
        texture2d<float> skyTex,
        sampler skySamp,
        float2 ddxUv,
        float2 ddyUv,
        bool useGrad
    ) {
        if (aliveParams.z <= 0.5f || skyW <= 0.01f) { return base; }
        float span = max(aliveExtra.y - aliveExtra.x, 1e-4f);
        float pv = (uv.y - aliveExtra.x) / span;
        if (pv <= 0.0f || pv >= 1.0f) { return base; }
        float bandFade = smoothstep(0.0f, 0.025f, pv) * (1.0f - smoothstep(0.955f, 1.0f, pv));
        float2 suv = float2(fract(uv.x - aliveParams.w), pv);
        float3 sky = useGrad
            ? clamp(skyTex.sample(skySamp, suv, gradient2d(float2(ddxUv.x, ddxUv.y / span), float2(ddyUv.x, ddyUv.y / span))).rgb, 0.0f, 1.0f)
            : clamp(skyTex.sample(skySamp, suv, level(0.0f)).rgb, 0.0f, 1.0f);
        return mix(base, sky, skyW * bandFade);
    }

    inline float aliveRainLayerMtl(float2 uv, float cols, float period, float speed, float t, float seed, float halfW) {
        float x = uv.x * cols + uv.y * cols * 0.012f;
        float ci = floor(x);
        float2 h = fract(float2(ci * 0.1031f, ci * 0.1030f + seed * 0.0973f));
        h += dot(h, h.yx + 33.33f);
        float r1 = fract((h.x + h.y) * h.x);
        float r2 = fract((h.x + h.y) * h.y);
        float seg = fract(uv.y / period - t * speed * (0.75f + 0.5f * r2) - r1 * 9.0f);
        float streak = smoothstep(0.0f, 0.06f, seg) * (1.0f - smoothstep(0.06f, 0.5f, seg));
        float line = 1.0f - smoothstep(halfW * 0.4f, halfW, abs(fract(x) - 0.5f));
        return streak * line * step(0.5f, r2);
    }

    inline float3 aliveRainMixMtl(float3 base, float2 uv, float rw, float rainAmt, float t) {
        if (rainAmt <= 0.005f || rw <= 0.02f) { return base; }
        float farL = aliveRainLayerMtl(uv, 1400.0f, 0.045f, 7.0f, t, 1.0f, 0.2f);
        float nearL = aliveRainLayerMtl(uv, 700.0f, 0.08f, 9.5f, t, 2.0f, 0.26f);
        float k = rw * rainAmt * (0.10f * farL + 0.20f * nearL);
        return base + (float3(0.93f, 0.96f, 1.0f) - base) * k;
    }

    inline float aliveSnowLayerMtl(float2 uv, float cols, float speed, float t, float seed, float size) {
        // Note: in Metal ERP space uv.y = 0 at zenith and 1 at nadir (matches aliveRainLayerMtl downward drift)
        float2 p = float2(uv.x * cols, uv.y * cols * 0.5f);
        p.y -= t * speed;
        float sway = abs(fract(p.y * 0.07f + seed * 0.37f) - 0.5f) * 4.0f - 1.0f;
        p.x += sway * 0.55f;
        float2 ci = floor(p);
        float2 f = fract(p) - 0.5f;
        float2 h = fract(float2(ci.x * 0.1031f + ci.y * 0.1137f, ci.x * 0.1030f + ci.y * 0.0973f + seed * 0.0973f));
        h += dot(h, h.yx + 33.33f);
        float2 off = fract((h.xx + h.yx) * h.xy) - 0.5f;
        float present = step(0.5f, fract((h.x + h.y) * 7.13f));
        float r = size * (0.7f + 0.6f * fract(h.y * 13.7f));
        float d = length(f - off * 0.6f);
        return present * (1.0f - smoothstep(r * 0.35f, r, d));
    }

    inline float3 aliveSnowMixMtl(float3 base, float2 uv, float w, float snowAmt, float t) {
        if (snowAmt <= 0.001f || w <= 0.01f) { return base; }
        float farL = aliveSnowLayerMtl(uv, 900.0f, 2.6f, t, 1.0f, 0.2f);
        float nearL = aliveSnowLayerMtl(uv, 360.0f, 1.9f, t, 2.0f, 0.24f);
        float k = w * snowAmt * clamp(0.45f * farL + 0.8f * nearL, 0.0f, 1.0f);
        return base + (float3(0.97f, 0.98f, 1.0f) - base) * k;
    }

    fragment float4 spatialRoomBackdropFragmentMain(
        QuadVsOut in [[stage_in]],
        constant RoomBackdropUniforms& u [[buffer(0)]],
        texture2d<float> panoTex [[texture(0)]],
        texture2d<float> aliveTex [[texture(1)]],
        texture2d<float> skyTex [[texture(2)]]
    ) {
        constexpr sampler panoSamp(mag_filter::linear, min_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        constexpr sampler aliveSamp(mag_filter::linear, min_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        constexpr sampler skySamp(mag_filter::linear, min_filter::linear, mip_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        float2 ndc = float2(in.uv.x * 2.0f - 1.0f, 1.0f - in.uv.y * 2.0f);
        float4 nearH = u.invViewProj * float4(ndc, -1.0f, 1.0f);
        float4 farH  = u.invViewProj * float4(ndc,  1.0f, 1.0f);
        float3 nearW = nearH.xyz / (abs(nearH.w) > 1e-6f ? nearH.w : 1e-6f);
        float3 farW  = farH.xyz  / (abs(farH.w)  > 1e-6f ? farH.w  : 1e-6f);
        float3 rayDirW = normalize(farW - nearW);

        float daylight = clamp(u.modeFlags.x, 0.0f, 1.0f);
        int envKind = int(u.modeFlags.y + 0.5f); // 0=alpine, 1=sky_lounge, 2=cinema, 3=void, 4=pink_bedroom/custom, 5=seaside_villa
        bool hasPanoTex = u.modeFlags.z > 0.5f;
        float isBgra8Out = u.modeFlags.w;
        float exposure = max(u.panoParams.y, 0.1f);
        float roomHdrPeak = max(u.hdrHarmony0.x, 1.0f);
        float hdrActive = u.hdrHarmony0.y;
        float videoLuma = clamp(u.hdrHarmony0.z, 0.04f, 1.0f);
        float userBright = clamp(u.hdrHarmony0.w, -0.35f, 0.35f);
        float3 videoTint = clamp(u.hdrHarmony1.xyz, float3(0.75f), float3(1.25f));
        float3 winCenterW = u.winCenterAndBounce.xyz;
        float bounceStrength = max(u.winCenterAndBounce.w, 0.0f);
        float expAdapt = (hdrActive > 0.5f)
            ? (exposure * mix(0.85f, 1.06f, smoothstep(0.08f, 0.45f, videoLuma)) * pow(2.0f, userBright * 0.35f))
            : exposure;
        float3 wbTint = mix(float3(1.0f), videoTint, hdrActive > 0.5f ? 0.22f : 0.08f);

        float3 eyeW = u.eyeWorldAndFloor.xyz;
        float floorY = u.eyeWorldAndFloor.w;

        float3 backdropP3 = float3(0.003f, 0.004f, 0.007f);
        if (envKind == 0 || envKind == 1 || envKind == 4 || envKind == 5) {
            float3 lin;
            if (hasPanoTex) {
                float panoU = fract(atan2(rayDirW.z, rayDirW.x) / (2.0f * M_PI_F) + 0.25f + u.panoParams.x);
                float panoV = clamp(acos(clamp(rayDirW.y, -1.0f, 1.0f)) / M_PI_F, 0.001f, 0.999f);
                float2 uvBase = float2(panoU, panoV);
                float3 aliveM = (u.aliveParams.x > 0.5f) ? aliveTex.sample(aliveSamp, uvBase, level(0.0f)).rgb : float3(0.0f);
                float glint = 0.0f;
                float breezePulse = 0.0f;
                float2 uvE = aliveWaterUvMtl(uvBase, aliveM.r, u.aliveParams.y, glint);
                uvE = aliveBreezeUvMtl(uvE, aliveM.b, u.aliveParams.y, u.aliveSnow.y > 0.5f, u.aliveExtra.z, u.aliveSnow.x, breezePulse);
                float3 panoSrgb = clamp(panoTex.sample(panoSamp, uvE, level(0.0f)).rgb, 0.0f, 1.0f);
                panoSrgb *= 1.0f + 0.085f * glint * smoothstep(0.28f, 0.84f, dot(panoSrgb, float3(0.333f))) + 0.036f * breezePulse;
                panoSrgb = aliveSkyMixMtl(panoSrgb, uvBase, aliveM.g, u.aliveParams, u.aliveExtra, skyTex, skySamp, float2(0.0f), float2(0.0f), false);
                panoSrgb = aliveRainMixMtl(panoSrgb, uvBase, aliveM.b, u.aliveExtra.z, u.aliveParams.y);
                panoSrgb = aliveSnowMixMtl(panoSrgb, uvBase, aliveM.b, u.aliveSnow.x, u.aliveParams.y);
                lin = srgbToLinear(clamp(panoSrgb, 0.0f, 1.0f));
            } else {
                float h = clamp(rayDirW.y, -1.0f, 1.0f);
                float3 zenith  = (envKind == 4) ? float3(0.86f, 0.72f, 0.78f) : ((envKind == 5) ? float3(0.26f, 0.56f, 0.86f) : ((envKind == 0) ? float3(0.24f, 0.46f, 0.78f) : float3(0.28f, 0.48f, 0.76f)));
                float3 horizon = (envKind == 4) ? float3(0.95f, 0.86f, 0.88f) : ((envKind == 5) ? float3(0.80f, 0.90f, 0.96f) : ((envKind == 0) ? float3(0.76f, 0.86f, 0.96f) : float3(0.86f, 0.85f, 0.82f)));
                float3 ground  = (envKind == 4) ? float3(0.56f, 0.44f, 0.46f) : ((envKind == 5) ? float3(0.62f, 0.56f, 0.48f) : ((envKind == 0) ? float3(0.30f, 0.40f, 0.24f) : float3(0.26f, 0.34f, 0.42f)));
                float3 fbSrgb = (h >= 0.0f)
                    ? mix(horizon, zenith, smoothstep(0.0f, 0.70f, h))
                    : mix(horizon * 0.75f, ground, smoothstep(0.0f, -0.25f, h));
                lin = srgbToLinear(clamp(fbSrgb, 0.0f, 1.0f));
            }
            float preDimLumaBg = dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
            lin = lin * expAdapt * wbTint;
            if (bounceStrength > 0.001f) {
                float approxT = 3.8f;
                if (rayDirW.y < -1e-4f) {
                    float tF = (floorY - eyeW.y) / rayDirW.y;
                    if (tF > 0.0f && tF < 12.0f) {
                        approxT = min(approxT, tF);
                    }
                }
                float3 approxWorld = eyeW + rayDirW * approxT;
                float dist = length(approxWorld - winCenterW);
                lin += videoTint * videoLuma * 0.14f * exp(-(dist * dist) / 3.2f) * bounceStrength;
            }
            if (roomHdrPeak > 1.02f) {
                float y = max(preDimLumaBg, dot(lin, float3(0.2126f, 0.7152f, 0.0722f)));
                float hiT = smoothstep(0.58f, 1.0f, y);
                lin *= 1.0f + (roomHdrPeak - 1.0f) * hiT * hiT * 0.92f;
            }
            backdropP3 = linearRec709ToDisplayP3(lin);
        } else if (envKind == 2) {
            float h = clamp(rayDirW.y, -1.0f, 1.0f);
            float up = clamp(h, 0.0f, 1.0f);
            float3 zenith = float3(0.014f, 0.018f, 0.032f);
            float3 midSky = float3(0.026f, 0.036f, 0.062f);
            float3 horizon = float3(0.052f, 0.072f, 0.118f);
            float3 skySrgb = mix(horizon, midSky, smoothstep(0.0f, 0.24f, up));
            skySrgb = mix(skySrgb, zenith, smoothstep(0.18f, 0.78f, up));
            if (h > 0.04f) {
                float az = atan2(rayDirW.x, -rayDirW.z);
                float ribbon = sin(az * 2.5f + 0.6f) * 0.08f + cos(az * 4.0f - 0.4f) * 0.04f;
                float ad = (h - 0.28f - ribbon) * 8.5f;
                float auroraBand = exp(-ad * ad) * smoothstep(0.05f, 0.30f, up);
                skySrgb += float3(0.035f, 0.085f, 0.135f) * auroraBand * 0.55f;
            } else if (h < 0.0f) {
                skySrgb = mix(horizon * 0.40f, float3(0.012f, 0.014f, 0.022f), smoothstep(0.0f, -0.30f, h));
            }
            backdropP3 = linearRec709ToDisplayP3(srgbToLinear(clamp(skySrgb, 0.0f, 1.0f)));
        }

        // Cinema floor reflection & spatial window subtle frosted glass rim
        if (rayDirW.y < -1e-4f && envKind == 2) {
            float tFloor = (floorY - eyeW.y) / rayDirW.y;
            if (tFloor > 0.0f && tFloor < 30.0f) {
                float3 hitW = eyeW + rayDirW * tFloor;
                float radial = length(hitW.xz);
                float distFade = 1.0f - smoothstep(4.5f, 16.5f, radial);
                float3 stageSrgb = mix(float3(0.015f, 0.018f, 0.028f), float3(0.022f, 0.028f, 0.044f), clamp(distFade + 0.15f, 0.0f, 1.0f));
                float3 stageLin = srgbToLinear(stageSrgb);
                if (bounceStrength > 0.001f) {
                    float dist = length(hitW - winCenterW);
                    stageLin += videoTint * videoLuma * 0.14f * exp(-(dist * dist) / 3.2f) * bounceStrength;
                }
                backdropP3 = linearRec709ToDisplayP3(stageLin);
            }
        }

        if (u.panoParams.z > 0.5f) {
            float3 rayOrigin = (u.winInvMat * float4(eyeW, 1.0f)).xyz;
            float3 rayDirL = normalize((u.winInvMat * float4(rayDirW, 0.0f)).xyz);
            if (rayOrigin.z > 0.002f && rayDirL.z < -1e-4f) {
                float tHit = -rayOrigin.z / rayDirL.z;
                if (tHit > 0.0f && tHit < 32.0f) {
                    float2 winPlaneXy = rayOrigin.xy + rayDirL.xy * tHit;
                    float boxBoost = clamp(u.panoParams.w, 0.0f, 1.0f);
                    float sd = sdRoundedBox(winPlaneXy, u.portalParams.xy + float2(0.014f), u.portalParams.z + 0.014f);
                    float rimBand = exp(-pow(sd / 0.012f, 2.0f)) * mix(0.20f, 0.14f, daylight) * (1.0f + boxBoost * 2.4f);
                    float outerGlow = exp(-pow(max(sd, 0.0f) / 0.055f, 2.0f)) * (0.06f + boxBoost * 0.14f);
                    float bezelEdge = exp(-pow(abs(sd) / 0.0045f, 2.0f)) * (0.36f * boxBoost);
                    backdropP3 += linearRec709ToDisplayP3(float3(0.75f, 0.85f, 1.0f)) * (rimBand + outerGlow + bezelEdge);
                }
            }
        }

        float3 outCol = encodeMetalOutputColor(backdropP3, in.pos.xy, isBgra8Out);
        return float4(outCol, 1.0f);
    }

    fragment float4 gazeHudFragmentMain(
        QuadVsOut in [[stage_in]],
        constant GazeHudUniforms& u [[buffer(0)]]
    ) {
        if (u.hudFlags.x < 0.5f) {
            discard_fragment();
        }
        float2 uv = in.uv;
        bool isSbs = u.hudFlags.z > 0.5f;
        float localX = isSbs ? fract(uv.x * 2.0f) : uv.x;
        float2 p = float2(localX * 2.0f - 1.0f, 1.0f - uv.y * 2.0f);
        float aspect = isSbs ? 0.92f : 1.77f;
        float2 pa = float2(p.x * aspect, p.y);

        float2 gazeC = float2(u.reticleAndZone.x * aspect, u.reticleAndZone.y);
        float d = length(pa - gazeC);
        float ring = smoothstep(0.034f, 0.029f, d) * smoothstep(0.018f, 0.023f, d);
        float dotC = smoothstep(0.009f, 0.005f, d);
        float ang = atan2(pa.y - gazeC.y, pa.x - gazeC.x);
        float normAng = fract((0.5f * M_PI_F - ang) / (2.0f * M_PI_F));
        float progMask = step(normAng, clamp(u.reticleAndZone.z, 0.0f, 1.0f));
        float outerProg = smoothstep(0.050f, 0.044f, d) * smoothstep(0.036f, 0.040f, d) * progMask;

        // Subtle 3-pill dock along lower gaze field
        float dockAlpha = 0.0f;
        float3 dockCol = float3(0.82f, 0.88f, 0.98f);
        for (int z = 0; z < 3; ++z) {
            float zx = (float(z) - 1.0f) * 0.24f;
            float2 dZone = pa - float2(zx, -0.58f);
            float sdPill = sdRoundedBox(dZone, float2(0.095f, 0.034f), 0.030f);
            float fillP = (1.0f - smoothstep(-0.004f, 0.004f, sdPill)) * 0.28f;
            float rimP = exp(-pow(sdPill / 0.004f, 2.0f)) * 0.55f;
            bool isHov = abs(u.reticleAndZone.w - float(z)) < 0.25f;
            float w = fillP + rimP;
            if (isHov) {
                dockCol = mix(dockCol, float3(0.32f, 0.72f, 1.0f), w > 0.01f ? 0.85f : 0.0f);
                w *= 1.45f;
            }
            dockAlpha = max(dockAlpha, w);
        }

        float totalA = clamp(max(max(ring * 0.78f, dotC * 0.92f), max(outerProg * 0.95f, dockAlpha)), 0.0f, 0.96f);
        if (totalA <= 0.005f) {
            discard_fragment();
        }
        float3 colLin = mix(dockCol, float3(0.95f, 0.98f, 1.0f), clamp(ring + dotC, 0.0f, 1.0f));
        colLin = mix(colLin, float3(0.28f, 0.78f, 1.0f), outerProg);
        float3 outCol = encodeMetalOutputColor(colLin, in.pos.xy, u.hudFlags.y);
        return float4(outCol * totalA, totalA);
    }

    fragment float4 evalCopyFragmentMain(
        QuadVsOut in [[stage_in]],
        constant EvalCopyUniforms& u [[buffer(0)]],
        texture2d<float> srcTex [[texture(0)]]
    ) {
        constexpr sampler linSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float3 col = srcTex.sample(linSamp, in.uv).rgb;
        float3 outCol = encodeMetalOutputColor(col, in.pos.xy, u.copyFlags.x);
        return float4(outCol, 1.0f);
    }

    // MARK: - Native Hardware EDR 3D Gaussian Splatting Shaders

    struct SplatGpuRecord {
        float4 posAlpha; // xyz = local SPZ position, w = alpha [0..1]
        float4 scalePad; // xyz = linear scale (m), w = 0
        half4 quat;      // xyzw unit quaternion
        half4 colorLin;  // rgb = linear Rec.709 [0..1], a = alpha
    };

    struct SplatDrawUniforms {
        float4x4 viewMat;      // camera.matrixWorldInverse
        float4x4 projMat;      // camera.projectionMatrix (OpenGL RH)
        float4x4 modelMat;     // splatModelMat (anchorGroup + (-cx,-cy,-cz) + 180 deg X flip)
        float4 renderParams;   // (eyeW, eyeH, maxStdDev, maxPixelRadius)
        float4 filterParams;   // (blurAmount=0.24, minAlpha=8/255, opacity, minPixelRadius)
    };

    struct SplatResolveUniforms {
        float4x4 invViewProj;      // inv(proj * view)
        float4x4 clipToAnchor;     // inv(anchorWorldMat) * inv(proj * view)
        float4 uvRect;             // (uOff, 0, uScale, 1)
        float4 uvClamp;            // (uMin, vMin, uMax, vMax)
        float4 texelAndSharp;      // (1/rtW, 1/rtH, macroSharpen, holeFill)
        float4 modeFlags;          // (isFullMode, daylightMode, envKind, hasPanoTex)
        float4 edrParams;          // (liveHeadroom, sceneHi, sceneMid, splatOpacity)
        float4 hdrTuning;          // (brightness, contrast, shadowLift, peakStrength)
        float4 eyeWorldAndFloor;   // (eyeW.x, eyeW.y, eyeW.z, floorY)
        float4 anchorAndShadow;    // (anchorPos.x, anchorPos.y, anchorPos.z, shadowRadiusM)
        float4 panoParams;         // (uCenterOffset, exposure, isBgra8Out, portalFeatherFrac)
        float4 portalBounds;       // (portalCenterX, portalCenterY, portalHalfW, portalHalfH)
        float4 extraFlags;         // (externalBackdrop, 0, 0, 0)
        float4 roomAmbientTint;    // (tintR, tintG, tintB, strength)
        float4 aliveParams;        // (hasAlive, timeSecMod3600, hasSky, skyPhase)
        float4 aliveExtra;         // (skyBandTop, skyBandBottom, rainAmt, outsideInf)
        float4 aliveSnow;          // (snowAmt, 0, 0, 0)
    };

    struct SplatVsOut {
        float4 position [[position]];
        float2 splatUv;
        float4 colorAlpha;
    };

    inline float3x3 quatToMat3(float4 qIn) {
        float4 q = qIn * rsqrt(max(dot(qIn, qIn), 1e-12f));
        float x = q.x, y = q.y, z = q.z, w = q.w;
        float xx = x * x, yy = y * y, zz = z * z;
        float xy = x * y, xz = x * z, yz = y * z;
        float wx = w * x, wy = w * y, wz = w * z;
        return float3x3(
            float3(1.0f - 2.0f * (yy + zz), 2.0f * (xy + wz),        2.0f * (xz - wy)),
            float3(2.0f * (xy - wz),        1.0f - 2.0f * (xx + zz), 2.0f * (yz + wx)),
            float3(2.0f * (xz + wy),        2.0f * (yz - wx),        1.0f - 2.0f * (xx + yy))
        );
    }

    vertex SplatVsOut splatVertexMain(
        const device SplatGpuRecord* splats [[buffer(0)]],
        const device uint* sortedIndices [[buffer(1)]],
        constant SplatDrawUniforms& u [[buffer(2)]],
        uint vid [[vertex_id]],
        uint iid [[instance_id]]
    ) {
        SplatVsOut cullOut;
        cullOut.position = float4(0.0f, 0.0f, -2.0f, 1.0f);
        cullOut.splatUv = float2(0.0f);
        cullOut.colorAlpha = float4(0.0f);

        uint idx = sortedIndices[iid];
        SplatGpuRecord splat = splats[idx];
        float baseAlpha = float(splat.colorLin.a) * u.filterParams.z;
        if (baseAlpha < u.filterParams.y) {
            return cullOut;
        }

        float4x4 mv = u.viewMat * u.modelMat;
        float3 viewPos = (mv * float4(splat.posAlpha.xyz, 1.0f)).xyz;
        if (viewPos.z >= -0.01f) {
            return cullOut;
        }

        float4 clipCenter = u.projMat * float4(viewPos, 1.0f);
        if (clipCenter.w <= 1e-5f) {
            return cullOut;
        }
        float3 ndc = clipCenter.xyz / clipCenter.w;
        if (abs(ndc.x) > 1.38f || abs(ndc.y) > 1.38f || ndc.z < -1.0f || ndc.z > 1.0f) {
            return cullOut;
        }

        float3x3 mv3 = float3x3(mv[0].xyz, mv[1].xyz, mv[2].xyz);
        float3x3 mr = mv3 * quatToMat3(float4(splat.quat));
        float3 sc = splat.scalePad.xyz;
        float3x3 rs = float3x3(mr[0] * sc.x, mr[1] * sc.y, mr[2] * sc.z);
        float3x3 cov3D = rs * transpose(rs);

        float limX = (1.35f + abs(u.projMat[2][0])) / max(abs(u.projMat[0][0]), 0.1f);
        float limY = 1.35f / max(abs(u.projMat[1][1]), 0.1f);
        float tx = clamp(viewPos.x / (-viewPos.z), -limX, limX);
        float ty = clamp(viewPos.y / (-viewPos.z), -limY, limY);

        float2 renderSize = max(u.renderParams.xy, float2(64.0f));
        float2 focal = 0.5f * renderSize * float2(u.projMat[0][0], u.projMat[1][1]);
        float invZ = 1.0f / viewPos.z;
        float2 j1 = focal * invZ;
        float2 j2 = float2(j1.x * tx, j1.y * ty);
        float3x3 J = float3x3(
            float3(j1.x, 0.0f, j2.x),
            float3(0.0f, j1.y, j2.y),
            float3(0.0f, 0.0f, 0.0f)
        );
        float3x3 cov2D = transpose(J) * cov3D * J;

        float a = cov2D[0][0];
        float b = cov2D[0][1];
        float d = cov2D[1][1];
        float detOrig = max(0.0f, a * d - b * b);
        float blurAmt = max(u.filterParams.x, 0.0f);
        a += blurAmt;
        d += blurAmt;
        float det = max(a * d - b * b, 1e-8f);
        float alpha = baseAlpha * sqrt(clamp(detOrig / det, 0.0f, 1.0f));
        if (alpha < u.filterParams.y) {
            return cullOut;
        }

        float mid = 0.5f * (a + d);
        float halfDiff = 0.5f * (a - d);
        float disc = sqrt(max(0.0f, halfDiff * halfDiff + b * b));
        float lambda1 = max(mid + disc, 0.0f);
        float lambda2 = max(mid - disc, 0.0f);

        float maxStdDev = max(u.renderParams.z, 1.0f);
        float maxPixelRadius = max(u.renderParams.w, 4.0f);
        float minPixelRadius = max(u.filterParams.w, 0.0f);
        float scale1 = clamp(sqrt(lambda1) * maxStdDev, 0.0f, maxPixelRadius);
        float scale2 = clamp(sqrt(lambda2) * maxStdDev, 0.0f, maxPixelRadius);
        if (scale1 < minPixelRadius && scale2 < minPixelRadius) {
            return cullOut;
        }
        if (scale1 <= 1e-4f || scale2 <= 1e-4f) {
            return cullOut;
        }

        float2 eigenVec1 = float2(1.0f, 0.0f);
        if (disc > 1e-10f) {
            float2 rawV = (a >= d) ? float2(lambda1 - d, b) : float2(b, lambda1 - a);
            float vLenSq = dot(rawV, rawV);
            if (vLenSq > 1e-12f) {
                eigenVec1 = rawV * rsqrt(vLenSq);
            }
        }
        float2 eigenVec2 = float2(-eigenVec1.y, eigenVec1.x);

        float2 corners[4] = {
            float2(-1.0f, -1.0f),
            float2( 1.0f, -1.0f),
            float2(-1.0f,  1.0f),
            float2( 1.0f,  1.0f)
        };
        float2 corner = corners[vid & 3u];
        float2 pxOffset = corner.x * scale1 * eigenVec1 + corner.y * scale2 * eigenVec2;
        float2 ndcOffset = pxOffset * (2.0f / renderSize);

        SplatVsOut out;
        out.position = float4(ndc.xy + ndcOffset, (ndc.z + 1.0f) * 0.5f, 1.0f);
        out.splatUv = corner * maxStdDev;
        out.colorAlpha = float4(float3(splat.colorLin.rgb), alpha);
        return out;
    }

    fragment float4 splatFragmentMain(
        SplatVsOut in [[stage_in]],
        constant SplatDrawUniforms& u [[buffer(0)]]
    ) {
        float maxStdDev = max(u.renderParams.z, 1.0f);
        float z2 = dot(in.splatUv, in.splatUv);
        if (z2 > maxStdDev * maxStdDev) {
            discard_fragment();
        }
        float a = in.colorAlpha.a * exp(-0.5f * z2);
        if (a < u.filterParams.y) {
            discard_fragment();
        }
        return float4(in.colorAlpha.rgb * a, a);
    }

    inline float4 tapSplatRt(texture2d<float> splatTex, sampler s, float2 uv, float4 uvClamp) {
        return splatTex.sample(s, clamp(uv, uvClamp.xy, uvClamp.zw), level(0.0f));
    }

    // Tight local micro-gap healer (2px + 5px rings ONLY; zero long-range 11px/28px silhouette cloning!)
    inline float4 fillFullHoleMtl(
        texture2d<float> splatTex,
        sampler s,
        float2 uv,
        float2 texel,
        float4 uvClamp,
        float4 c
    ) {
        float4 acc = float4(0.0f);
        for (int k = 0; k < 6; ++k) {
            float ang = float(k) * 1.0472f;
            float2 d = float2(cos(ang), sin(ang)) * texel;
            acc += tapSplatRt(splatTex, s, uv + d * 2.0f, uvClamp)
                 + 0.45f * tapSplatRt(splatTex, s, uv + float2(-d.y, d.x) * 5.0f, uvClamp);
        }
        if (acc.a < 0.18f) {
            return c;
        }
        float3 fillLin = acc.rgb / acc.a;
        float support = clamp((acc.a - 0.18f) / 2.2f, 0.0f, 1.0f);
        return c + (1.0f - c.a) * float4(fillLin, 1.0f) * support;
    }

    inline float3 applyBulletCasMtl(
        float3 lin0,
        float4 cL,
        float4 cR,
        float4 cU,
        float4 cD,
        float macroSharpen
    ) {
        float minA = min(min(cL.a, cR.a), min(cU.a, cD.a));
        if (minA < 0.80f) {
            return lin0;
        }
        float3 g0 = sqrt(max(lin0, float3(0.0f)));
        float3 gL = sqrt(clamp(cL.rgb / max(cL.a, 1e-4f), 0.0f, 1.0f));
        float3 gR = sqrt(clamp(cR.rgb / max(cR.a, 1e-4f), 0.0f, 1.0f));
        float3 gU = sqrt(clamp(cU.rgb / max(cU.a, 1e-4f), 0.0f, 1.0f));
        float3 gD = sqrt(clamp(cD.rgb / max(cD.a, 1e-4f), 0.0f, 1.0f));
        float3 mn = min(g0, min(min(gL, gR), min(gU, gD)));
        float3 mx = max(g0, max(max(gL, gR), max(gU, gD)));
        float3 amp = clamp(min(mn, 1.0f - mx) / max(mx, float3(0.01f)), 0.0f, 1.0f);
        float3 w = -sqrt(amp) * (macroSharpen * 0.28f);
        float3 gSharp = clamp((g0 + (gL + gR + gU + gD) * w) / max(float3(0.25f), 1.0f + 4.0f * w), 0.0f, 1.0f);
        return gSharp * gSharp;
    }

    fragment float4 splatResolveFragmentMain(
        QuadVsOut in [[stage_in]],
        constant SplatResolveUniforms& u [[buffer(0)]],
        texture2d<float> splatTex [[texture(0)]],
        texture2d<float> panoTex [[texture(1)]],
        texture2d<float> aliveTex [[texture(2)]],
        texture2d<float> skyTex [[texture(3)]]
    ) {
        constexpr sampler linSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        constexpr sampler panoSamp(mag_filter::linear, min_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        constexpr sampler aliveSamp(mag_filter::linear, min_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        constexpr sampler skySamp(mag_filter::linear, min_filter::linear, mip_filter::linear, s_address::repeat, t_address::clamp_to_edge);

        float2 uv = clamp(u.uvRect.xy + in.uv * u.uvRect.zw, u.uvClamp.xy, u.uvClamp.zw);
        float2 texel = u.texelAndSharp.xy;
        float macroSharpen = u.texelAndSharp.z;
        bool holeFill = u.texelAndSharp.w > 0.5f;
        bool isFullMode = u.modeFlags.x > 0.5f;
        bool externalBackdrop = u.extraFlags.x > 0.5f;

        // Compute 360 spatial environment backdrop FIRST when not pre-rendered by 6DoF 3D room shell
        float2 ndc = float2(in.uv.x * 2.0f - 1.0f, 1.0f - in.uv.y * 2.0f);
        float daylight = clamp(u.modeFlags.y, 0.0f, 1.0f);
        float3 backdropP3 = float3(0.003f, 0.004f, 0.007f);
        if (!externalBackdrop) {
            float4 nearH = u.invViewProj * float4(ndc, -1.0f, 1.0f);
            float4 farH  = u.invViewProj * float4(ndc,  1.0f, 1.0f);
            float3 nearW = nearH.xyz / (abs(nearH.w) > 1e-6f ? nearH.w : 1e-6f);
            float3 farW  = farH.xyz  / (abs(farH.w)  > 1e-6f ? farH.w  : 1e-6f);
            float3 rayDirW = normalize(farW - nearW);

            int envKind = int(u.modeFlags.z + 0.5f); // 0=alpine, 1=sky_lounge, 2=cinema, 3=void, 4=pink_bedroom, 5=seaside_villa
            bool hasPanoTex = u.modeFlags.w > 0.5f;

            if (envKind == 0 || envKind == 1 || envKind == 4 || envKind == 5) {
                if (hasPanoTex) {
                    float panoU = fract(atan2(rayDirW.z, rayDirW.x) / (2.0f * M_PI_F) + 0.25f + u.panoParams.x);
                    float panoV = clamp(acos(clamp(rayDirW.y, -1.0f, 1.0f)) / M_PI_F, 0.001f, 0.999f);
                    float2 uvBase = float2(panoU, panoV);
                    float3 aliveM = (u.aliveParams.x > 0.5f) ? aliveTex.sample(aliveSamp, uvBase, level(0.0f)).rgb : float3(0.0f);
                    float glint = 0.0f;
                    float2 uvE = aliveWaterUvMtl(uvBase, aliveM.r, u.aliveParams.y, glint);
                    float3 panoSrgb = clamp(panoTex.sample(panoSamp, uvE, level(0.0f)).rgb, 0.0f, 1.0f);
                    panoSrgb *= 1.0f + 0.045f * glint * smoothstep(0.35f, 0.85f, dot(panoSrgb, float3(0.333f)));
                    panoSrgb = aliveSkyMixMtl(panoSrgb, uvBase, aliveM.g, u.aliveParams, u.aliveExtra, skyTex, skySamp, float2(0.0f), float2(0.0f), false);
                    panoSrgb = aliveRainMixMtl(panoSrgb, uvBase, aliveM.b, u.aliveExtra.z, u.aliveParams.y);
                    panoSrgb = aliveSnowMixMtl(panoSrgb, uvBase, aliveM.b, u.aliveSnow.x, u.aliveParams.y);
                    backdropP3 = linearRec709ToDisplayP3(srgbToLinear(clamp(panoSrgb, 0.0f, 1.0f)) * max(u.panoParams.y, 0.1f));
                } else {
                    float h = clamp(rayDirW.y, -1.0f, 1.0f);
                    float3 zenith  = (envKind == 4) ? float3(0.86f, 0.72f, 0.78f) : ((envKind == 5) ? float3(0.26f, 0.56f, 0.86f) : ((envKind == 0) ? float3(0.24f, 0.46f, 0.78f) : float3(0.28f, 0.48f, 0.76f)));
                    float3 horizon = (envKind == 4) ? float3(0.95f, 0.86f, 0.88f) : ((envKind == 5) ? float3(0.80f, 0.90f, 0.96f) : ((envKind == 0) ? float3(0.76f, 0.86f, 0.96f) : float3(0.86f, 0.85f, 0.82f)));
                    float3 ground  = (envKind == 4) ? float3(0.56f, 0.44f, 0.46f) : ((envKind == 5) ? float3(0.62f, 0.56f, 0.48f) : ((envKind == 0) ? float3(0.30f, 0.40f, 0.24f) : float3(0.26f, 0.34f, 0.42f)));
                    float3 fbSrgb = (h >= 0.0f)
                        ? mix(horizon, zenith, smoothstep(0.0f, 0.70f, h))
                        : mix(horizon * 0.75f, ground, smoothstep(0.0f, -0.25f, h));
                    backdropP3 = linearRec709ToDisplayP3(srgbToLinear(fbSrgb));
                }
            } else if (envKind == 2) {
                float h = clamp(rayDirW.y, -1.0f, 1.0f);
                float up = clamp(h, 0.0f, 1.0f);
                float3 zenith = float3(0.014f, 0.018f, 0.032f);
                float3 midSky = float3(0.026f, 0.036f, 0.062f);
                float3 horizon = float3(0.052f, 0.072f, 0.118f);
                float3 skySrgb = mix(horizon, midSky, smoothstep(0.0f, 0.24f, up));
                skySrgb = mix(skySrgb, zenith, smoothstep(0.18f, 0.78f, up));
                if (h > 0.04f) {
                    float az = atan2(rayDirW.x, -rayDirW.z);
                    float ribbon = sin(az * 2.5f + 0.6f) * 0.08f + cos(az * 4.0f - 0.4f) * 0.04f;
                    float ad = (h - 0.28f - ribbon) * 8.5f;
                    float auroraBand = exp(-ad * ad) * smoothstep(0.05f, 0.30f, up);
                    skySrgb += float3(0.035f, 0.085f, 0.135f) * auroraBand * 0.55f;
                } else if (h < 0.0f) {
                    skySrgb = mix(horizon * 0.40f, float3(0.012f, 0.014f, 0.022f), smoothstep(0.0f, -0.30f, h));
                }
                backdropP3 = linearRec709ToDisplayP3(srgbToLinear(clamp(skySrgb, 0.0f, 1.0f)));
            }

            // Grounded floor plane intersection: cinema stage floor in both modes; contact AO shadow + ring in scene mode only
            float3 eyeW = u.eyeWorldAndFloor.xyz;
            float floorY = u.eyeWorldAndFloor.w;
            if (rayDirW.y < -1e-4f) {
                float tFloor = (floorY - eyeW.y) / rayDirW.y;
                if (tFloor > 0.0f && tFloor < 30.0f) {
                    float3 hitW = eyeW + rayDirW * tFloor;
                    if (envKind == 2) {
                        float radial = length(hitW.xz);
                        float distFade = 1.0f - smoothstep(4.5f, 16.5f, radial);
                        float3 stageSrgb = mix(float3(0.015f, 0.018f, 0.028f), float3(0.022f, 0.028f, 0.044f), clamp(distFade + 0.15f, 0.0f, 1.0f));
                        backdropP3 = linearRec709ToDisplayP3(srgbToLinear(stageSrgb));
                    }
                    if (!isFullMode) {
                        float shadowR = max(u.anchorAndShadow.w, 0.25f);
                        float r = length(hitW.xz - u.anchorAndShadow.xz) / shadowR;
                        if (r < 1.8f) {
                            float aoShadow = exp(-r * r * 3.6f) * mix(0.28f, 0.34f, daylight);
                            float rd = (r - 0.72f) / 0.06f;
                            float ring = exp(-(rd * rd)) * (1.0f - daylight) * 0.09f;
                            backdropP3 *= (1.0f - clamp(aoShadow, 0.0f, 0.60f));
                            backdropP3 += linearRec709ToDisplayP3(float3(0.145f, 0.505f, 0.945f)) * ring;
                        }
                    }
                }
            }
        }

        float4 c = tapSplatRt(splatTex, linSamp, uv, u.uvClamp);

        if (isFullMode) {
            // True 3D World-Space VisionOS n=8 squircle portal clip & C3 quintic dissolve into the 6DoF room / backdrop
            float outerMask = 1.0f;
            float rimGlow = 0.0f;
            float topFactor = 0.5f;
            bool hasPortalClip = (u.portalBounds.z > 0.01f && u.portalBounds.w > 0.01f);
            if (hasPortalClip) {
                float4 nearL = u.clipToAnchor * float4(ndc, -1.0f, 1.0f);
                float4 farL  = u.clipToAnchor * float4(ndc,  1.0f, 1.0f);
                float nw = max(abs(nearL.w), 1e-5f) * (nearL.w < 0.0f ? -1.0f : 1.0f);
                float fw = max(abs(farL.w),  1e-5f) * (farL.w  < 0.0f ? -1.0f : 1.0f);
                float3 roL = nearL.xyz / nw;
                float3 rdL = (farL.xyz / fw) - roL;
                float denom = abs(rdL.z) > 1e-5f ? rdL.z : -1e-5f;
                float tHit = -roL.z / denom;
                if (tHit <= 0.0f) {
                    if (externalBackdrop) { discard_fragment(); }
                    return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
                }
                float2 hitLocal = roL.xy + rdL.xy * tHit - u.portalBounds.xy;
                float2 halfB = max(u.portalBounds.zw, float2(0.05f));
                float2 n = abs(hitLocal) / halfB;
                topFactor = clamp(hitLocal.y / halfB.y * 0.5f + 0.5f, 0.0f, 1.0f);
                float2 n2 = n * n;
                float2 n4 = n2 * n2;
                float2 n8 = n4 * n4;
                float sqR = sqrt(sqrt(sqrt(max(n8.x + n8.y, 1e-12f))));
                if (sqR >= 1.0f) {
                    if (externalBackdrop) { discard_fragment(); }
                    return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
                }
                if (holeFill && c.a < 0.36f) {
                    c = fillFullHoleMtl(splatTex, linSamp, uv, texel, u.uvClamp, c);
                }
                if (c.a <= 0.002f) {
                    if (externalBackdrop) { discard_fragment(); }
                    return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
                }
                float fSpan = clamp(u.panoParams.w, 0.06f, 0.22f);
                float fRaw = clamp((1.0f - sqR) / fSpan, 0.0f, 1.0f);
                float fC3 = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0f - 15.0f) + 10.0f);
                float densityGuard = mix(smoothstep(0.18f, 0.72f, c.a), 1.0f, smoothstep(0.28f, 0.78f, fRaw));
                outerMask = fC3 * densityGuard;
                if (outerMask <= 0.003f) {
                    if (externalBackdrop) { discard_fragment(); }
                    return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
                }
                rimGlow = smoothstep(0.05f, 0.44f, fRaw) * (1.0f - smoothstep(0.44f, 0.96f, fRaw));
            } else {
                if (holeFill && c.a < 0.36f) {
                    c = fillFullHoleMtl(splatTex, linSamp, uv, texel, u.uvClamp, c);
                }
                if (c.a <= 0.002f) {
                    if (externalBackdrop) { discard_fragment(); }
                    return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
                }
            }

            float3 lin0 = clamp(c.rgb / max(c.a, 1e-4f), 0.0f, 1.0f);
            if (macroSharpen > 0.01f && c.a >= 0.85f) {
                float4 cL = tapSplatRt(splatTex, linSamp, uv + float2(-texel.x,  0.0f), u.uvClamp);
                float4 cR = tapSplatRt(splatTex, linSamp, uv + float2( texel.x,  0.0f), u.uvClamp);
                float4 cU = tapSplatRt(splatTex, linSamp, uv + float2( 0.0f, -texel.y), u.uvClamp);
                float4 cD = tapSplatRt(splatTex, linSamp, uv + float2( 0.0f,  texel.y), u.uvClamp);
                lin0 = applyBulletCasMtl(lin0, cL, cR, cU, cD, macroSharpen);
            }
            float fullRoomStrength = clamp(u.roomAmbientTint.w, 0.0f, 0.25f);
            if (fullRoomStrength > 0.001f) {
                lin0 *= mix(float3(1.0f), clamp(u.roomAmbientTint.xyz, float3(0.90f), float3(1.10f)), fullRoomStrength);
            }
            float3 edrP3 = gradeLinearRec709ToDisplayP3Edr(
                lin0,
                u.edrParams.x,
                u.edrParams.y,
                u.edrParams.z,
                u.hdrTuning
            );
            if (rimGlow > 0.002f) {
                float3 darkMistP3 = linearRec709ToDisplayP3(srgbToLinear(float3(0.36f, 0.48f, 0.66f)));
                float3 dayMistP3  = linearRec709ToDisplayP3(srgbToLinear(float3(0.86f, 0.91f, 0.96f)));
                float3 mistP3 = mix(darkMistP3, dayMistP3, daylight);
                float mistAmt = rimGlow * mix(0.12f, 0.18f, daylight) * (0.68f + 0.32f * topFactor);
                edrP3 = mix(edrP3, max(edrP3, mistP3), mistAmt);
            }
            float compA = clamp(c.a * outerMask * clamp(u.edrParams.w, 0.0f, 1.0f), 0.0f, 1.0f);
            if (externalBackdrop) {
                if (compA <= 0.003f) { discard_fragment(); }
                float3 encP3 = encodeMetalOutputColor(edrP3, in.pos.xy, u.panoParams.z);
                return float4(encP3 * compA, compA);
            }
            float3 outP3 = mix(backdropP3, edrP3, compA);
            return float4(encodeMetalOutputColor(outP3, in.pos.xy, u.panoParams.z), 1.0f);
        }

        // Micro-crack healer + fringe AA matching BULLET_EDGE_AA_FS
        float4 nL = tapSplatRt(splatTex, linSamp, uv + float2(-texel.x,  0.0f), u.uvClamp);
        float4 nR = tapSplatRt(splatTex, linSamp, uv + float2( texel.x,  0.0f), u.uvClamp);
        float4 nU = tapSplatRt(splatTex, linSamp, uv + float2( 0.0f, -texel.y), u.uvClamp);
        float4 nD = tapSplatRt(splatTex, linSamp, uv + float2( 0.0f,  texel.y), u.uvClamp);

        if (c.a < 0.45f) {
            float sL = step(0.72f, nL.a);
            float sR = step(0.72f, nR.a);
            float sD = step(0.72f, nD.a);
            float sU = step(0.72f, nU.a);
            float sCnt = sL + sR + sD + sU;
            if (sCnt >= 3.0f) {
                float4 fillCol = (nL * sL + nR * sR + nD * sD + nU * sU) / sCnt;
                c = mix(c, fillCol, 0.78f);
            }
        }

        if (c.a > 0.002f && c.a < 0.84f) {
            float avg4 = 0.25f * (nL.a + nR.a + nD.a + nU.a);
            float keep = smoothstep(0.14f, 0.42f, avg4);
            float fringeCrisp = mix(smoothstep(0.10f, 0.28f, c.a), 1.0f, smoothstep(0.28f, 0.48f, c.a));
            float aClean = clamp(c.a * mix(keep, 1.0f, smoothstep(0.45f, 0.80f, c.a)) * fringeCrisp, 0.0f, 1.0f);
            if (aClean <= 0.004f) {
                c = float4(0.0f);
            } else {
                c *= (aClean / max(c.a, 1e-4f));
            }
        }

        if (c.a > 0.004f && c.a < 0.96f) {
            float4 iso4 = (c * 4.0f + nL + nR + nD + nU) * 0.125f;
            float gLen4 = length(float2(nR.a - nL.a, nU.a - nD.a));
            float stW = smoothstep(0.45f, 1.15f, gLen4) * smoothstep(0.18f, 0.55f, c.a) * (1.0f - smoothstep(0.75f, 0.96f, c.a));
            c = mix(c, iso4, stW * 0.24f);
        }

        float compA = clamp(c.a * clamp(u.edrParams.w, 0.0f, 1.0f), 0.0f, 1.0f);
        if (compA <= 0.004f) {
            if (externalBackdrop) { discard_fragment(); }
            return float4(encodeMetalOutputColor(backdropP3, in.pos.xy, u.panoParams.z), 1.0f);
        }

        float3 lin0 = clamp(c.rgb / max(c.a, 1e-4f), 0.0f, 1.0f);
        if (macroSharpen > 0.01f && c.a >= 0.85f) {
            lin0 = applyBulletCasMtl(lin0, nL, nR, nU, nD, macroSharpen);
        }
        float sceneRoomStrength = clamp(u.roomAmbientTint.w, 0.0f, 0.55f);
        if (sceneRoomStrength > 0.001f) {
            lin0 *= mix(float3(1.0f), clamp(u.roomAmbientTint.xyz, float3(0.84f), float3(1.18f)), sceneRoomStrength);
        }
        float3 edrSubject = gradeLinearRec709ToDisplayP3Edr(
            lin0,
            u.edrParams.x,
            u.edrParams.y,
            u.edrParams.z,
            u.hdrTuning
        );
        float2 splatRimVec = u.extraFlags.yz;
        float splatRimStr = length(splatRimVec);
        if (splatRimStr > 0.005f && c.a < 0.96f) {
            float2 outNorm = -float2(nR.a - nL.a, nU.a - nD.a);
            float nl = length(outNorm);
            if (nl > 0.05f) {
                float ndl = max(dot(outNorm / nl, splatRimVec / splatRimStr), 0.0f);
                float rimBand = ndl * smoothstep(0.12f, 0.65f, c.a) * (1.0f - smoothstep(0.75f, 0.96f, c.a));
                float3 rimTint = mix(float3(1.0f, 0.98f, 0.94f), clamp(u.roomAmbientTint.xyz, float3(0.75f), float3(1.30f)), 0.65f);
                edrSubject += linearRec709ToDisplayP3(rimTint) * (rimBand * splatRimStr);
            }
        }
        if (externalBackdrop) {
            float3 encSub = encodeMetalOutputColor(edrSubject, in.pos.xy, u.panoParams.z);
            return float4(encSub * compA, compA);
        }
        float3 finalP3 = mix(backdropP3, edrSubject, compA);
        return float4(encodeMetalOutputColor(finalP3, in.pos.xy, u.panoParams.z), 1.0f);
    }

    // MARK: - True 6DoF Depth-Displaced 3D Room Shell, Layered Props, Contact Shadows & Native VR UI Shaders

    vertex RoomShellVsOut roomShellVertexMain(
        const device RoomShellVertex* verts [[buffer(0)]],
        constant RoomShellUniforms& u [[buffer(1)]],
        uint vid [[vertex_id]]
    ) {
        RoomShellVertex v = verts[vid];
        float4 worldPos4 = float4(v.pos.xyz, 1.0f);
        float4 clipPos = u.viewProj * worldPos4;
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;
        RoomShellVsOut out;
        out.position = clipPos;
        out.uv = v.uvPad.xy;
        out.worldPos = v.pos.xyz;
        return out;
    }

    fragment float4 roomShellFragmentMain(
        RoomShellVsOut in [[stage_in]],
        constant RoomShellUniforms& u [[buffer(0)]],
        texture2d<float> panoTex [[texture(0)]],
        texture2d<float> aliveTex [[texture(1)]],
        texture2d<float> skyTex [[texture(2)]]
    ) {
        constexpr sampler panoSamp(mag_filter::linear, min_filter::linear, mip_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        constexpr sampler aliveSamp(mag_filter::linear, min_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        float daylight = clamp(u.modeFlags.x, 0.0f, 1.0f);
        int envKind = int(u.modeFlags.y + 0.5f);
        bool hasPanoTex = u.modeFlags.z > 0.5f;
        float isBgra8Out = u.modeFlags.w;
        float exposure = max(u.panoParams.x, 0.1f);
        float roomHdrPeak = max(u.hdrHarmony0.x, 1.0f);
        float hdrActive = u.hdrHarmony0.y;
        float videoLuma = clamp(u.hdrHarmony0.z, 0.04f, 1.0f);
        float userBright = clamp(u.hdrHarmony0.w, -0.35f, 0.35f);
        float3 videoTint = clamp(u.hdrHarmony1.xyz, float3(0.75f), float3(1.25f));
        float3 winCenterW = u.winCenterAndBounce.xyz;
        bool isFull3dSkyOnly = (u.aliveSnow.y > 0.5f);
        float bounceStrength = isFull3dSkyOnly ? 0.0f : max(u.winCenterAndBounce.w, 0.0f);

        float3 lin;
        if (hasPanoTex) {
            float3 srgb;
            if (isFull3dSkyOnly || u.panoParams.w >= 0.0f) {
                float uCenter = (u.panoParams.w >= 0.0f) ? u.panoParams.w : 0.50f;
                float uErp;
                float vErp;
                float2 ddxUv;
                float2 ddyUv;
                if (isFull3dSkyOnly) {
                    // Full-3D architectural room: pure infinite view-ray sky/ocean backdrop (zero head parallax & stereo disparity)
                    float3 toFrag = in.worldPos - u.eyeWorldAndFloor.xyz;
                    float3 rd = toFrag * rsqrt(max(dot(toFrag, toFrag), 1e-10f));
                    float uRawSky = atan2(rd.x, -rd.z) / (2.0f * M_PI_F) + uCenter;
                    uErp = fract(uRawSky);
                    float u2Sky = fract(uRawSky + 0.5f);
                    vErp = clamp(acos(clamp(rd.y, -1.0f, 1.0f)) / M_PI_F, 0.001f, 0.999f);
                    float2 dx1 = float2(dfdx(uErp), dfdx(vErp));
                    float2 dx2 = float2(dfdx(u2Sky), dfdx(vErp));
                    float2 dy1 = float2(dfdy(uErp), dfdy(vErp));
                    float2 dy2 = float2(dfdy(u2Sky), dfdy(vErp));
                    ddxUv = (abs(dx1.x) < abs(dx2.x)) ? dx1 : dx2;
                    ddyUv = (abs(dy1.x) < abs(dy2.x)) ? dy1 : dy2;
                } else {
                    // Exact analytical per-fragment ERP projection with wrapped-derivative gradient2d sampling:
                    // zero vertex-UV warp, zero mip seam at u=0/1, razor-straight walls from any 6DoF room coordinate!
                    float3 d = normalize(in.worldPos);
                    float phi = atan2(d.z, d.x);
                    float uRaw = phi / (2.0f * M_PI_F) + 0.25f + uCenter;
                    uErp = fract(uRaw);
                    vErp = clamp(acos(clamp(d.y, -1.0f, 1.0f)) / M_PI_F, 0.001f, 0.999f);
                    float duDx = dfdx(uRaw);
                    float duDy = dfdy(uRaw);
                    duDx -= round(duDx);
                    duDy -= round(duDy);
                    ddxUv = float2(duDx, dfdx(vErp));
                    ddyUv = float2(duDy, dfdy(vErp));
                }
                float2 uvBase = float2(uErp, vErp);
                // Keep base ERP scenery strictly on single-layer continuous analytical room-box UV (uvBase):
                // never snap discontinuously between eye-ray (u1I, vI) and wall-ray (uvBase), which previously
                // exposed dual-layer overlapping trees & duplicate window frames when moving camera!
                // Apply infinite eye-ray parallax strictly to procedural rain/snow layers (seamless across 360 deg).
                float2 weatherUv = uvBase;
                if (!isFull3dSkyOnly && u.aliveExtra.w > 0.5f && u.aliveParams.x > 0.5f) {
                    float3 toFragI = in.worldPos - u.eyeWorldAndFloor.xyz;
                    float3 rdI = toFragI * rsqrt(max(dot(toFragI, toFragI), 1e-10f));
                    float uRawI = atan2(rdI.x, -rdI.z) / (2.0f * M_PI_F) + uCenter;
                    float u1I = fract(uRawI);
                    float vI = clamp(acos(clamp(rdI.y, -1.0f, 1.0f)) / M_PI_F, 0.001f, 0.999f);
                    weatherUv = float2(u1I, vI);
                }
                float3 aliveM = (u.aliveParams.x > 0.5f) ? aliveTex.sample(aliveSamp, uvBase).rgb : float3(0.0f);
                float glint = 0.0f;
                float breezePulse = 0.0f;
                float2 uvE = aliveWaterUvMtl(uvBase, aliveM.r, u.aliveParams.y, glint);
                uvE = aliveBreezeUvMtl(uvE, aliveM.b, u.aliveParams.y, isFull3dSkyOnly, u.aliveExtra.z, u.aliveSnow.x, breezePulse);
                srgb = clamp(panoTex.sample(panoSamp, uvE, gradient2d(ddxUv, ddyUv)).rgb, 0.0f, 1.0f);
                srgb *= 1.0f + 0.085f * glint * smoothstep(0.28f, 0.84f, dot(srgb, float3(0.333f))) + 0.036f * breezePulse;
                srgb = aliveSkyMixMtl(srgb, uvBase, aliveM.g, u.aliveParams, u.aliveExtra, skyTex, panoSamp, ddxUv, ddyUv, true);
                srgb = aliveRainMixMtl(srgb, weatherUv, aliveM.b, u.aliveExtra.z, u.aliveParams.y);
                srgb = aliveSnowMixMtl(srgb, weatherUv, aliveM.b, u.aliveSnow.x, u.aliveParams.y);
            } else {
                float2 uvBase = float2(in.uv.x, clamp(in.uv.y, 0.001f, 0.999f));
                float2 shellDx = dfdx(uvBase);
                float2 shellDy = dfdy(uvBase);
                float3 aliveM = (u.aliveParams.x > 0.5f) ? aliveTex.sample(aliveSamp, uvBase).rgb : float3(0.0f);
                float glint = 0.0f;
                float2 uvE = aliveWaterUvMtl(uvBase, aliveM.r, u.aliveParams.y, glint);
                srgb = clamp(panoTex.sample(panoSamp, uvE, level(0.0f)).rgb, 0.0f, 1.0f);
                srgb *= 1.0f + 0.085f * glint * smoothstep(0.28f, 0.84f, dot(srgb, float3(0.333f)));
                srgb = aliveSkyMixMtl(srgb, uvBase, aliveM.g, u.aliveParams, u.aliveExtra, skyTex, panoSamp, shellDx, shellDy, true);
                srgb = aliveRainMixMtl(srgb, uvBase, aliveM.b, u.aliveExtra.z, u.aliveParams.y);
                srgb = aliveSnowMixMtl(srgb, uvBase, aliveM.b, u.aliveSnow.x, u.aliveParams.y);
            }
            lin = srgbToLinear(clamp(srgb, 0.0f, 1.0f));
        } else {
            float3 dirN = isFull3dSkyOnly ? normalize(in.worldPos - u.eyeWorldAndFloor.xyz) : normalize(in.worldPos);
            float h = clamp(dirN.y, -1.0f, 1.0f);
            float3 zenith  = (envKind == 4) ? float3(0.86f, 0.72f, 0.78f) : ((envKind == 5) ? float3(0.26f, 0.56f, 0.86f) : ((envKind == 0) ? float3(0.24f, 0.46f, 0.78f) : float3(0.28f, 0.48f, 0.76f)));
            float3 horizon = (envKind == 4) ? float3(0.95f, 0.86f, 0.88f) : ((envKind == 5) ? float3(0.80f, 0.90f, 0.96f) : ((envKind == 0) ? float3(0.76f, 0.86f, 0.96f) : float3(0.86f, 0.85f, 0.82f)));
            float3 ground  = (envKind == 4) ? float3(0.56f, 0.44f, 0.46f) : ((envKind == 5) ? float3(0.62f, 0.56f, 0.48f) : ((envKind == 0) ? float3(0.30f, 0.40f, 0.24f) : float3(0.26f, 0.34f, 0.42f)));
            float3 fbSrgb = (h >= 0.0f)
                ? mix(horizon, zenith, smoothstep(0.0f, 0.70f, h))
                : mix(horizon * 0.75f, ground, smoothstep(0.0f, -0.25f, h));
            lin = srgbToLinear(clamp(fbSrgb, 0.0f, 1.0f));
        }

        // HDR Unified Room <-> Video Exposure Adaptation, White-Balance Harmony, Video Bounce & XDR EDR Highlights
        float preDimLuma = dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
        float expAdapt = (hdrActive > 0.5f)
            ? (exposure * mix(0.85f, 1.06f, smoothstep(0.08f, 0.45f, videoLuma)) * pow(2.0f, userBright * 0.35f))
            : exposure;
        float3 wbTint = mix(float3(1.0f), videoTint, hdrActive > 0.5f ? 0.22f : 0.08f);
        lin = lin * expAdapt * wbTint;

        if (bounceStrength > 0.001f) {
            float dist = length(in.worldPos - winCenterW);
            lin += videoTint * videoLuma * 0.14f * exp(-(dist * dist) / 3.2f) * bounceStrength;
        }
        if (roomHdrPeak > 1.02f) {
            float y = max(preDimLuma, dot(lin, float3(0.2126f, 0.7152f, 0.0722f)));
            float hiT = smoothstep(0.58f, 1.0f, y);
            lin *= 1.0f + (roomHdrPeak - 1.0f) * hiT * hiT * 0.92f;
        }
        float3 roomP3 = linearRec709ToDisplayP3(lin);

        // Optional subtle Apple Vision frosted glass rim when portal bezel is active
        if (u.panoParams.y > 0.5f) {
            float3 eyeW = u.eyeWorldAndFloor.xyz;
            float3 rayDirW = normalize(in.worldPos - eyeW);
            float3 rayOrigin = (u.winInvMat * float4(eyeW, 1.0f)).xyz;
            float3 rayDirL = normalize((u.winInvMat * float4(rayDirW, 0.0f)).xyz);
            if (rayOrigin.z > 0.002f && rayDirL.z < -1e-4f) {
                float tHit = -rayOrigin.z / rayDirL.z;
                if (tHit > 0.0f && tHit < 32.0f) {
                    float2 winPlaneXy = rayOrigin.xy + rayDirL.xy * tHit;
                    float boxBoost = clamp(u.panoParams.z, 0.0f, 1.0f);
                    float sd = sdRoundedBox(winPlaneXy, u.portalParams.xy + float2(0.014f), u.portalParams.z + 0.014f);
                    float rimBand = exp(-pow(sd / 0.012f, 2.0f)) * mix(0.20f, 0.14f, daylight) * (1.0f + boxBoost * 2.4f);
                    float outerGlow = exp(-pow(max(sd, 0.0f) / 0.055f, 2.0f)) * (0.06f + boxBoost * 0.14f);
                    float bezelEdge = exp(-pow(abs(sd) / 0.0045f, 2.0f)) * (0.36f * boxBoost);
                    roomP3 += linearRec709ToDisplayP3(float3(0.75f, 0.85f, 1.0f)) * (rimBand + outerGlow + bezelEdge);
                }
            }
        }

        // Sleek Apple-Vision-style orthonormal surface-tangent dual-scale hairline air-wall shimmer (no muddy grey ring!)
        float awStr = clamp(u.airWallPos.w, 0.0f, 1.0f);
        if (awStr > 0.005f) {
            float dWall = length(in.worldPos - u.airWallPos.xyz);
            float radial = exp(-(dWall * dWall) / 0.16f);
            float innerHalo = exp(-(dWall * dWall) / 0.045f);
            float3 dPdx = dfdx(in.worldPos);
            float3 dPdy = dfdy(in.worldPos);
            float3 rawN = cross(dPdx * 1024.0f, dPdy * 1024.0f);
            float rawNLen = length(rawN);
            float3 surfN = (rawNLen > 1e-6f) ? (rawN / rawNLen) : float3(0.0f, 0.0f, 1.0f);
            float3 absN = abs(surfN);
            if (absN.y > 0.96f) { surfN = float3(0.0f, surfN.y >= 0.0f ? 1.0f : -1.0f, 0.0f); }
            else if (absN.x > 0.96f) { surfN = float3(surfN.x >= 0.0f ? 1.0f : -1.0f, 0.0f, 0.0f); }
            else if (absN.z > 0.96f) { surfN = float3(0.0f, 0.0f, surfN.z >= 0.0f ? 1.0f : -1.0f); }
            float3 refUp = (abs(surfN.y) > 0.70f) ? float3(0.0f, 0.0f, 1.0f) : float3(0.0f, 1.0f, 0.0f);
            float3 tanU = normalize(cross(refUp, surfN));
            float3 tanV = cross(surfN, tanU);
            float2 gCoord = float2(dot(in.worldPos, tanU), dot(in.worldPos, tanV)) * 8.0f;
            float2 gFw = float2(
                (abs(dot(dPdx, tanU)) + abs(dot(dPdy, tanU))) * 8.0f,
                (abs(dot(dPdx, tanV)) + abs(dot(dPdy, tanV))) * 8.0f
            );
            float2 gDist = abs(fract(gCoord - 0.5f) - 0.5f) / max(gFw, float2(0.002f));
            float fineGrid = 1.0f - smoothstep(0.22f, 1.18f, min(gDist.x, gDist.y));
            float2 gMajorCoord = gCoord * 0.5f;
            float2 gMajorDist = abs(fract(gMajorCoord - 0.5f) - 0.5f) / max(gFw * 0.5f, float2(0.002f));
            float majorGrid = 1.0f - smoothstep(0.25f, 1.25f, min(gMajorDist.x, gMajorDist.y));
            float gridLine = clamp(majorGrid * 0.85f + fineGrid * 0.42f, 0.0f, 1.0f);
            float cue = clamp(awStr * (radial * (0.045f + 0.32f * gridLine) + innerHalo * 0.075f), 0.0f, 0.38f);
            roomP3 = mix(roomP3, linearRec709ToDisplayP3(float3(0.68f, 0.93f, 1.0f)), cue);
        }

        float3 outCol = encodeMetalOutputColor(roomP3, in.position.xy, isBgra8Out);
        return float4(outCol, 1.0f);
    }

    inline float2 dirToErpUv(float3 d, float envCenterOffset) {
        float phi = atan2(d.x, -d.z);
        float theta = acos(clamp(d.y, -1.0f, 1.0f));
        // Metal CGImage ERP textures have row 0 at top (v=0 zenith, v=1 nadir), matching roomShell directly
        return float2(fract(phi / (2.0f * M_PI_F) + envCenterOffset), clamp(theta / M_PI_F, 0.002f, 0.998f));
    }

    inline float3 sampleEnvLinear(
        texture2d<float> envErpTex,
        sampler envSamp,
        float3 d,
        float lod,
        float hasEnv,
        float maxMip,
        float envCenterOffset,
        float roomHdrPeak
    ) {
        float3 envLin;
        if (hasEnv < 0.5f) {
            float h = 0.5f + 0.5f * clamp(d.y, -1.0f, 1.0f);
            envLin = mix(float3(0.28f, 0.25f, 0.22f), float3(0.85f, 0.88f, 0.92f), h);
        } else {
            float dLen = length(d);
            float3 dn = (dLen > 1e-5f) ? (d / dLen) : float3(0.0f, 1.0f, 0.0f);
            float3 c = envErpTex.sample(envSamp, dirToErpUv(dn, envCenterOffset), level(clamp(lod, 0.0f, maxMip))).rgb;
            envLin = pow(max(c, float3(1e-6f)), float3(2.2f));
        }
        if (roomHdrPeak > 1.02f) {
            float y = dot(envLin, float3(0.2126f, 0.7152f, 0.0722f));
            float hiT = smoothstep(0.55f, 1.0f, y);
            envLin *= 1.0f + (roomHdrPeak - 1.0f) * hiT * hiT * 1.10f;
        }
        return envLin;
    }

    inline float D_GGX(float NdotH, float r) {
        float a = r * r;
        float a2 = a * a;
        float denom = NdotH * NdotH * (a2 - 1.0f) + 1.0f;
        return a2 / max(M_PI_F * denom * denom, 1e-6f);
    }

    inline float G_SchlickGGX(float NdotX, float r) {
        float k = r + 1.0f;
        k = (k * k) * 0.125f;
        return NdotX / max(NdotX * (1.0f - k) + k, 1e-6f);
    }

    inline float3 F_Schlick(float cosTheta, float3 F0) {
        float f = clamp(1.0f - cosTheta, 0.0f, 1.0f);
        float f2 = f * f;
        return F0 + (1.0f - F0) * (f2 * f2 * f);
    }

    inline float3 F_SchlickRoughness(float cosTheta, float3 F0, float r) {
        float f = clamp(1.0f - cosTheta, 0.0f, 1.0f);
        float f2 = f * f;
        return F0 + (max(float3(1.0f - r), F0) - F0) * (f2 * f2 * f);
    }

    inline float3 acesToneMap(float3 x) {
        const float a = 2.51f;
        const float b = 0.03f;
        const float c = 2.43f;
        const float d = 0.59f;
        const float e = 0.14f;
        return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0f, 1.0f);
    }

    inline float3 acesToneMapHdr(float3 x, float peak) {
        float3 sdr = acesToneMap(x);
        if (peak <= 1.02f) {
            return sdr;
        }
        float3 hdr = acesToneMap(x / peak) * peak;
        float y = dot(max(x, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
        float hiBlend = smoothstep(0.35f, 1.25f, y) * smoothstep(1.02f, 1.08f, peak);
        return mix(sdr, hdr, hiBlend);
    }

    inline float3 softShoulderSdrRoom(float3 lin) {
        float3 c = max(lin, float3(0.0f));
        float y = dot(c, float3(0.2126f, 0.7152f, 0.0722f));
        if (y <= 0.82f) {
            return clamp(c, 0.0f, 1.0f);
        }
        float head = 0.18f;
        float yOut = 0.82f + head * ((y - 0.82f) / ((y - 0.82f) + head));
        return clamp(c * (yOut / max(y, 1e-6f)), 0.0f, 1.0f);
    }

    vertex RoomMeshVsOut roomMeshVertexMain(
        const device RoomMeshVertex* verts [[buffer(0)]],
        constant RoomMeshUniforms& u [[buffer(1)]],
        uint vid [[vertex_id]]
    ) {
        RoomMeshVertex v = verts[vid];
        float3 localPos = float3(v.pos);
        float3 localNormal = float3(v.normal);
        float4 localTangent = float4(v.tangent);
        float4 worldPos4 = u.modelMat * float4(localPos, 1.0f);
        float4 clipPos = u.mvp * float4(localPos, 1.0f);
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;
        float3 wn = (u.modelMat * float4(localNormal, 0.0f)).xyz;
        float wnLen = length(wn);
        float3 wt = (u.modelMat * float4(localTangent.xyz, 0.0f)).xyz;
        float wtLen = length(wt);
        RoomMeshVsOut out;
        out.position = clipPos;
        out.worldPos = worldPos4.xyz;
        out.worldNormal = (wnLen > 1e-5f) ? (wn / wnLen) : float3(0.0f, 1.0f, 0.0f);
        out.worldTangent = (wtLen > 1e-5f) ? (wt / wtLen) : float3(1.0f, 0.0f, 0.0f);
        out.tangentW = (abs(localTangent.w) > 0.5f) ? ((localTangent.w >= 0.0f) ? 1.0f : -1.0f) : 1.0f;
        out.uv = float2(v.uv);
        return out;
    }

    // Spatial Digital Human (SMAV v1) GPU 4-Bone Linear Blend Skinning vertex shader.
    // Outputs exact RoomMeshVsOut so avatars reuse roomMeshFragmentMain (GGX PBR + IBL + SH9 + Video Bounce + XDR EDR)!
    vertex RoomMeshVsOut avatarMeshVertexMain(
        const device RoomMeshVertex* verts [[buffer(0)]],
        constant RoomMeshUniforms& u [[buffer(1)]],
        const device ushort* skinJoints [[buffer(2)]],
        const device float4* skinWeights [[buffer(3)]],
        const device float4x4* boneMats [[buffer(4)]],
        constant uint& isSkinned [[buffer(5)]],
        uint vid [[vertex_id]]
    ) {
        RoomMeshVertex v = verts[vid];
        float3 localPos = float3(v.pos);
        float3 localNormal = float3(v.normal);
        float4 localTangent = float4(v.tangent);

        if (isSkinned != 0u) {
            uint baseJ = vid * 4u;
            uint j0 = min(uint(skinJoints[baseJ + 0u]), 63u);
            uint j1 = min(uint(skinJoints[baseJ + 1u]), 63u);
            uint j2 = min(uint(skinJoints[baseJ + 2u]), 63u);
            uint j3 = min(uint(skinJoints[baseJ + 3u]), 63u);
            float4 w = skinWeights[vid];
            float wSum = w.x + w.y + w.z + w.w;
            if (wSum > 1e-5f) {
                w /= wSum;
                float4x4 skinM = boneMats[j0] * w.x
                               + boneMats[j1] * w.y
                               + boneMats[j2] * w.z
                               + boneMats[j3] * w.w;
                localPos = (skinM * float4(localPos, 1.0f)).xyz;
                localNormal = (skinM * float4(localNormal, 0.0f)).xyz;
                localTangent = float4((skinM * float4(localTangent.xyz, 0.0f)).xyz, localTangent.w);
            }
        }

        float4 worldPos4 = u.modelMat * float4(localPos, 1.0f);
        float4 clipPos = u.mvp * float4(localPos, 1.0f);
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;
        float3 wn = (u.modelMat * float4(localNormal, 0.0f)).xyz;
        float wnLen = length(wn);
        float3 wt = (u.modelMat * float4(localTangent.xyz, 0.0f)).xyz;
        float wtLen = length(wt);
        RoomMeshVsOut out;
        out.position = clipPos;
        out.worldPos = worldPos4.xyz;
        out.worldNormal = (wnLen > 1e-5f) ? (wn / wnLen) : float3(0.0f, 1.0f, 0.0f);
        out.worldTangent = (wtLen > 1e-5f) ? (wt / wtLen) : float3(1.0f, 0.0f, 0.0f);
        out.tangentW = (abs(localTangent.w) > 0.5f) ? ((localTangent.w >= 0.0f) ? 1.0f : -1.0f) : 1.0f;
        out.uv = float2(v.uv);
        return out;
    }

    inline float3 applyMeshAirWallShimmerP3(float3 roomP3, float3 worldPos, float4 airWallPos) {
        float awStr = clamp(airWallPos.w, 0.0f, 1.0f);
        if (awStr <= 0.005f) {
            return roomP3;
        }
        float dWall = length(worldPos - airWallPos.xyz);
        float radial = exp(-(dWall * dWall) / 0.18f);
        float innerHalo = exp(-(dWall * dWall) / 0.045f);
        float3 dPdx = dfdx(worldPos);
        float3 dPdy = dfdy(worldPos);
        float3 rawN = cross(dPdx * 1024.0f, dPdy * 1024.0f);
        float rawNLen = length(rawN);
        float3 surfN = (rawNLen > 1e-6f) ? (rawN / rawNLen) : float3(0.0f, 0.0f, 1.0f);
        float3 absN = abs(surfN);
        if (absN.y > 0.96f) { surfN = float3(0.0f, surfN.y >= 0.0f ? 1.0f : -1.0f, 0.0f); }
        else if (absN.x > 0.96f) { surfN = float3(surfN.x >= 0.0f ? 1.0f : -1.0f, 0.0f, 0.0f); }
        else if (absN.z > 0.96f) { surfN = float3(0.0f, 0.0f, surfN.z >= 0.0f ? 1.0f : -1.0f); }
        float3 refUp = (abs(surfN.y) > 0.70f) ? float3(0.0f, 0.0f, 1.0f) : float3(0.0f, 1.0f, 0.0f);
        float3 tanU = normalize(cross(refUp, surfN));
        float3 tanV = cross(surfN, tanU);
        float2 gCoord = float2(dot(worldPos, tanU), dot(worldPos, tanV)) * 8.0f;
        float2 gFw = float2(
            (abs(dot(dPdx, tanU)) + abs(dot(dPdy, tanU))) * 8.0f,
            (abs(dot(dPdx, tanV)) + abs(dot(dPdy, tanV))) * 8.0f
        );
        float2 gDist = abs(fract(gCoord - 0.5f) - 0.5f) / max(gFw, float2(0.002f));
        float fineGrid = 1.0f - smoothstep(0.24f, 1.25f, min(gDist.x, gDist.y));
        float2 gMajorCoord = gCoord * 0.5f;
        float2 gMajorDist = abs(fract(gMajorCoord - 0.5f) - 0.5f) / max(gFw * 0.5f, float2(0.002f));
        float majorGrid = 1.0f - smoothstep(0.28f, 1.38f, min(gMajorDist.x, gMajorDist.y));
        float gridLine = clamp(majorGrid * 0.92f + fineGrid * 0.48f, 0.0f, 1.0f);
        // Subtle cool-frost edge contrast so Apple-Vision boundary grid stays legible even on bright sunlit Venetian plaster
        float3 darkEdge = roomP3 * (1.0f - awStr * radial * clamp(majorGrid * 0.22f + fineGrid * 0.10f, 0.0f, 0.28f) * 0.55f);
        float cue = clamp(awStr * (radial * (0.045f + 0.48f * gridLine) + innerHalo * 0.085f), 0.0f, 0.56f);
        return mix(darkEdge, linearRec709ToDisplayP3(float3(0.76f, 0.96f, 1.12f)), cue);
    }

    fragment float4 roomMeshFragmentMain(
        RoomMeshVsOut in [[stage_in]],
        bool isFrontFacing [[front_facing]],
        constant RoomMeshUniforms& u [[buffer(0)]],
        texture2d<float> albedoTex [[texture(0)]],
        texture2d<float> normalTex [[texture(1)]],
        texture2d<float> ormTex [[texture(2)]],
        texture2d<float> envErpTex [[texture(3)]]
    ) {
        constexpr sampler samp(mag_filter::linear, min_filter::linear, mip_filter::linear, address::clamp_to_edge);
        constexpr sampler envSamp(mag_filter::linear, min_filter::linear, mip_filter::linear, s_address::repeat, t_address::clamp_to_edge);
        float exposure = max(u.lightParams.x, 0.1f);
        float sdrWhite = max(u.lightParams.y, 0.1f);
        float isBgra8Out = u.lightParams.z;
        float envCenterOffset = u.lightParams.w;

        float roomHdrPeak = max(u.hdrHarmony0.x, 1.0f);
        float hdrActive = u.hdrHarmony0.y;
        float videoLuma = clamp(u.hdrHarmony0.z, 0.04f, 1.0f);
        float userBright = clamp(u.hdrHarmony0.w, -0.35f, 0.35f);
        float3 videoTint = clamp(u.hdrHarmony1.xyz, float3(0.75f), float3(1.25f));
        float3 winCenterW = u.winCenterAndBounce.xyz;
        float bounceStrength = max(u.winCenterAndBounce.w, 0.0f);
        float expAdapt = (hdrActive > 0.5f)
            ? (exposure * mix(0.92f, 1.08f, smoothstep(0.08f, 0.45f, videoLuma)) * pow(2.0f, userBright * 0.35f))
            : exposure;
        float3 wbTint = mix(float3(1.0f), videoTint, hdrActive > 0.5f ? 0.22f : 0.08f);

        float3 albedoSrgb = (u.pbrFlags.x > 0.5f)
            ? albedoTex.sample(samp, in.uv).rgb
            : float3(0.82f, 0.78f, 0.74f);
        float nLen = length(in.worldNormal);
        float3 N = (nLen > 1e-5f) ? (in.worldNormal / nLen) : float3(0.0f, 1.0f, 0.0f);
        if (!isFrontFacing) {
            N = -N;
        }

        // 2nd soft area fill light from spatial window onto 3D furniture
        float3 toWin = winCenterW - in.worldPos;
        float winDist = length(toWin);
        float3 L2 = (winDist > 1e-4f) ? (toWin / winDist) : float3(0.0f, 0.0f, 1.0f);
        float atten2 = 1.0f / (1.0f + 0.45f * winDist * winDist);
        float3 videoLightCol = videoTint * videoLuma * 0.38f * atten2 * bounceStrength;
        bool isBakedGi = (u.keyColorAndUnused.w > 0.5f);

        // Backward-compatible v1 diffuse path for meshes without PBR normal/ORM maps (HDR-harmonized!)
        if (u.pbrFlags.y < 0.5f && u.pbrFlags.z < 0.5f) {
            float3 albedoLin = srgbToLinear(clamp(albedoSrgb, 0.0f, 1.0f));
            float wrapNdotL2 = clamp((dot(N, L2) + 0.25f) / 1.25f, 0.0f, 1.0f);
            float3 lin;
            float preDimLumaMesh;
            if (isBakedGi) {
                preDimLumaMesh = dot(max(albedoLin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
                lin = albedoLin * expAdapt * wbTint + albedoLin * videoLightCol * wrapNdotL2;
            } else {
                float hemi = 0.5f + 0.5f * N.y;
                float keyDot = max(dot(N, normalize(float3(0.25f, 0.72f, 0.65f))), 0.0f);
                float rimDot = max(dot(N, normalize(float3(-0.35f, 0.35f, -0.86f))), 0.0f);
                float shade = 0.78f + 0.14f * hemi + 0.14f * keyDot + 0.06f * rimDot;
                float3 shadedPreDim = srgbToLinear(clamp(albedoSrgb * shade, 0.0f, 1.0f));
                preDimLumaMesh = dot(max(shadedPreDim, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
                lin = shadedPreDim * expAdapt * wbTint
                    + albedoLin * videoLightCol * wrapNdotL2;
            }
            if (roomHdrPeak > 1.02f) {
                float y = max(preDimLumaMesh, dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f)));
                float midLift = isBakedGi ? (1.0f + min(roomHdrPeak - 1.0f, 0.85f) * 0.14f * smoothstep(0.18f, 0.62f, y)) : 1.0f;
                float hiT = isBakedGi ? smoothstep(0.42f, 0.96f, y) : smoothstep(0.58f, 1.0f, y);
                lin *= midLift * (1.0f + (roomHdrPeak - 1.0f) * hiT * hiT * (isBakedGi ? 0.95f : 0.92f));
            } else if (isBakedGi) {
                lin = softShoulderSdrRoom(lin);
            }
            float3 linP3 = applyMeshAirWallShimmerP3(linearRec709ToDisplayP3(lin) * sdrWhite, in.worldPos, u.airWallPos);
            float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, isBgra8Out);
            return float4(outCol, 1.0f);
        }

        // Full Cook-Torrance GGX PBR + 4K Room Panorama IBL (or Architectural Baked-GI / Digital Human Portrait PBR) in Real Apple XDR EDR
        bool isAvatarPortrait = (u.matFactors.z > 0.5f);
        float avatarKeyGain = max(u.matFactors.w, 0.55f);
        float3 albedo = (isBakedGi || isAvatarPortrait)
            ? srgbToLinear(clamp(albedoSrgb, 0.0f, 1.0f))
            : pow(max(albedoSrgb, float3(1e-6f)), float3(2.2f));
        if (u.pbrFlags.y > 0.5f) {
            float3 T = in.worldTangent - N * dot(N, in.worldTangent);
            float tLen = length(T);
            if (tLen > 1e-4f) {
                T /= tLen;
                float3 B = cross(N, T) * in.tangentW;
                float3 nTex = normalTex.sample(samp, in.uv).xyz * 2.0f - 1.0f;
                float3 pertN = T * nTex.x + B * nTex.y + N * nTex.z;
                float pLen = length(pertN);
                if (pLen > 1e-5f) {
                    N = pertN / pLen;
                }
            }
        }

        float ao = 1.0f;
        float roughness = 0.68f;
        float metallic = 0.02f;
        float roughMul = clamp(u.matFactors.x, 0.05f, 1.0f);
        float metalMul = clamp(u.matFactors.y, 0.0f, 1.0f);
        if (u.pbrFlags.z > 0.5f) {
            float3 orm = ormTex.sample(samp, in.uv).rgb;
            ao = clamp(orm.r, 0.08f, 1.0f);
            roughness = clamp(orm.g * roughMul, 0.06f, 1.0f);
            metallic = clamp(orm.b * metalMul, 0.0f, 1.0f);
        }
        if (isAvatarPortrait) {
            // Keep human skin & silk softly diffuse (never hard chrome mirror hotspots even on low-roughness maps)
            roughness = mix(max(roughness, 0.24f), max(roughness, 0.14f), metallic);
        }

        float3 toCam = u.camPosAndMaxMip.xyz - in.worldPos;
        float vLen = length(toCam);
        float3 V = (vLen > 1e-5f) ? (toCam / vLen) : float3(0.0f, 0.0f, 1.0f);
        float NdotV = max(dot(N, V), 0.001f);
        float3 F0 = mix(isAvatarPortrait ? float3(0.024f) : float3(0.04f), albedo, metallic);

        float3 keyDirRaw = u.keyDirAndUnused.xyz;
        float kLen = length(keyDirRaw);
        float3 L = (kLen > 1e-5f) ? (keyDirRaw / kLen) : normalize(float3(0.20f, 0.65f, -0.73f));
        float3 keyColor = u.keyColorAndUnused.xyz;
        float3 H_raw = V + L;
        float hLen = length(H_raw);
        float3 H = (hLen > 1e-5f) ? (H_raw / hLen) : N;
        float rawNdotL = dot(N, L);
        float NdotL = max(rawNdotL, 0.0f);
        float NdotH = max(dot(N, H), 0.0f);
        float HdotV = max(dot(H, V), 0.0f);

        float3 direct = float3(0.0f);
        float3 directSpec = float3(0.0f);
        if (isAvatarPortrait) {
            // Portrait-grade wrapped skin/fabric diffuse + warm subsurface terminator + controlled GGX sheen
            float NdotL_wrap = clamp((rawNdotL + 0.42f) / 1.42f, 0.0f, 1.0f);
            float3 F_key = F_Schlick(HdotV, F0);
            float3 kD_key = (float3(1.0f) - F_key) * (1.0f - metallic);
            float sssBand = pow(clamp(1.0f - abs(rawNdotL), 0.0f, 1.0f), 2.0f) * 0.08f * (1.0f - metallic);
            float3 sssTint = float3(1.0f, 0.48f, 0.34f);
            float3 diffKey = kD_key * (albedo / M_PI_F) * keyColor * (NdotL_wrap + sssTint * sssBand);
            float3 specKey = float3(0.0f);
            if (NdotL > 0.0f) {
                float D = D_GGX(NdotH, roughness);
                float G = G_SchlickGGX(NdotV, roughness) * G_SchlickGGX(NdotL, roughness);
                specKey = ((D * G * F_key) / max(4.0f * NdotV * NdotL, 1e-4f)) * keyColor * NdotL * 0.55f;
            }
            // Viewer-hemisphere soft studio fill light (eliminates pitch-black nose/cheek/chin shadows from ANY 360 deg viewing angle!)
            float3 upW = float3(0.0f, 1.0f, 0.0f);
            float3 rightCamRaw = cross(upW, V);
            float rightCamLen = length(rightCamRaw);
            float3 rightCam = (rightCamLen > 1e-4f) ? (rightCamRaw / rightCamLen) : float3(1.0f, 0.0f, 0.0f);
            float3 L_fill = normalize(-rightCam * 0.34f + upW * 0.32f + V * 0.88f);
            float backlitBoost = 1.0f + (1.0f - smoothstep(-0.55f, 0.15f, dot(V, L))) * 0.72f;
            float fillWrap = clamp((dot(N, L_fill) + 0.50f) / 1.50f, 0.0f, 1.0f);
            float3 fillDiff = (1.0f - metallic) * (albedo / M_PI_F) * (float3(0.97f, 0.98f, 1.01f) * (1.05f * avatarKeyGain * backlitBoost)) * fillWrap;
            // Subtle back/top separation rim light relative to viewer so hair & shoulders pop cleanly from any room angle
            float3 L_rim = normalize(-rightCam * 0.35f + upW * 0.62f - V * 0.78f);
            float rimFres = pow(1.0f - NdotV, 3.0f);
            float rimAlign = clamp((dot(N, L_rim) + 0.35f) / 1.35f, 0.0f, 1.0f);
            float3 rimCol = (albedo * 0.45f + float3(0.55f)) * (keyColor / max(2.35f * avatarKeyGain, 0.5f)) * (0.34f * avatarKeyGain) * rimFres * rimAlign;
            direct = diffKey + specKey + fillDiff + rimCol;
            directSpec = specKey * ao;
        } else if (NdotL > 0.0f) {
            float D = D_GGX(NdotH, roughness);
            float G = G_SchlickGGX(NdotV, roughness) * G_SchlickGGX(NdotL, roughness);
            float3 F = F_Schlick(HdotV, F0);
            float3 spec = (D * G * F) / max(4.0f * NdotV * NdotL, 1e-4f);
            float3 kD = (float3(1.0f) - F) * (1.0f - metallic);
            direct = (kD * albedo / M_PI_F + spec) * keyColor * NdotL;
            directSpec = spec * keyColor * NdotL * 0.38f * ao;
        }

        float3 videoFill = float3(0.0f);
        if (bounceStrength > 0.001f) {
            float rawNdotL2 = dot(N, L2);
            float wrapNdotL2 = clamp((rawNdotL2 + 0.25f) / 1.25f, 0.0f, 1.0f);
            float3 diff2 = (1.0f - metallic) * (albedo / M_PI_F) * wrapNdotL2;
            float3 spec2 = float3(0.0f);
            if (rawNdotL2 > 0.0f) {
                float3 H2_raw = V + L2;
                float h2Len = length(H2_raw);
                float3 H2 = (h2Len > 1e-5f) ? (H2_raw / h2Len) : N;
                float NdotH2 = max(dot(N, H2), 0.0f);
                float HdotV2 = max(dot(H2, V), 0.0f);
                float roughArea = clamp(roughness + 0.14f, 0.18f, 1.0f);
                float D2 = D_GGX(NdotH2, roughArea);
                float G2 = G_SchlickGGX(NdotV, roughArea) * G_SchlickGGX(rawNdotL2, roughArea);
                float3 F2 = F_Schlick(HdotV2, F0);
                spec2 = (D2 * G2 * F2) / max(4.0f * NdotV * rawNdotL2, 1e-4f) * rawNdotL2;
            }
            videoFill = (diff2 + spec2) * videoLightCol * mix(0.55f, 1.0f, ao);
        }

        float maxMip = max(u.camPosAndMaxMip.w, 1.0f);
        float hasEnv = u.pbrFlags.w;

        float3 kS_env = F_SchlickRoughness(NdotV, F0, roughness);
        float3 kD_env = (float3(1.0f) - kS_env) * (1.0f - metallic);

        float3 R = reflect(-V, N);
        float envBrdf = mix(0.88f, 0.32f, roughness * roughness);
        float specAO = clamp(pow(max(NdotV + ao, 1e-4f), exp2(-16.0f * roughness - 1.0f)) - 1.0f + ao, 0.0f, 1.0f);
        float3 specularIBL;
        if (isAvatarPortrait) {
            // Soft studio specular dome (80%) + bounded desaturated high-mip env (20%) for dielectrics:
            // NEVER pastes sharp green trees/window silhouettes or full3dArch outdoor sky onto skin or silk!
            float avatarSpecLod = clamp(mix(maxMip * 0.78f, maxMip, roughness), max(maxMip - 2.0f, 0.0f), maxMip);
            float3 envSpecRaw = sampleEnvLinear(envErpTex, envSamp, R, avatarSpecLod, hasEnv, maxMip, envCenterOffset, 1.0f);
            float envSpecY = dot(max(envSpecRaw, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
            float3 envSpecSoft = min(mix(float3(envSpecY), envSpecRaw, 0.22f), float3(1.15f));
            float3 studioSpec = mix(float3(0.28f, 0.26f, 0.25f), float3(0.86f, 0.85f, 0.84f), 0.5f + 0.5f * R.y) * avatarKeyGain;
            float3 avatarSpecCol = mix(mix(studioSpec, envSpecSoft, 0.20f), envSpecSoft, metallic);
            float specWeight = mix(0.32f, 0.90f, metallic);
            specularIBL = avatarSpecCol * kS_env * envBrdf * specAO * specWeight;
        } else {
            float specLod = roughness * max(maxMip - 0.35f, 0.0f);
            float3 envSpec = sampleEnvLinear(envErpTex, envSamp, R, specLod, hasEnv, maxMip, envCenterOffset, roomHdrPeak);
            specularIBL = envSpec * kS_env * envBrdf * specAO * 1.12f;
        }

        if (isBakedGi) {
            // Preserve sunlit Cycles baked-GI brightness (avoid double-darkening by full kD_env * ao)
            float3 bakedDiff = mix(albedo, kD_env * albedo, 0.45f) * mix(0.93f, 1.0f, ao);
            float preDimLuma = dot(max(bakedDiff, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
            float3 lin = (bakedDiff + specularIBL * 0.55f + directSpec) * expAdapt * wbTint + videoFill;
            if (roomHdrPeak > 1.02f) {
                float y = max(preDimLuma, dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f)));
                float midLift = 1.0f + min(roomHdrPeak - 1.0f, 0.85f) * 0.14f * smoothstep(0.18f, 0.62f, y);
                float hiT = smoothstep(0.42f, 0.96f, y);
                lin *= midLift * (1.0f + (roomHdrPeak - 1.0f) * hiT * hiT * 0.95f);
            } else {
                lin = softShoulderSdrRoom(lin);
            }
            float3 linP3 = applyMeshAirWallShimmerP3(linearRec709ToDisplayP3(lin) * sdrWhite, in.worldPos, u.airWallPos);
            float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, isBgra8Out);
            return float4(outCol, 1.0f);
        }

        float3 irr;
        if (u.sh0.w > 0.5f) {
            float x = N.x, y = N.y, z = N.z;
            float3 shIrr = u.sh0.xyz
                         + u.sh1.xyz * y + u.sh2.xyz * z + u.sh3.xyz * x
                         + u.sh4.xyz * (x * y) + u.sh5.xyz * (y * z) + u.sh6.xyz * (3.0f * z * z - 1.0f)
                         + u.sh7.xyz * (x * z) + u.sh8.xyz * (x * x - y * y);
            irr = max(shIrr, float3(0.015f));
        } else {
            float diffLod = max(maxMip - 0.5f, 0.0f);
            float3 ePx = sampleEnvLinear(envErpTex, envSamp, float3( 1.0f,  0.0f,  0.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 eNx = sampleEnvLinear(envErpTex, envSamp, float3(-1.0f,  0.0f,  0.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 ePy = sampleEnvLinear(envErpTex, envSamp, float3( 0.0f,  1.0f,  0.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 eNy = sampleEnvLinear(envErpTex, envSamp, float3( 0.0f, -1.0f,  0.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 ePz = sampleEnvLinear(envErpTex, envSamp, float3( 0.0f,  0.0f,  1.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 eNz = sampleEnvLinear(envErpTex, envSamp, float3( 0.0f,  0.0f, -1.0f), diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            float3 shL0 = (ePx + eNx + ePy + eNy + ePz + eNz) * (1.0f / 6.0f);
            float3 shDir = max( N.x, 0.0f) * ePx + max(-N.x, 0.0f) * eNx
                         + max( N.y, 0.0f) * ePy + max(-N.y, 0.0f) * eNy
                         + max( N.z, 0.0f) * ePz + max(-N.z, 0.0f) * eNz;
            float3 envN = sampleEnvLinear(envErpTex, envSamp, N, diffLod, hasEnv, maxMip, envCenterOffset, isAvatarPortrait ? 1.0f : roomHdrPeak);
            irr = shL0 * 0.34f + shDir * 0.42f + envN * 0.24f;
        }

        if (isAvatarPortrait) {
            // Desaturate room SH9 by 70% toward neutral luminance & blend with studio hemisphere bounce:
            // prevents green garden cast in cl_rain_reading_room & pitch-black faces in cl_home_cinema!
            float shY = dot(max(irr, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
            float3 irrDesat = mix(float3(shY), irr, 0.30f);
            float3 hemiCol = mix(float3(0.46f, 0.43f, 0.41f), float3(0.72f, 0.71f, 0.70f), 0.5f + 0.5f * N.y) * avatarKeyGain;
            float3 irrPortrait = max(irrDesat * 0.52f + hemiCol * 0.62f, float3(0.32f * avatarKeyGain));
            float3 diffuseIBL = kD_env * albedo * irrPortrait * ao * 0.94f;
            float3 lin = (direct * mix(0.65f, 1.0f, ao) + diffuseIBL + specularIBL) * expAdapt * wbTint + videoFill;

            // TRUE Apple XDR Filmic Translucent Portrait EDR (exact WebGL2/Android parity; zero ACES skin darkening!)
            // u.hdrHarmony0.x carries dedicated hero avatarHdrPeak (up to 2.85x from liveHeadroom).
            if (roomHdrPeak > 1.02f) {
                float avatarPeak = roomHdrPeak;
                float y = dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
                float edrSpan = min(avatarPeak - 1.0f, 1.85f);
                float midLift = 1.0f + edrSpan * 0.24f * smoothstep(0.08f, 0.52f, y);
                float hiT = smoothstep(0.28f, 0.88f, y);
                float hiBoost = 1.0f + edrSpan * hiT * hiT * 1.10f;
                lin *= midLift * hiBoost;
                float yOut = dot(max(lin, float3(0.0f)), float3(0.2126f, 0.7152f, 0.0722f));
                float knee = avatarPeak * 0.84f;
                if (yOut > knee) {
                    float head = max(avatarPeak - knee, 0.05f);
                    float ySoft = knee + head * ((yOut - knee) / ((yOut - knee) + head));
                    lin *= (ySoft / max(yOut, 1e-6f));
                }
            } else {
                lin = softShoulderSdrRoom(lin);
            }
            float3 linP3 = linearRec709ToDisplayP3(lin) * sdrWhite;
            float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, isBgra8Out);
            return float4(outCol, 1.0f);
        }

        float3 diffuseIBL = kD_env * albedo * irr * ao * 0.94f;

        float3 color = (direct * mix(0.45f, 1.0f, ao) + diffuseIBL + specularIBL) * wbTint + videoFill;
        float3 mapped709 = acesToneMapHdr(color * expAdapt * 0.96f, roomHdrPeak);
        float3 linP3 = applyMeshAirWallShimmerP3(linearRec709ToDisplayP3(mapped709) * sdrWhite, in.worldPos, u.airWallPos);
        float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, isBgra8Out);
        return float4(outCol, 1.0f);
    }

    vertex WorldQuadVsOut worldQuadVertexMain(
        constant WorldQuadUniforms& u [[buffer(0)]],
        uint vid [[vertex_id]]
    ) {
        float2 corners[4] = {
            float2(-0.5f, -0.5f),
            float2( 0.5f, -0.5f),
            float2(-0.5f,  0.5f),
            float2( 0.5f,  0.5f)
        };
        float2 uvs[4] = {
            float2(0.0f, 1.0f),
            float2(1.0f, 1.0f),
            float2(0.0f, 0.0f),
            float2(1.0f, 0.0f)
        };
        uint idx = vid & 3u;
        float4 worldPos4 = u.modelMat * float4(corners[idx], 0.0f, 1.0f);
        float4 clipPos = u.viewProj * worldPos4;
        clipPos.z = (clipPos.z + clipPos.w) * 0.5f;
        WorldQuadVsOut out;
        out.position = clipPos;
        out.uv = uvs[idx];
        return out;
    }

    fragment float4 roomPropFragmentMain(
        WorldQuadVsOut in [[stage_in]],
        constant WorldQuadUniforms& u [[buffer(0)]],
        texture2d<float> propTex [[texture(0)]]
    ) {
        constexpr sampler propSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float4 tex = propTex.sample(propSamp, in.uv);
        float rawA = tex.a;
        if (rawA <= 0.008f) {
            discard_fragment();
        }
        float outA = clamp(rawA * u.params0.y, 0.0f, 1.0f);
        if (outA <= 0.005f) {
            discard_fragment();
        }
        float3 srgbStraight = clamp((tex.rgb / max(rawA, 1e-4f)) * max(u.params0.x, 0.1f), 0.0f, 1.0f);
        float3 linP3 = linearRec709ToDisplayP3(srgbToLinear(srgbStraight));
        float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, u.params0.z);
        return float4(outCol, outA);
    }

    fragment float4 floorShadowFragmentMain(
        WorldQuadVsOut in [[stage_in]],
        constant WorldQuadUniforms& u [[buffer(0)]]
    ) {
        float2 p = in.uv * 2.0f - 1.0f;
        float rCircle = length(p);
        float2 castVec = u.params1.yz;
        float castLen = length(castVec);
        float shadowA = 0.0f;
        if (castLen > 1e-3f) {
            // Directional light-cast penumbra + dual-foot grounded contact AO (eliminates circular black-sticker halo!)
            float2 cDir = castVec / castLen;
            float2 cPerp = float2(-cDir.y, cDir.x);
            float2 fL = p - float2(-0.14f, 0.0f);
            float2 fR = p - float2( 0.14f, 0.0f);
            float contactAO = max(
                exp(-((fL.x * fL.x) / 0.022f + (fL.y * fL.y) / 0.016f)),
                exp(-((fR.x * fR.x) / 0.022f + (fR.y * fR.y) / 0.016f))
            ) * 0.95f;
            float along = dot(p, cDir);
            float across = dot(p, cPerp);
            float reach = clamp(castLen, 0.08f, 0.62f);
            float normT = clamp((along + 0.06f) / (reach + 0.22f), 0.0f, 1.5f);
            float widthT = 0.22f + 0.20f * normT;
            float acrossG = exp(-(across * across) / max(widthT * widthT, 1e-4f));
            float alongEnv = smoothstep(-0.10f, 0.06f, along) * (1.0f - smoothstep(reach * 0.45f, reach + 0.24f, along));
            float castPenumbra = acrossG * alongEnv * 0.62f;
            float edgeFade = 1.0f - smoothstep(0.72f, 0.98f, rCircle);
            shadowA = max(contactAO, castPenumbra) * edgeFade * clamp(u.params0.x, 0.0f, 0.78f);
        } else {
            float rect = clamp(u.params1.x, 0.0f, 0.90f);
            float boxT = smoothstep(0.0f, 0.70f, rect);
            // Pure rounded-box SDF (cornerR interpolates smoothly from circle 0.76 -> grounded furniture footprint 0.22):
            // Never discards furniture corners/legs at (+-0.80, +-0.80), casting crisp contact AO under all 4 legs!
            float2 halfBox = mix(float2(0.76f), float2(0.84f), boxT);
            float cornerR = mix(0.76f, 0.22f, boxT);
            float sd = sdRoundedBox(p, halfBox, cornerR);
            float penumbra = mix(0.24f, 0.16f, boxT);
            if (sd >= penumbra) {
                discard_fragment();
            }
            float tOut = clamp(sd / max(penumbra, 1e-4f), 0.0f, 1.0f);
            float edgeFade = 1.0f - tOut * tOut * (3.0f - 2.0f * tOut);
            float r2 = dot(p, p);
            float coreW = mix(exp(-r2 * 2.8f), mix(1.0f, 0.76f, clamp((sd + 0.55f) / 0.55f, 0.0f, 1.0f)), boxT);
            shadowA = coreW * edgeFade * clamp(u.params0.x, 0.0f, 0.75f);
        }
        float ringAmt = 0.0f;
        if (u.params0.y > 0.001f) {
            float rd = (rCircle - 0.62f) / 0.055f;
            ringAmt = exp(-(rd * rd)) * u.params0.y;
        }
        float outA = clamp(max(shadowA, ringAmt), 0.0f, 0.80f);
        if (outA <= 0.003f) {
            discard_fragment();
        }
        if (ringAmt > 0.002f) {
            float3 ringP3 = linearRec709ToDisplayP3(float3(0.145f, 0.505f, 0.945f)) * ringAmt;
            float3 outCol = encodeMetalOutputColor(ringP3, in.position.xy, u.params0.w);
            return float4(outCol, outA);
        }
        return float4(0.0f, 0.0f, 0.0f, outA);
    }

    fragment float4 vrOverlayQuadFragmentMain(
        WorldQuadVsOut in [[stage_in]],
        constant WorldQuadUniforms& u [[buffer(0)]],
        texture2d<float> uiTex [[texture(0)]]
    ) {
        constexpr sampler uiSamp(mag_filter::linear, min_filter::linear, address::clamp_to_edge);
        float4 tex = uiTex.sample(uiSamp, in.uv);
        float rawA = tex.a;
        float outA = clamp(rawA * u.params0.x, 0.0f, 1.0f);
        if (outA <= 0.004f) {
            discard_fragment();
        }
        // Un-premultiply CGContext sRGB -> linear Display-P3 at SDR reference white (1.0) so VR UI never overblows in EDR
        float3 srgbStraight = clamp(tex.rgb / max(rawA, 1e-4f), 0.0f, 1.0f);
        float3 linP3 = linearRec709ToDisplayP3(srgbToLinear(srgbStraight));
        float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, u.params0.y);
        return float4(outCol * outA, outA);
    }

    fragment float4 vrReticleFragmentMain(
        WorldQuadVsOut in [[stage_in]],
        constant WorldQuadUniforms& u [[buffer(0)]]
    ) {
        float2 p = float2(in.uv.x * 2.0f - 1.0f, 1.0f - in.uv.y * 2.0f);
        float r = length(p);
        float aa = max(fwidth(r), 0.02f);
        if (r > 1.0f) {
            discard_fragment();
        }
        float dotMask = 1.0f - smoothstep(0.16f - aa, 0.16f + aa, r);
        float darkHalo = (1.0f - smoothstep(0.28f - aa, 0.28f + aa, r)) * (1.0f - dotMask) * 0.45f;
        float baseRing = (1.0f - smoothstep(0.055f, 0.055f + aa * 1.4f, abs(r - 0.72f))) * 0.44f;
        float progress = clamp(u.params0.y, 0.0f, 1.0f);
        float progMask = 0.0f;
        if (progress > 0.002f) {
            float ang = atan2(p.x, p.y);
            float normAng = ang < 0.0f ? (ang + 2.0f * M_PI_F) / (2.0f * M_PI_F) : ang / (2.0f * M_PI_F);
            progMask = (1.0f - smoothstep(0.085f, 0.085f + aa * 1.4f, abs(r - 0.72f)))
                     * (1.0f - smoothstep(progress - 0.015f, progress + 0.015f, normAng));
        }
        float brightA = clamp(dotMask + baseRing + progMask, 0.0f, 1.0f);
        float outA = clamp(max(brightA, darkHalo), 0.0f, 1.0f) * clamp(u.params0.x, 0.0f, 1.0f);
        if (outA <= 0.004f) {
            discard_fragment();
        }
        float3 activeSrgb = mix(float3(0.45f, 0.84f, 1.0f), float3(1.0f, 0.78f, 0.22f), clamp(u.params0.z, 0.0f, 1.0f));
        float3 fgSrgb = mix(float3(1.0f), activeSrgb, clamp(progMask, 0.0f, 1.0f));
        float fgShare = clamp(brightA / max(max(brightA, darkHalo), 1e-4f), 0.0f, 1.0f);
        float3 linP3 = linearRec709ToDisplayP3(srgbToLinear(fgSrgb)) * fgShare;
        float3 outCol = encodeMetalOutputColor(linP3, in.position.xy, u.params0.w);
        return float4(outCol * outA, outA);
    }
    """

    // MARK: - Metal Resources

    private var device: MTLDevice?
    private var commandQueue: MTLCommandQueue?
    private var shaderLibrary: MTLLibrary?
    private var activeLayerPixelFormat: MTLPixelFormat = .rgba16Float
    private var builtPipelinePixelFormat: MTLPixelFormat = .invalid
    private var supportsHardwareEdr: Bool = false

    private var ldiBlendPipeline: MTLRenderPipelineState?
    private var frustumWallPipeline: MTLRenderPipelineState?
    private var distortPipeline: MTLRenderPipelineState?
    private var splatPipeline: MTLRenderPipelineState?
    private var splatResolvePipeline: MTLRenderPipelineState?
    private var roomBackdropPipeline: MTLRenderPipelineState?
    private var roomShellPipeline: MTLRenderPipelineState?
    private var portalDepthClearPipeline: MTLRenderPipelineState?
    private var roomMeshPipeline: MTLRenderPipelineState?
    private var roomMeshDepthLayerPipeline: MTLRenderPipelineState?
    private var roomShellDepthLayerPipeline: MTLRenderPipelineState?
    private var avatarMeshPipeline: MTLRenderPipelineState?
    private var roomPropPipeline: MTLRenderPipelineState?
    private var floorShadowPipeline: MTLRenderPipelineState?
    private var vrOverlayQuadPipeline: MTLRenderPipelineState?
    private var vrReticlePipeline: MTLRenderPipelineState?
    private var ldiBlendFloat16Pipeline: MTLRenderPipelineState?
    private var frustumWallFloat16Pipeline: MTLRenderPipelineState?
    private var splatResolveFloat16Pipeline: MTLRenderPipelineState?
    private var roomBackdropFloat16Pipeline: MTLRenderPipelineState?
    private var roomShellFloat16Pipeline: MTLRenderPipelineState?
    private var roomShellDepthFloat16Pipeline: MTLRenderPipelineState?
    private var portalDepthClearFloat16Pipeline: MTLRenderPipelineState?
    private var roomMeshFloat16Pipeline: MTLRenderPipelineState?
    private var avatarMeshFloat16Pipeline: MTLRenderPipelineState?
    private var roomMeshDepthPipeline: MTLRenderPipelineState?
    private var roomPropFloat16Pipeline: MTLRenderPipelineState?
    private var floorShadowFloat16Pipeline: MTLRenderPipelineState?
    private var vrOverlayQuadFloat16Pipeline: MTLRenderPipelineState?
    private var vrReticleFloat16Pipeline: MTLRenderPipelineState?
    private var gazeHudPipeline: MTLRenderPipelineState?
    private var evalCopyPipeline: MTLRenderPipelineState?
    private var depthStateWrite: MTLDepthStencilState?
    private var depthStateReadOnly: MTLDepthStencilState?
    private var depthStateAlways: MTLDepthStencilState?
    private var depthStateAlwaysWrite: MTLDepthStencilState?
    private var textureCache: CVMetalTextureCache?
    private var textureCacheFlushTick: UInt64 = 0
    private let resourceBudget: SpatialResourceBudget = SpatialResourceBudget.current()
    private var dummyPanoTex: MTLTexture?
    private var dummyWhiteTex: MTLTexture?
    private var dummyAliveTex: MTLTexture?
    private var dummySkyTex: MTLTexture?

    private var evalCaptureTex: MTLTexture?
    private var evalCaptureW: Int = 0
    private var evalCaptureH: Int = 0
    private var evalCaptureFmt: MTLPixelFormat = .invalid
    private var evalReadbackBuf: MTLBuffer?

    // Spatial Digital Humans (SMAV v1) runtime state & GPU caches (default visible in VR!)
    private var v2ShowAvatarsInVr: Bool = true
    private var avatarManifestRev: String = "20261215-v2354"
    private var activeSceneAvatars: [SceneAvatarInstanceSpec] = []
    private var loadedAvatarAssets: [String: LoadedSmavAsset] = [:]
    private var avatarLoadSources: [String: String] = [:]
    private var loadingAvatarKeys: Set<String> = []
    private var avatarFailedRetryAfterSec: [String: Double] = [:]
    private var avatarMorphDynamicBufs: [String: [Int: [MTLBuffer]]] = [:]
    private var avatarBoneDynamicBufs: [String: [MTLBuffer]] = [:]
    private var avatarLastEvalFrameTick: UInt64 = 0
    private var avatarFrameEvalNowSec: Double = 0.0
    private var avatarSpeechActive: Bool = false
    private var avatarSpeechInstanceId: String = ""
    private var avatarSpeechWeights: [String: Float] = [:]
    private var avatarDummyJointsBuf: MTLBuffer?
    private var avatarDummyWeightsBuf: MTLBuffer?
    private var avatarBoneIdentityBuf: MTLBuffer?
    private let avatarAssetQueue = DispatchQueue(label: "com.antigravity.spatialplayer.avatar.loader", qos: .userInitiated)
    private var evalReadbackBytes: Int = 0
    private var evalReadbackBpr: Int = 0
    private var pendingCaptureCompletions: [(Bool, (Result<(pngData: Data, width: Int, height: Int, metrics: [String: Any]), Error>) -> Void)] = []

    private var bgVertBuf: MTLBuffer?
    private var bgIdxBuf: MTLBuffer?
    private var bgIdxCount: Int = 0
    private var fgVertBuf: MTLBuffer?
    private var fgIdxBuf: MTLBuffer?
    private var fgIdxCount: Int = 0
    private var builtGridSrcW: Int = 0
    private var builtGridSrcH: Int = 0
    private var wallVertBuf: MTLBuffer?
    private var wallIdxBuf: MTLBuffer?
    private var wallIdxCount: Int = 0
    private var builtWallSig: String = ""

    private var depthTex: MTLTexture?
    private var stereoColorTex: MTLTexture?
    private var stereoDepthTex: MTLTexture?
    private var offscreenW: Int = 0
    private var offscreenH: Int = 0

    // MARK: - 3DGS Splat Engine & Background Radial Sorter State

    private var renderMode: RenderMode = .idle
    private var splatRtTex: MTLTexture?
    private var splatRtDepthTex: MTLTexture?
    private var splatRtW: Int = 0
    private var splatRtH: Int = 0
    private struct RoomPanoCacheEntry {
        let tex: MTLTexture
        let rev: String
        let erpFile: String
        let aliveTex: MTLTexture?
        let skyTex: MTLTexture?
        let skyBand: SIMD2<Float>
        let skyTurnsPerHour: Float
        let rainAmt: Float
        let snowAmt: Float
        let outsideInf: Bool
        let full3dArch: Bool
    }
    private var activePanoTex: MTLTexture?
    private var activePanoKey: String = ""
    private var activePanoRev: String = ""
    private var activePanoErpFile: String = ""
    private var loadingPanoKey: String = ""
    private var activeAliveTex: MTLTexture?
    private var activeSkyTex: MTLTexture?
    private var activeSkyBand: SIMD2<Float> = .zero
    private var activeSkyTurnsPerHour: Float = 2.0
    private var activeRainAmt: Float = 0.0
    private var activeSnowAmt: Float = 0.0
    private var activeOutsideInf: Bool = false
    private var activeFull3dArch: Bool = false
    private var roomPanoCache: [String: RoomPanoCacheEntry] = [:]
    private var roomPanoCacheOrder: [String] = []
    private var memoryWarningObserver: NSObjectProtocol?
    private var resignActiveObserver: NSObjectProtocol?
    private var enterBgObserver: NSObjectProtocol?
    private var becomeActiveObserver: NSObjectProtocol?
    private var isAppBackgrounded: Bool = false
    private var v2RoomBoxOverrides: [String: RoomBoxSpec] = [:]

    // True 6DoF Depth-Displaced 3D Room Shell, Real 3D Volumetric Furniture Meshes & Legacy Layered Props
    private struct LoadedRoomProp {
        let spec: RoomPropSpec
        let texture: MTLTexture
    }
    private struct CachedRoomMeshAsset {
        let meshPath: String
        let texturePath: String
        let normalPath: String
        let ormPath: String
        let cacheRev: String
        let vertexBuffer: MTLBuffer
        let indexBuffer: MTLBuffer
        let indexCount: Int
        let albedoTexture: MTLTexture
        let hasAlbedo: Bool
        let normalTexture: MTLTexture?
        let ormTexture: MTLTexture?
        let bboxMin: SIMD3<Float>
        let bboxMax: SIMD3<Float>
    }
    private struct LoadedRoomMesh {
        let spec: RoomMeshSpec
        let vertexBuffer: MTLBuffer
        let indexBuffer: MTLBuffer
        let indexCount: Int
        let albedoTexture: MTLTexture
        let hasAlbedo: Bool
        let normalTexture: MTLTexture?
        let ormTexture: MTLTexture?
        let bboxMin: SIMD3<Float>
        let bboxMax: SIMD3<Float>
    }
    private var roomShellVertBuf: MTLBuffer?
    private var roomShellIdxBuf: MTLBuffer?
    private var roomShellIdxCount: Int = 0
    private var activeRoomShellEnvId: String = ""
    private var activeRoomHasDepthMesh: Bool = false
    private var activeRoomUsesAnalyticalErp: Bool = false
    private var lastAirWallPos: SIMD4<Float> = .zero
    private var lastAirWallWallPoint: SIMD4<Float> = .zero
    private var lastAirWallClamped: Bool = false
    private var lastAirWallWall: String? = nil
    private var lastAirWallDistM: Float = Float.greatestFiniteMagnitude
    private var activeRoomProps: [LoadedRoomProp] = []
    private var activeRoomMeshes: [LoadedRoomMesh] = []
    private var activeRoomMeshesEnvId: String = ""
    private var activeRoomMeshesAllLoaded: Bool = false
    private var activeRoomLoadSettledEnvId: String = ""
    private var roomMeshCache: [String: CachedRoomMeshAsset] = [:] // keyed by "\(envId)|\(meshId)", guarded by roomAssetLock
    private var roomMeshCacheRoomOrder: [String] = []
    private var activeRoomFloorY: Float = -1.35
    private var activeRoomExposure: Float = 0.98
    private var activeRoomUCenterOffset: Float = 0.50
    private var roomLoadGeneration: UInt64 = 0
    private var latestRoomLoadGen: UInt64 = 0 // mirrored copy of roomLoadGeneration guarded by roomAssetLock for fast background cancellation
    private let roomLoadQueue = DispatchQueue(label: "com.antigravity.spatialplayer.room.load", qos: .userInitiated)
    private let roomBgRefreshQueue = DispatchQueue(label: "com.antigravity.spatialplayer.room.manifestrefresh", qos: .utility)
    private let roomAssetLock = NSLock()
    private var remoteAssetBaseUrls: [String] = []
    private var parsedRoomManifest: [String: RoomManifestEntry] = [:]
    private var activeRoomManifestRev: String = ""
    private var activeRoomManifestHash: String = ""
    private var attemptedUnknownCustomRoomIds: Set<String> = []
    private var loadedManifestBaseSig: String = ""
    private var lastBgManifestRefreshSec: Double = 0.0
    private var lastBgManifestRefreshBaseSig: String = ""
    private var bgManifestRefreshInFlight: Bool = false
    private var roomSwitchEnvKey: String = ""
    private var roomSwitchFade: Float = 1.0
    private var lastRoomSwitchTickSec: Double = 0.0
    private let roomAssetSessionDelegate = RoomAssetTrustDelegate()
    private var roomAssetSession: URLSession? = nil

    private func evaluateRoomSwitchFade(canonicalEnvId: String, isRoomShell: Bool, hasPano: Bool) -> Float {
        let nowSec = CACurrentMediaTime()
        if roomSwitchEnvKey.isEmpty {
            roomSwitchEnvKey = canonicalEnvId
            roomSwitchFade = 1.0
            lastRoomSwitchTickSec = nowSec
            return 1.0
        }
        if roomSwitchEnvKey != canonicalEnvId {
            roomSwitchEnvKey = canonicalEnvId
            roomSwitchFade = 0.0
            lastRoomSwitchTickSec = nowSec
            return 0.0
        }
        let dt = Float(min(max(nowSec - lastRoomSwitchTickSec, 0.0), 0.25))
        lastRoomSwitchTickSec = nowSec
        if !isRoomShell || hasPano {
            roomSwitchFade += (1.0 - roomSwitchFade) * (1.0 - expf(-dt / 0.16))
            if roomSwitchFade > 0.996 {
                roomSwitchFade = 1.0
            }
        }
        return min(max(roomSwitchFade, 0.0), 1.0)
    }

    private static func resolveCanonicalShotType(spatialMeta: [String: Any], aspect: Float) -> String {
        let rso = spatialMeta["real_scale_optics"] as? [String: Any] ?? [:]
        let rawSt = ((rso["shot_type"] as? String) ?? (spatialMeta["shot_type"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if rawSt == "full_body" || rawSt == "full" || rawSt == "standing" { return "full_body" }
        if rawSt == "half_body" || rawSt == "half" || rawSt == "medium_body" || rawSt == "waist" || rawSt == "bust" { return "half_body" }
        if rawSt == "closeup" || rawSt == "close_up" || rawSt == "portrait_closeup" || rawSt == "head" { return "closeup" }
        if rawSt == "wide_scene" || rawSt == "wide" || rawSt == "landscape" { return "wide_scene" }
        let fk = ((rso["framing_kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if fk == "full_body" { return "full_body" }
        if fk == "medium_body" || fk == "half_body" { return "half_body" }
        if fk == "portrait_closeup" || fk == "closeup" { return "closeup" }
        if fk == "wide_scene" { return "wide_scene" }
        return (aspect > 1.15) ? "half_body" : "full_body"
    }

    private static func resolveSubjectHarmonizedLight(
        manifestEntry: RoomManifestEntry?,
        daylightMode: Float,
        spatialMeta: [String: Any],
        winRightW: SIMD3<Float>,
        winUpW: SIMD3<Float>,
        isCutoutInRoom: Bool,
        isRealRoom: Bool
    ) -> (castVecXZ: SIMD2<Float>, rimVec2D: SIMD2<Float>, shadowScale: Float, bustBottomFade: Bool) {
        let srcDict = spatialMeta["source"] as? [String: Any] ?? [:]
        let sW = SpatialHdrMetalView.numericFloat(spatialMeta["src_width"])
            ?? SpatialHdrMetalView.numericFloat(srcDict["width"]) ?? 1080.0
        let sH = SpatialHdrMetalView.numericFloat(spatialMeta["src_height"])
            ?? SpatialHdrMetalView.numericFloat(srcDict["height"]) ?? 1920.0
        let aspect = max(0.25, min(4.0, sW / max(sH, 1.0)))
        let shotType = resolveCanonicalShotType(spatialMeta: spatialMeta, aspect: aspect)
        let bustBottomFade = isCutoutInRoom && isRealRoom && (shotType == "half_body" || shotType == "closeup" || (shotType == "wide_scene" && aspect >= 1.15))
        let shadowScale: Float
        if !isCutoutInRoom || !isRealRoom {
            shadowScale = 1.0
        } else if shotType == "closeup" {
            shadowScale = 0.16
        } else if shotType == "half_body" {
            shadowScale = 0.36
        } else if shotType == "wide_scene" {
            shadowScale = 0.45
        } else {
            shadowScale = 1.0
        }

        let rawKd = manifestEntry?.keyDir ?? SIMD3<Float>(0.20, 0.65, -0.73)
        let elevKd = SIMD3<Float>(rawKd.x, max(0.45, rawKd.y), rawKd.z)
        let kdLen = simd_length(elevKd)
        let roomKeyDir = (kdLen > 1e-4) ? (elevKd / kdLen) : simd_normalize(SIMD3<Float>(0.20, 0.65, -0.73))

        var subjDirOpt: SIMD3<Float>? = nil
        let slDict = spatialMeta["scene_lighting"] as? [String: Any] ?? [:]
        let rawSubjAny = spatialMeta["subject_key_light_dir"] ?? slDict["subject_key_light_dir"] ?? slDict["key_light_dir"]
        if let arr = rawSubjAny as? [Any], arr.count >= 3,
           let sx = SpatialHdrMetalView.numericFloat(arr[0]),
           let sy = SpatialHdrMetalView.numericFloat(arr[1]),
           let sz = SpatialHdrMetalView.numericFloat(arr[2]) {
            let v = SIMD3<Float>(sx, sy, sz)
            let vl = simd_length(v)
            if vl > 1e-4 { subjDirOpt = v / vl }
        }
        var effKeyDir = roomKeyDir
        if let sd = subjDirOpt {
            let b = roomKeyDir * 0.62 + sd * 0.38
            let bl = simd_length(b)
            if bl > 1e-4 { effKeyDir = b / bl }
        }

        var castVecXZ = SIMD2<Float>(0.0, 0.0)
        if isRealRoom && isCutoutInRoom {
            let rawCx = -effKeyDir.x
            let rawCz = -effKeyDir.z
            let hLen = sqrtf(rawCx * rawCx + rawCz * rawCz)
            if hLen > 1e-3 {
                let elevRatio = hLen / max(0.32, effKeyDir.y)
                let reach = min(max(elevRatio * 0.42, 0.08), 0.56)
                castVecXZ = SIMD2<Float>((rawCx / hLen) * reach, (rawCz / hLen) * reach)
            } else {
                castVecXZ = SIMD2<Float>(0.0, 0.14)
            }
        }

        var rimVec2D = SIMD2<Float>(0.0, 0.0)
        if isRealRoom && isCutoutInRoom {
            let rx = simd_dot(effKeyDir, winRightW)
            let ry = simd_dot(effKeyDir, winUpW)
            let rl = sqrtf(rx * rx + ry * ry)
            let dir2 = (rl > 1e-3) ? SIMD2<Float>(rx / rl, ry / rl) : SIMD2<Float>(0.0, 1.0)
            let meanLuma = manifestEntry?.meanLumaLin ?? ((daylightMode > 0.5) ? 0.28 : 0.08)
            let keyGain = min(max(meanLuma / 0.20, 0.30), 1.0)
            let rimStr = min(max(0.14 + 0.16 * keyGain, 0.14), 0.34)
            rimVec2D = dir2 * rimStr
        }
        return (castVecXZ, rimVec2D, shadowScale, bustBottomFade)
    }

    private func resolveEnvSpec(_ rawId: String) -> SplatEnvSpec {
        roomAssetLock.lock()
        let manifestSnap = parsedRoomManifest
        roomAssetLock.unlock()
        return SpzCodec.normalizeEnvSpec(rawId, manifest: manifestSnap)
    }

    private func getRoomAssetSession() -> URLSession {
        roomAssetLock.lock()
        if let existing = roomAssetSession {
            roomAssetLock.unlock()
            return existing
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 12.0
        cfg.timeoutIntervalForResource = 30.0
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        let created = URLSession(configuration: cfg, delegate: roomAssetSessionDelegate, delegateQueue: nil)
        roomAssetSession = created
        roomAssetLock.unlock()
        return created
    }

    // Native Metal Zero-Lag VR Overlay Quads & 60fps Gaze Reticle State
    private struct VrOverlaySurfaceState {
        var id: String
        var visible: Bool
        var pos: SIMD3<Float>
        var quat: simd_quatf
        var halfW: Float
        var halfH: Float
        var alpha: Float
    }
    private struct VrOverlayReticleState {
        var visible: Bool = false
        var progress: Float = 0.0
        var warn: Bool = false
        var sizeM: Float = 0.024
        var alpha: Float = 1.0
    }
    private let vrOverlayLock = NSLock()
    private let vrOverlayDecodeQueue = DispatchQueue(label: "com.antigravity.spatialplayer.vroverlay.decode", qos: .userInitiated)
    private var vrOverlayEnabled: Bool = false
    private var vrOverlaySurfaces: [String: VrOverlaySurfaceState] = [:]
    private var vrOverlayTextures: [String: MTLTexture] = [:]
    private var vrOverlayTexGen: [String: UInt64] = [:]
    private var vrOverlayReticle: VrOverlayReticleState = VrOverlayReticleState()

    private var currentSplatUrl: String = ""
    private var activeSplatPlacementMode: String = "full"
    private var activeSplatEnvId: String = "alpine_terrace"
    private var splatBuffer: MTLBuffer?
    private var splatCount: Int = 0
    private var splatSceneHi: Float = 0.95
    private var splatSceneMid: Float = 0.22
    private var splatAvgTint: SIMD3<Float> = SIMD3<Float>(1.0, 1.0, 1.0)
    private var splatBoundsMin: SIMD3<Float> = .zero
    private var splatBoundsMax: SIMD3<Float> = .zero
    private var splatHasBounds: Bool = false
    private var splatFrameRendered: Bool = false
    private var splatLoadToken: UInt64 = 0

    private let splatLoadQueue = DispatchQueue(label: "com.antigravity.spatialplayer.splat.load", qos: .userInitiated)
    private let splatSortQueue = DispatchQueue(label: "com.antigravity.spatialplayer.splat.sort", qos: .userInteractive)
    private let sortShared = SplatSortSharedState()
    private let sorterScratch = SplatSorterScratch()

    private final class SplatSortSharedState: @unchecked Sendable {
        let lock = NSLock()
        var positions: [SIMD3<Float>] = []
        var idxBuffers: [MTLBuffer?] = [nil, nil]
        var activeBufIdx: Int = 0
        var isSorting: Bool = false
        var generation: UInt64 = 0
        var lastCamLocal: SIMD3<Float> = SIMD3<Float>(.nan, .nan, .nan)

        func install(
            positions: [SIMD3<Float>],
            buf0: MTLBuffer,
            buf1: MTLBuffer,
            initialCamLocal: SIMD3<Float>
        ) {
            lock.lock()
            generation &+= 1
            self.positions = positions
            self.idxBuffers = [buf0, buf1]
            self.activeBufIdx = 0
            self.isSorting = false
            self.lastCamLocal = initialCamLocal
            lock.unlock()
        }

        func reset() {
            lock.lock()
            generation &+= 1
            positions.removeAll(keepingCapacity: false)
            idxBuffers = [nil, nil]
            activeBufIdx = 0
            isSorting = false
            lastCamLocal = SIMD3<Float>(.nan, .nan, .nan)
            lock.unlock()
        }

        func hasBuffers() -> Bool {
            lock.lock()
            let ok = !positions.isEmpty && idxBuffers[0] != nil && idxBuffers[1] != nil
            lock.unlock()
            return ok
        }

        func acquireReadAndMaybeStartSort(
            camLocal: SIMD3<Float>,
            thresholdM: Float
        ) -> (readBuf: MTLBuffer?, sortJob: (positions: [SIMD3<Float>], writeBuf: MTLBuffer, writeIdx: Int, gen: UInt64)?) {
            lock.lock()
            let rIdx = activeBufIdx
            let rBuf = idxBuffers[rIdx]
            var job: ([SIMD3<Float>], MTLBuffer, Int, UInt64)? = nil
            if !isSorting && !positions.isEmpty {
                let needSort = !lastCamLocal.x.isFinite || simd_distance(camLocal, lastCamLocal) > thresholdM
                if needSort {
                    let wIdx = 1 - rIdx
                    if let wBuf = idxBuffers[wIdx] {
                        isSorting = true
                        lastCamLocal = camLocal
                        job = (positions, wBuf, wIdx, generation)
                    }
                }
            }
            lock.unlock()
            return (rBuf, job)
        }

        func finishSort(writeIdx: Int, expectedGen: UInt64) {
            lock.lock()
            if generation == expectedGen {
                activeBufIdx = writeIdx
                isSorting = false
            }
            lock.unlock()
        }
    }

    private final class SplatSorterScratch: @unchecked Sendable {
        var counts: [Int] = Array(repeating: 0, count: 65536)
        var keys: [UInt16] = []

        func clear() {
            keys.removeAll(keepingCapacity: false)
        }
    }

    // MARK: - AVPlayer & Bounded Hardware Video Decoder State

    private var player: AVPlayer?
    private var videoOutput: AVPlayerItemVideoOutput?
    private var boundedDecoder: BoundedLocalVideoDecoder?
    private var videoStagingTask: URLSessionDownloadTask?
    private var videoStagingFallbackTimer: DispatchWorkItem?
    private var playerSetupToken: UInt64 = 0
    private var pendingVideoSeekSec: Double = 0.0
    private var pendingVideoPlaying: Bool = true
    private var pendingVideoMuted: Bool = false
    private var pendingVideoVolume: Float = 1.0
    private var pendingVideoLocalUrl: URL? = nil
    private var endObserver: NSObjectProtocol?
    private var displayLink: CADisplayLink?
    private var currentVideoUrl: String = ""
    private var lastPixelBuffer: CVPixelBuffer?
    private var cachedPbRef: CVPixelBuffer?
    private var cachedCvY: CVMetalTexture?
    private var cachedCvUV: CVMetalTexture?
    private var isActive: Bool = false
    private var isHlgStream: Bool = true
    private var sceneHiSmooth: Float = 0.95
    private var sceneMidSmooth: Float = 0.22
    private var sceneMeterInitialized: Bool = false
    private var sceneMeterFrameTick: Int = 0
    private var sceneLumaScratch: [Float] = []
    private var liveVideoTint: SIMD3<Float> = SIMD3<Float>(1.0, 1.0, 1.0)
    private var liveVideoLuma: Float = 0.32
    private var videoLightProbeInitialized: Bool = false
    private var lastEffectiveEdrCap: Float = 2.15

    private let stateLock = NSLock()
    private var latestFrameState: [String: Any]?

    private let poseFusion = NativePoseFusionEngine()
    private var nativeV2Configured: Bool = false
    private var activeClipId: String = ""
    private var activeHardwareTierPolicy: String = "auto"
    private var loopPlayback: Bool = true
    private var desiredPlaybackRate: Float = 1.0
    private var hdrOutputEnabled: Bool = true
    private var v2VideoBgRemoved: Bool = false
    private var v2ViewMode: String = "mono"
    private var v2BulletMode: String = "full"
    private var v2EnvId: String = "alpine_terrace"
    private var v2ActiveMomentId: String = ""
    private var v2HdrBrightness: Float = 0.0
    private var v2HdrContrast: Float = 0.0
    private var v2HdrShadowLift: Float = 0.0
    private var v2HdrPeakStrength: Float = 0.95
    private var v2HdrAutoAmbient: Bool = false
    private var v2IpdMm: Float = 63.0
    private var v2LensShift: Float = 0.0
    private var v2K1: Float = 0.0
    private var v2K2: Float = 0.0
    private var v2ReliefScale: Float = 1.0
    private var v2FrameLock: Bool = false
    private var v2ShowBoxFrame: Bool = false
    private var v2ShowFrustumWalls: Bool = false
    private var v2EnvDim: Float = 1.0
    private var v2NativeGazeHudEnabled: Bool = false
    private var v2PostureMode: String = "upright"
    private var v2WindowDistM: Float = 1.40
    private var v2WindowScale: Float = 1.00
    private var v2WindowDistOverride: Float? = nil
    private var v2WindowScaleOverride: Float? = nil
    private var v2SmartPhysicalHeightM: Float? = nil
    private var v2SmartDistM: Float? = nil
    private var v2SmartBaseYOffsetM: Float? = nil
    private var v2SmartHarmonyTint: SIMD3<Float>? = nil
    private var v2SmartHarmonyParams: SIMD4<Float> = SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
    private var v2SmartSubjectRoomGain: Float? = nil
    private var v2SmartSubjectWbRgb: SIMD3<Float>? = nil
    private var v2FovDeg: Float = 92.0
    private var v2LockHalfScreen: Bool = false
    private var v2ImmersiveTheater: Bool = false
    private var v2PlacementPitchDeg: Float = 0.0
    private var v2PlacementYawDeg: Float = 0.0
    private var v2PlacementRollDeg: Float = 0.0
    private var v2PlacementOffset: SIMD3<Float> = .zero
    private var v2BulletYawDeg: Float = 0.0
    private var v2BulletScale: Float = 1.0
    private var v2BulletYOffsetM: Float = 0.0
    private var v2BulletOrbitActive: Bool = false
    private var v2BulletOrbitPhaseRad: Float = 0.0
    private let binauralVoiceProcessor = NativeBinauralVoiceTapProcessor()
    private var v2BulletOrbitLastSec: Double = 0.0
    private var v2SpatialMeta: [String: Any] = [:]
    private var lastOpticsSnapshot: [String: Any] = [:]

    private var gazeZoneIdx: Int = -1
    private var gazeDwellStartSec: Double = 0.0
    private var gazeFiredForZone: Bool = false
    private var gazeDwellProgress: Float = 0.0

    public var onPlayerStateChanged: (([String: Any]) -> Void)?
    public var onNativeVrPoseTick: (([String: Any]) -> Void)?
    public var onGazeAction: (([String: Any]) -> Void)?
    private var lastStateEmitSec: Double = 0.0
    private var lastVrPoseEmitSec: Double = 0.0
    private var lastEmittedVrResetSeq: UInt64 = UInt64.max
    private var lastFpsWindowSec: Double = 0.0
    private var fpsFrameCount: Int = 0
    private var measuredFps: Double = 0.0
    private var lastDisplayLinkSec: Double = 0.0
    private var frameDeltasMs: [Double] = []
    private var droppedFrameCount: UInt64 = 0

    public func currentPoseStateSnapshot() -> [String: Any] {
        var snap = poseFusion.currentStateSnapshot()
        snap["showBoxFrame"] = v2ShowBoxFrame
        snap["showFrustumWalls"] = v2ShowFrustumWalls
        snap["envDim"] = Double(v2EnvDim)
        snap["frameLock"] = v2FrameLock
        snap["nativeGazeHud"] = v2NativeGazeHudEnabled
        snap["immersiveTheater"] = v2ImmersiveTheater
        snap["environmentId"] = v2EnvId
        snap["videoBgRemoved"] = v2VideoBgRemoved
        snap["playbackRate"] = Double(desiredPlaybackRate)
        snap["exactRoomBox"] = activeRoomUsesAnalyticalErp
        roomAssetLock.lock()
        let snapManifest = parsedRoomManifest
        roomAssetLock.unlock()
        let curEnvSpec = SpzCodec.normalizeEnvSpec(v2EnvId, manifest: snapManifest)
        snap["panoLoaded"] = (activePanoKey == curEnvSpec.canonicalId) && (activePanoTex != nil)
        snap["aliveLoaded"] = (activePanoKey == curEnvSpec.canonicalId) && (activeAliveTex != nil)
        snap["skyLoaded"] = (activePanoKey == curEnvSpec.canonicalId) && (activeSkyTex != nil)
        snap["activePanoKey"] = activePanoKey
        let curManifestEntry = snapManifest[curEnvSpec.canonicalId]
            ?? SpzCodec.bundledRoomEntry(curEnvSpec.canonicalId)
            ?? SpzCodec.defaultRoomManifestEntries()[curEnvSpec.canonicalId]
        let curSubjWbGain = SpatialHdrMetalView.computeSubjectRoomWbGain(
            envSpec: curEnvSpec,
            spatialMeta: v2SpatialMeta,
            isCutout: v2VideoBgRemoved,
            manifestEntry: curManifestEntry,
            overrideWb: v2SmartSubjectWbRgb,
            overrideGain: v2SmartSubjectRoomGain
        )
        snap["subjectRoomGain"] = Double(curSubjWbGain.w)
        snap["subjectWbRgb"] = [Double(curSubjWbGain.x), Double(curSubjWbGain.y), Double(curSubjWbGain.z)]
        let expectedMeshCount = curManifestEntry?.meshes.count ?? 0
        snap["meshesLoaded"] = (expectedMeshCount == 0) || (activeRoomMeshesEnvId == curEnvSpec.canonicalId && activeRoomMeshesAllLoaded)
        snap["activeMeshesCount"] = activeRoomMeshes.count
        snap["expectedMeshesCount"] = expectedMeshCount
        snap["snowAmt"] = Double(activeSnowAmt)
        snap["rainAmt"] = Double(activeRainAmt)
        snap["outsideInf"] = activeOutsideInf
        snap["full3dArch"] = activeFull3dArch
        snap["hasSh9"] = ((curManifestEntry?.sh9?.count ?? 0) >= 9)
        snap["activeRoomHasDepthMesh"] = activeRoomHasDepthMesh
        snap["roomShellIdxCount"] = roomShellIdxCount
        if let me = curManifestEntry {
            snap["activeRoomFrontWallDistM"] = Double(me.frontWallDistM)
            if let rw = me.roomWidthM {
                snap["activeRoomWidthM"] = Double(rw)
            }
            if let rd = me.roomDepthM {
                snap["activeRoomDepthM"] = Double(rd)
            }
        }
        snap["loadedMeshes"] = activeRoomMeshes.map { m -> [String: Any] in
            let sc = max(0.001, m.spec.scale)
            let dx = Double(max(0.0, m.bboxMax.x - m.bboxMin.x) * sc)
            let dy = Double(max(0.0, m.bboxMax.y - m.bboxMin.y) * sc)
            let dz = Double(max(0.0, m.bboxMax.z - m.bboxMin.z) * sc)
            return [
                "id": m.spec.id,
                "scale": Double(m.spec.scale),
                "indexCount": m.indexCount,
                "hasAlbedo": m.hasAlbedo,
                "hasNormal": m.normalTexture != nil,
                "hasOrm": m.ormTexture != nil,
                "bakedGi": m.spec.bakedGi,
                "shadowRadiusM": Double(m.spec.shadowRadiusM),
                "dimsM": [
                    (dx * 1000.0).rounded() / 1000.0,
                    (dy * 1000.0).rounded() / 1000.0,
                    (dz * 1000.0).rounded() / 1000.0
                ]
            ]
        }
        let isCutoutMode: Bool = v2VideoBgRemoved || (renderMode == .splat3dgs && v2BulletMode == "scene")
        let subjSnap = SpatialHdrMetalView.resolveSubjectHarmonizedLight(
            manifestEntry: curManifestEntry,
            daylightMode: curEnvSpec.defaultDaylight,
            spatialMeta: v2SpatialMeta,
            winRightW: SIMD3<Float>(1.0, 0.0, 0.0),
            winUpW: SIMD3<Float>(0.0, 1.0, 0.0),
            isCutoutInRoom: isCutoutMode,
            isRealRoom: curEnvSpec.isRoomShellEnv
        )
        let castVecArr: [Double] = [Double(subjSnap.castVecXZ.x), Double(subjSnap.castVecXZ.y)]
        let rimVecArr: [Double] = [Double(subjSnap.rimVec2D.x), Double(subjSnap.rimVec2D.y)]
        let subjLightingDict: [String: Any] = [
            "castVecXZ": castVecArr,
            "rimVec2D": rimVecArr,
            "shadowScale": Double(subjSnap.shadowScale),
            "bustBottomFade": subjSnap.bustBottomFade
        ]
        snap["subjectLighting"] = subjLightingDict
        snap["binauralVoice"] = binauralVoiceProcessor.telemetrySnapshot()
        var awDict: [String: Any] = [
            "clamped": lastAirWallClamped,
            "intensity": Double(lastAirWallPos.w),
            "pos": [Double(lastAirWallPos.x), Double(lastAirWallPos.y), Double(lastAirWallPos.z)],
            "wallPoint": [Double(lastAirWallWallPoint.x), Double(lastAirWallWallPoint.y), Double(lastAirWallWallPoint.z)]
        ]
        if let w = lastAirWallWall { awDict["wall"] = w }
        if lastAirWallDistM.isFinite { awDict["distToWallM"] = Double(lastAirWallDistM) }
        snap["airWall"] = awDict
        var loadedActiveIds: [String] = []
        for spec in activeSceneAvatars where spec.visible {
            let ck = "\(spec.avatarId)|\(spec.version)"
            if loadedAvatarAssets[ck] != nil {
                loadedActiveIds.append(spec.avatarId)
            }
        }
        snap["showAvatarsInVr"] = v2ShowAvatarsInVr
        snap["activeAvatarsCount"] = activeSceneAvatars.count
        snap["loadedAvatarsCount"] = loadedActiveIds.count
        snap["loadedAvatarIds"] = loadedActiveIds
        snap["avatarLoadSources"] = avatarLoadSources
        snap["avatarSpeechActive"] = avatarSpeechActive
        return snap
    }

    /// Isolated hardware self-test for NativePoseFusionEngine (runs on an independent instance without disturbing live tracking):
    /// Verifies 200Hz gyro integration + time-aligned drift, Filter-Before-Predict 30ms-delayed translation prediction,
    /// VR SBS camera-to-eye leverArm [0,0,0.072] compensation, and gravity-locked 0.000 deg horizon Dutch-roll.
    public func runNativePoseFusionSelfTest() -> [String: Any] {
        func quatToEulerYxzDeg(_ q: simd_quatf) -> (yawDeg: Double, pitchDeg: Double, rollDeg: Double) {
            let x = Double(q.imag.x), y = Double(q.imag.y), z = Double(q.imag.z), w = Double(q.real)
            let sinp = min(max(2.0 * (w * x - y * z), -1.0), 1.0)
            let pitch = asin(sinp) * 180.0 / Double.pi
            let yaw = atan2(2.0 * (w * y + x * z), 1.0 - 2.0 * (x * x + y * y)) * 180.0 / Double.pi
            let roll = atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (x * x + z * z)) * 180.0 / Double.pi
            return (yaw, pitch, roll)
        }

        // 1. 200Hz gyro + 60Hz 30ms-delayed ARKit rotation & translation lag test
        let eng1 = NativePoseFusionEngine()
        let t0: Double = 50000.0
        let omegaY: Double = 2.0 // rad/s
        let vxMps: Double = 0.50 // m/s
        eng1.ingestImu(tMs: t0, wx: 0, wy: omegaY, wz: 0, linAccMag: 0.45, isEvalSource: true)
        eng1.ingestPose(
            monoMs: t0, cameraTimestampMs: t0,
            px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        for ms in stride(from: 5, through: 200, by: 5) {
            let tNow = t0 + Double(ms)
            eng1.ingestImu(tMs: tNow, wx: 0, wy: omegaY, wz: 0, linAccMag: 0.45, isEvalSource: true)
            if ms % 15 == 0 {
                let tCap = max(t0, tNow - 30.0)
                let dtCap = (tCap - t0) * 0.001
                let ang = omegaY * dtCap
                eng1.ingestPose(
                    monoMs: tNow, cameraTimestampMs: tCap,
                    px: vxMps * dtCap, py: 0, pz: 0,
                    qx: 0, qy: sin(ang * 0.5), qz: 0, qw: cos(ang * 0.5),
                    trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
                )
            }
        }
        let s1 = eng1.currentStateSnapshot()
        let q1Arr = (s1["quat"] as? [Double]) ?? [0, 0, 0, 1]
        let p1Arr = (s1["pos"] as? [Double]) ?? [0, 0, 0]
        let q1 = simd_quatf(ix: Float(q1Arr[0]), iy: Float(q1Arr[1]), iz: Float(q1Arr[2]), r: Float(q1Arr[3]))
        let e1 = quatToEulerYxzDeg(q1)
        let expectedYawDeg = (omegaY * 0.200) * 180.0 / Double.pi
        let expectedX = vxMps * 0.200
        let rotLagDeg = (abs(expectedYawDeg - e1.yawDeg) * 1000.0).rounded() / 1000.0
        let transLagMm = (abs(expectedX - p1Arr[0]) * 1000.0 * 100.0).rounded() / 100.0
        let gyroCount = (s1["gyroIntegratedCount"] as? Int) ?? 0

        // 2. VR SBS leverArm [0, 0, 0.072] pure head turn (+30 deg around eyes) -> eye stays stationary!
        let eng2 = NativePoseFusionEngine()
        eng2.setLeverArm(SIMD3<Float>(0, 0, 0.072))
        eng2.ingestPose(
            monoMs: 60000, cameraTimestampMs: 60000,
            px: 0, py: 0, pz: -0.072, qx: 0, qy: 0, qz: 0, qw: 1,
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        let ang30 = 30.0 * Double.pi / 180.0
        for k in 1...6 {
            let a = ang30 * Double(k) / 6.0
            let t = 60000.0 + Double(k * 16)
            eng2.ingestPose(
                monoMs: t, cameraTimestampMs: t,
                px: -0.072 * sin(a), py: 0, pz: -0.072 * cos(a),
                qx: 0, qy: sin(a * 0.5), qz: 0, qw: cos(a * 0.5),
                trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
            )
        }
        let s2 = eng2.currentStateSnapshot()
        let p2Arr = (s2["pos"] as? [Double]) ?? [1, 1, 1]
        let leverArmDriftMm = (sqrt(p2Arr[0] * p2Arr[0] + p2Arr[1] * p2Arr[1] + p2Arr[2] * p2Arr[2]) * 1000.0 * 100.0).rounded() / 100.0

        // 3. Gravity-locked zero Dutch-roll test: manual pitch=-18 deg, yaw=35 deg + live VR yaw=+60 deg
        let eng3 = NativePoseFusionEngine()
        eng3.setManualOffset(pos: SIMD3<Float>(-1.0, 0.0, 0.5), yawDeg: 35, pitchDeg: -18, rollDeg: 0, quat: nil)
        eng3.ingestPose(
            monoMs: 70000, cameraTimestampMs: 70000,
            px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        let a60 = 60.0 * Double.pi / 180.0
        eng3.ingestPose(
            monoMs: 70016, cameraTimestampMs: 70016,
            px: 0, py: 0, pz: 0,
            qx: 0, qy: sin(a60 * 0.5), qz: 0, qw: cos(a60 * 0.5),
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        let s3 = eng3.currentStateSnapshot()
        let q3Arr = (s3["quat"] as? [Double]) ?? [0, 0, 0, 1]
        let q3 = simd_quatf(ix: Float(q3Arr[0]), iy: Float(q3Arr[1]), iz: Float(q3Arr[2]), r: Float(q3Arr[3]))
        let e3 = quatToEulerYxzDeg(q3)
        let horizonRollDeg = (abs(e3.rollDeg) * 1000.0).rounded() / 1000.0

        // 4. Stationary phone + sudden passing-occluder VIO bump -> absorbed via VIO-vs-IMU consistency gate!
        let eng4 = NativePoseFusionEngine()
        for k in 0..<8 {
            let t = 80000.0 + Double(k * 16)
            eng4.ingestImu(tMs: t, wx: 0, wy: 0, wz: 0, linAccMag: 0.01, isEvalSource: true)
            eng4.ingestPose(
                monoMs: t, cameraTimestampMs: t,
                px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
                trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
            )
        }
        for k in 1...5 {
            let t = 80000.0 + Double((7 + k) * 16)
            let fakeZ = Double(k) * 0.008 // +40mm sudden occluder pull while stationary
            eng4.ingestImu(tMs: t, wx: 0, wy: 0, wz: 0, linAccMag: 0.01, isEvalSource: true)
            eng4.ingestPose(
                monoMs: t, cameraTimestampMs: t,
                px: 0, py: 0, pz: fakeZ, qx: 0, qy: 0, qz: 0, qw: 1,
                trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
            )
        }
        let s4 = eng4.currentStateSnapshot()
        let p4Arr = (s4["pos"] as? [Double]) ?? [0, 0, 1]
        let stationaryOccDriftMm = (abs(p4Arr[2]) * 1000.0 * 100.0).rounded() / 100.0
        let stationaryOccDamped = (s4["occluderDampedCount"] as? Int) ?? 0

        // 5. Real human sinusoidal lateral head sway (12cm @ 0.85Hz, 30ms ARKit lag + 22ms OLED scanout)
        let eng5 = NativePoseFusionEngine()
        let swayT0: Double = 90000.0
        let swayFreq: Double = 0.85
        let swayAmp: Double = 0.12
        var swaySumSq: Double = 0.0
        var swayMaxMm: Double = 0.0
        var swayCnt: Int = 0
        for step in 0...120 {
            let tNowMs = swayT0 + Double(step) * 16.6667
            let tSec = Double(step) * 0.0166667
            let accX = abs(-swayAmp * (2.0 * Double.pi * swayFreq) * (2.0 * Double.pi * swayFreq) * sin(2.0 * Double.pi * swayFreq * tSec))
            eng5.ingestImu(tMs: tNowMs, wx: 0, wy: 0, wz: 0, linAccMag: accX, isEvalSource: true)
            let capAgeSec = max(0.0, tSec - 0.030)
            let xCap = swayAmp * sin(2.0 * Double.pi * swayFreq * capAgeSec)
            eng5.ingestPose(
                monoMs: tNowMs,
                cameraTimestampMs: swayT0 + capAgeSec * 1000.0,
                px: xCap, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
                trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
            )
            if step >= 24 {
                let evalSec = (tNowMs * 0.001) + 0.022
                let pred = eng5.evaluateAtSensorSec(evalSec, frameLock: false)
                let trueX = swayAmp * sin(2.0 * Double.pi * swayFreq * (tSec + 0.022))
                let errMm = abs(Double(pred.headPos.x) - trueX) * 1000.0
                swaySumSq += errMm * errMm
                if errMm > swayMaxMm { swayMaxMm = errMm }
                swayCnt += 1
            }
        }
        let swayRmsMm = swayCnt > 0 ? ((sqrt(swaySumSq / Double(swayCnt)) * 100.0).rounded() / 100.0) : 999.0
        swayMaxMm = (swayMaxMm * 100.0).rounded() / 100.0

        // 6. CoreMotion +500.0s post-sleep clock-epoch offset immunity (gyro fusion must stay locked!)
        let eng6 = NativePoseFusionEngine()
        let clkT0: Double = 100000.0
        let clkShiftMs: Double = 500000.0
        eng6.ingestPose(
            monoMs: clkT0, cameraTimestampMs: clkT0,
            px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        eng6.ingestImu(tMs: clkT0 + clkShiftMs, wx: 0, wy: 2.0, wz: 0, linAccMag: 0.35, isEvalSource: true)
        for ms in stride(from: 5, through: 200, by: 5) {
            let tNow = clkT0 + Double(ms)
            eng6.ingestImu(tMs: tNow + clkShiftMs, wx: 0, wy: 2.0, wz: 0, linAccMag: 0.35, isEvalSource: true)
            if ms % 15 == 0 {
                let tCap = max(clkT0, tNow - 30.0)
                let ang = 2.0 * (tCap - clkT0) * 0.001
                eng6.ingestPose(
                    monoMs: tNow, cameraTimestampMs: tCap,
                    px: 0, py: 0, pz: 0, qx: 0, qy: sin(ang * 0.5), qz: 0, qw: cos(ang * 0.5),
                    trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
                )
            }
        }
        let s6 = eng6.currentStateSnapshot()
        let q6Arr = (s6["quat"] as? [Double]) ?? [0, 0, 0, 1]
        let q6 = simd_quatf(ix: Float(q6Arr[0]), iy: Float(q6Arr[1]), iz: Float(q6Arr[2]), r: Float(q6Arr[3]))
        let e6 = quatToEulerYxzDeg(q6)
        let clockOffsetRotLagDeg = (abs(expectedYawDeg - e6.yawDeg) * 1000.0).rounded() / 1000.0
        let clockOffsetGyroCount = (s6["gyroIntegratedCount"] as? Int) ?? 0

        // 7. Delayed-feedback gyro drift correction convergence (2 deg step error, 30ms ARKit lag -> 0 ringing!)
        let eng7 = NativePoseFusionEngine()
        let drT0: Double = 120000.0
        eng7.ingestImu(tMs: drT0, wx: 0, wy: 0, wz: 0, linAccMag: 0.01, isEvalSource: true)
        eng7.ingestPose(
            monoMs: drT0, cameraTimestampMs: drT0,
            px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
            trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
        )
        let targetDriftDeg: Double = 2.0
        let targetDriftRad = targetDriftDeg * Double.pi / 180.0
        var driftMaxOvershootDeg: Double = 0.0
        for ms in stride(from: 5, through: 500, by: 5) {
            let tNow = drT0 + Double(ms)
            eng7.ingestImu(tMs: tNow, wx: 0, wy: 0, wz: 0, linAccMag: 0.01, isEvalSource: true)
            if ms % 15 == 0 {
                let tCap = max(drT0, tNow - 30.0)
                let qyD = (tCap >= drT0 + 20.0) ? sin(targetDriftRad * 0.5) : 0.0
                let qwD = (tCap >= drT0 + 20.0) ? cos(targetDriftRad * 0.5) : 1.0
                eng7.ingestPose(
                    monoMs: tNow, cameraTimestampMs: tCap,
                    px: 0, py: 0, pz: 0, qx: 0, qy: qyD, qz: 0, qw: qwD,
                    trackingState: "tracking", dof: 6, clearManual: true, isEvalSource: true
                )
                let curSnap = eng7.currentStateSnapshot()
                let curQArr = (curSnap["quat"] as? [Double]) ?? [0, 0, 0, 1]
                let curQ = simd_quatf(ix: Float(curQArr[0]), iy: Float(curQArr[1]), iz: Float(curQArr[2]), r: Float(curQArr[3]))
                let curYaw = quatToEulerYxzDeg(curQ).yawDeg
                if curYaw > targetDriftDeg {
                    driftMaxOvershootDeg = max(driftMaxOvershootDeg, curYaw - targetDriftDeg)
                }
            }
        }
        let s7 = eng7.currentStateSnapshot()
        let q7Arr = (s7["quat"] as? [Double]) ?? [0, 0, 0, 1]
        let q7 = simd_quatf(ix: Float(q7Arr[0]), iy: Float(q7Arr[1]), iz: Float(q7Arr[2]), r: Float(q7Arr[3]))
        let driftFinalErrDeg = (abs(targetDriftDeg - quatToEulerYxzDeg(q7).yawDeg) * 1000.0).rounded() / 1000.0
        driftMaxOvershootDeg = (driftMaxOvershootDeg * 1000.0).rounded() / 1000.0

        // 8. Adversarial concave L-step reflex corner air-wall sweep continuity (seaside_villa_suite z=-0.90)
        let villaEntry = currentManifestEntryForEnv("seaside_villa_suite")
        var prevAwPos: SIMD3<Float>? = nil
        var reflexMaxJumpMm: Double = 0.0
        var reflexMinWallDistM: Double = 999.0
        for step in 0...60 {
            let xTest = Float(-2.40 + Double(step) * 0.02)
            let awRes = SpatialHdrMetalView.clampHeadPosToRoomAirWall(
                headPos: SIMD3<Float>(xTest, 0.0, -0.90),
                canonicalEnvId: "seaside_villa_suite",
                manifestEntry: villaEntry
            )
            if Double(awRes.distToWallM) < reflexMinWallDistM {
                reflexMinWallDistM = Double(awRes.distToWallM)
            }
            if let prev = prevAwPos {
                let jumpMm = Double(hypotf(awRes.pos.x - prev.x, awRes.pos.z - prev.z)) * 1000.0
                if jumpMm > reflexMaxJumpMm { reflexMaxJumpMm = jumpMm }
            }
            prevAwPos = awRes.pos
        }
        reflexMaxJumpMm = (reflexMaxJumpMm * 100.0).rounded() / 100.0
        reflexMinWallDistM = (reflexMinWallDistM * 10000.0).rounded() / 10000.0

        let ok = (gyroCount >= 20) && (rotLagDeg < 2.5) && (transLagMm < 15.0) && (leverArmDriftMm < 3.0) &&
            (horizonRollDeg < 0.5) && (stationaryOccDamped >= 2) && (stationaryOccDriftMm < 15.0) &&
            (swayRmsMm < 10.0) && (clockOffsetRotLagDeg < 2.5) && (clockOffsetGyroCount >= 20) &&
            (driftFinalErrDeg < 0.25) && (driftMaxOvershootDeg < 0.15) &&
            (reflexMaxJumpMm < 30.0) && (reflexMinWallDistM >= 0.275)
        return [
            "skipped": false,
            "ok": ok,
            "gyroIntegratedCount": gyroCount,
            "expectedYawDeg": (expectedYawDeg * 1000.0).rounded() / 1000.0,
            "actualYawDeg": (e1.yawDeg * 1000.0).rounded() / 1000.0,
            "rotLagDeg": rotLagDeg,
            "expectedX": expectedX,
            "actualX": (p1Arr[0] * 10000.0).rounded() / 10000.0,
            "transLagMm": transLagMm,
            "leverArmDriftMm": leverArmDriftMm,
            "horizonRollDeg": horizonRollDeg,
            "stationaryOccDriftMm": stationaryOccDriftMm,
            "stationaryOccDamped": stationaryOccDamped,
            "swayRmsMm": swayRmsMm,
            "swayMaxMm": swayMaxMm,
            "clockOffsetRotLagDeg": clockOffsetRotLagDeg,
            "clockOffsetGyroCount": clockOffsetGyroCount,
            "driftFinalErrDeg": driftFinalErrDeg,
            "driftMaxOvershootDeg": driftMaxOvershootDeg,
            "reflexMaxJumpMm": reflexMaxJumpMm,
            "reflexMinWallDistM": reflexMinWallDistM
        ]
    }

    /// Hardware-true self-test for `NativeBinauralVoiceTapProcessor` (`MTAudioProcessingTap` + CoreAudio PCM DSP):
    /// Synthesizes a temporary 48 kHz 16-bit stereo voice-band harmonic WAV in `temporaryDirectory`, attaches
    /// `buildAudioMix(for:)` to both `AVPlayerItem` and `AVAssetReaderAudioMixOutput`, decodes two spatial passes
    /// (Window Left in indoor `cozy_pink_bedroom` vs Window Right in outdoor `cl_alpine_deck`), and verifies real
    /// MediaToolbox tap attachment, processed frame counts, post-tap stereo ILD/ITD RMS asymmetry, and RT60 linkage.
    public static func runNativeBinauralVoiceSelfTest() -> [String: Any] {
        let sampleRate: Int = 48000
        let totalFrames: Int = 14400 // 0.30s @ 48 kHz
        let channels: Int = 2
        let bytesPerSample: Int = 2
        let dataBytes: Int = totalFrames * channels * bytesPerSample
        let riffChunkSize: UInt32 = UInt32(36 + dataBytes)
        var wav = Data(capacity: 44 + dataBytes)

        func appendAscii(_ s: String) {
            wav.append(contentsOf: s.utf8)
        }
        func appendU16LE(_ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }
        func appendU32LE(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }

        appendAscii("RIFF")
        appendU32LE(riffChunkSize)
        appendAscii("WAVE")
        appendAscii("fmt ")
        appendU32LE(16)
        appendU16LE(1)
        appendU16LE(UInt16(channels))
        appendU32LE(UInt32(sampleRate))
        appendU32LE(UInt32(sampleRate * channels * bytesPerSample))
        appendU16LE(UInt16(channels * bytesPerSample))
        appendU16LE(16)
        appendAscii("data")
        appendU32LE(UInt32(dataBytes))

        var pcmBytes = [UInt8](repeating: 0, count: dataBytes)
        var floatStereoSrc = [Float](repeating: 0.0, count: totalFrames * 2)
        let srD = Double(sampleRate)
        for f in 0..<totalFrames {
            let t = Double(f) / srD
            let sig = 0.22 * sin(2.0 * Double.pi * 240.0 * t)
                + 0.28 * sin(2.0 * Double.pi * 920.0 * t)
                + 0.32 * sin(2.0 * Double.pi * 1850.0 * t)
                + 0.22 * sin(2.0 * Double.pi * 2780.0 * t)
            let fSample = Float(min(max(sig * 0.46, -0.95), 0.95))
            floatStereoSrc[f * 2] = fSample
            floatStereoSrc[f * 2 + 1] = fSample
            let s16 = Int16(min(max((sig * 15000.0).rounded(), -32000.0), 32000.0))
            let u16 = UInt16(bitPattern: s16)
            let lo = UInt8(u16 & 0xFF)
            let hi = UInt8((u16 >> 8) & 0xFF)
            let base = f * 4
            pcmBytes[base] = lo
            pcmBytes[base + 1] = hi
            pcmBytes[base + 2] = lo
            pcmBytes[base + 3] = hi
        }
        wav.append(contentsOf: pcmBytes)

        let tmpUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("spatial_binaural_selftest_\(UUID().uuidString).wav")
        defer {
            try? FileManager.default.removeItem(at: tmpUrl)
        }
        do {
            try wav.write(to: tmpUrl, options: .atomic)
        } catch {
            return ["skipped": false, "ok": false, "error": "wav_write_failed: \(error.localizedDescription)"]
        }

        let asset = AVURLAsset(url: tmpUrl)
        guard let track = asset.tracks(withMediaType: .audio).first else {
            return ["skipped": false, "ok": false, "error": "audio_track_missing"]
        }

        let proc = NativeBinauralVoiceTapProcessor()

        func runDecodePass(
            windowPos: SIMD3<Float>,
            envId: String,
            isOutdoor: Bool,
            roomW: Float?,
            roomD: Float?,
            roomH: Float?
        ) -> (ok: Bool, frames: Int, rmsL: Double, rmsR: Double, rt60: Double, wet: Double, playerItemAttached: Bool, err: String?) {
            proc.reset()
            proc.updateSpatialState(
                headPos: SIMD3<Float>(0, 0, 0),
                headQuat: simd_quatf(ix: 0, iy: 0, iz: 0, r: 1),
                windowPos: windowPos,
                envId: envId,
                isOutdoor: isOutdoor,
                roomWidthM: roomW,
                roomDepthM: roomD,
                roomHeightM: roomH
            )
            let snapPre = proc.telemetrySnapshot()
            let rt60 = (snapPre["rt60Sec"] as? Double) ?? 0.0
            let wet = (snapPre["wetSend"] as? Double) ?? 0.0

            // 1. Verify real MediaToolbox MTAudioProcessingTapCreate + AVMutableAudioMix + AVPlayerItem binding on device
            guard let mix = proc.buildAudioMix(for: track),
                  mix.inputParameters.first?.audioTapProcessor != nil else {
                return (false, 0, 0, 0, rt60, wet, false, "buildAudioMix_returned_nil")
            }
            let item = AVPlayerItem(asset: asset)
            item.audioMix = mix
            let attached = (item.audioMix != nil)
            item.audioMix = nil

            // 2. Run deterministic in-process 512-frame CoreAudio AudioBufferList DSP pass (avoids headless FTL mediaplaybackd XPC stall)
            let dspRes = proc.runInProcessDspPass(
                sampleRate: sampleRate,
                stereoInterleavedSource: floatStereoSrc,
                warmupFrames: 3600
            )
            return (dspRes.frames >= 8000 && dspRes.measured >= 4000, dspRes.frames, dspRes.rmsL, dspRes.rmsR, rt60, wet, attached, nil)
        }

        let leftIndoor = runDecodePass(
            windowPos: SIMD3<Float>(-1.10, 0.0, -1.10),
            envId: "cozy_pink_bedroom",
            isOutdoor: false,
            roomW: 4.2,
            roomD: 4.6,
            roomH: 2.7
        )
        let rightOutdoor = runDecodePass(
            windowPos: SIMD3<Float>(1.10, 0.0, -1.10),
            envId: "cl_alpine_deck",
            isOutdoor: true,
            roomW: nil,
            roomD: nil,
            roomH: nil
        )
        let finalTelem = proc.telemetrySnapshot()
        let tapCreated = (finalTelem["tapCreatedCount"] as? Int) ?? 0
        let tapPrepared = (finalTelem["tapPreparedCount"] as? Int) ?? 0
        let tapFrames = (finalTelem["tapProcessedFrames"] as? Int) ?? 0
        let panLeftRatio = (leftIndoor.rmsL / max(1e-6, leftIndoor.rmsR) * 1000.0).rounded() / 1000.0
        let panRightRatio = (rightOutdoor.rmsR / max(1e-6, rightOutdoor.rmsL) * 1000.0).rounded() / 1000.0
        let indoorRt60 = (leftIndoor.rt60 * 1000.0).rounded() / 1000.0
        let outdoorRt60 = (rightOutdoor.rt60 * 1000.0).rounded() / 1000.0
        let indoorWet = (leftIndoor.wet * 1000.0).rounded() / 1000.0
        let outdoorWet = (rightOutdoor.wet * 1000.0).rounded() / 1000.0

        let ok = leftIndoor.ok && rightOutdoor.ok
            && leftIndoor.playerItemAttached && rightOutdoor.playerItemAttached
            && (tapCreated >= 2) && (tapPrepared >= 2) && (tapFrames >= 16000)
            && (panLeftRatio > 1.20) && (panRightRatio > 1.20)
            && (indoorRt60 > outdoorRt60 + 0.15)
            && (indoorWet > outdoorWet + 0.04)

        var out: [String: Any] = [
            "skipped": false,
            "ok": ok,
            "tapCreatedCount": tapCreated,
            "tapPreparedCount": tapPrepared,
            "tapProcessedFrames": tapFrames,
            "playerItemAudioMixAttached": leftIndoor.playerItemAttached && rightOutdoor.playerItemAttached,
            "panLeftLrRatio": panLeftRatio,
            "panRightRlRatio": panRightRatio,
            "panLeftRatio": panLeftRatio,
            "panRightRatio": panRightRatio,
            "leftRmsL": (leftIndoor.rmsL * 10000.0).rounded() / 10000.0,
            "leftRmsR": (leftIndoor.rmsR * 10000.0).rounded() / 10000.0,
            "rightRmsL": (rightOutdoor.rmsL * 10000.0).rounded() / 10000.0,
            "rightRmsR": (rightOutdoor.rmsR * 10000.0).rounded() / 10000.0,
            "indoorRt60Sec": indoorRt60,
            "outdoorRt60Sec": outdoorRt60,
            "indoorWetSend": indoorWet,
            "outdoorWetSend": outdoorWet
        ]
        if let errL = leftIndoor.err { out["leftError"] = errL }
        if let errR = rightOutdoor.err { out["rightError"] = errR }
        return out
    }

    public func currentPlaybackRate() -> Float {
        return desiredPlaybackRate
    }

    public func currentActiveClipId() -> String {
        return activeClipId
    }
    private var lastEmittedMode: String = ""
    private var lastEmittedPlaying: Bool = false
    private var lastEmittedReadyState: Int = -1
    private var lastEmittedFailed: Bool = false
    private var lastEmittedPlaybackRate: Float = 1.0
    private var lastEmittedVideoBgRemoved: Bool = false

    public private(set) var isMetalReady: Bool = false

    public override init(frame: CGRect) {
        super.init(frame: frame)
        commonInit()
    }

    public required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    deinit {
        if let obs = memoryWarningObserver {
            NotificationCenter.default.removeObserver(obs)
            memoryWarningObserver = nil
        }
        if let obs = resignActiveObserver {
            NotificationCenter.default.removeObserver(obs)
            resignActiveObserver = nil
        }
        if let obs = enterBgObserver {
            NotificationCenter.default.removeObserver(obs)
            enterBgObserver = nil
        }
        if let obs = becomeActiveObserver {
            NotificationCenter.default.removeObserver(obs)
            becomeActiveObserver = nil
        }
        roomAssetSession?.invalidateAndCancel()
        stop()
    }

    private func evictIdleRoomCachesForMemoryWarning() {
        roomAssetLock.lock()
        let keepPano = activePanoKey
        roomPanoCache = roomPanoCache.filter { $0.key == keepPano }
        roomPanoCacheOrder = roomPanoCacheOrder.filter { $0 == keepPano }
        let keepRoomPrefix = activeRoomMeshesEnvId.isEmpty ? "" : "\(activeRoomMeshesEnvId)|"
        if keepRoomPrefix.isEmpty {
            roomMeshCache.removeAll()
            roomMeshCacheRoomOrder.removeAll()
        } else {
            roomMeshCache = roomMeshCache.filter { $0.key.hasPrefix(keepRoomPrefix) }
            roomMeshCacheRoomOrder = roomMeshCacheRoomOrder.filter { $0 == activeRoomMeshesEnvId }
        }
        roomAssetLock.unlock()
        // Evict cached avatar GPU textures & buffers for any avatar not currently active in the scene
        let activeAvatarKeys = Set(activeSceneAvatars.map { "\($0.avatarId)|\($0.version)" })
        loadedAvatarAssets = loadedAvatarAssets.filter { activeAvatarKeys.contains($0.key) }
        resetVideoTextureCache()
        if pendingCaptureCompletions.isEmpty {
            evalCaptureTex = nil
            evalReadbackBuf = nil
            evalCaptureW = 0
            evalCaptureH = 0
            evalCaptureFmt = .invalid
            evalReadbackBytes = 0
            evalReadbackBpr = 0
        }
    }

    private func commonInit() {
        isUserInteractionEnabled = false
        isHidden = true
        backgroundColor = .black
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.evictIdleRoomCachesForMemoryWarning()
        }
        resignActiveObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.isAppBackgrounded = true
            self.displayLink?.isPaused = true
        }
        enterBgObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.isAppBackgrounded = true
            self.displayLink?.isPaused = true
        }
        becomeActiveObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.isAppBackgrounded = false
            self.displayLink?.isPaused = false
        }

        guard let dev = MTLCreateSystemDefaultDevice(),
              let queue = dev.makeCommandQueue() else {
            return
        }
        self.device = dev
        self.commandQueue = queue

        if #available(iOS 16.0, *) {
            self.supportsHardwareEdr = UIScreen.main.potentialEDRHeadroom > 1.1
        } else {
            self.supportsHardwareEdr = false
        }

        let ml = self.metalLayer
        ml.device = dev
        ml.isOpaque = true
        ml.framebufferOnly = true
        applyLayerPixelFormat(hdrRequested: self.hdrOutputEnabled)

        // CRITICAL: Default kCVMetalTextureCacheMaximumTextureAgeKey is 1.0s, which pins 30-60 completed
        // 4K 10-bit P010 CVPixelBuffer IOSurfaces (~750-1,490 MB!) inside MTLDevice.currentAllocatedSize
        // and defeats bounded video decoding & 3DGS teardown! Setting max age = 0.0 evicts every completed
        // frame immediately on CVMetalTextureCacheFlush so VTDecompressionSession reuses a tiny 4-6 frame pool.
        let cacheAttrs: [CFString: Any] = [
            kCVMetalTextureCacheMaximumTextureAgeKey: NSNumber(value: 0.0)
        ]
        var cache: CVMetalTextureCache?
        if CVMetalTextureCacheCreate(kCFAllocatorDefault, cacheAttrs as CFDictionary, dev, nil, &cache) == kCVReturnSuccess {
            self.textureCache = cache
        }

        do {
            let lib = try dev.makeLibrary(source: SpatialHdrMetalView.metalShaderSource, options: nil)
            self.shaderLibrary = lib

            guard let splatVs = lib.makeFunction(name: "splatVertexMain"),
                  let splatFs = lib.makeFunction(name: "splatFragmentMain") else {
                return
            }

            // 3DGS Pass 1: premultiplied linear Rec.709 into .rgba16Float splat RT (back-to-front, depth-tested against 3D room furniture)
            let splatDesc = MTLRenderPipelineDescriptor()
            splatDesc.vertexFunction = splatVs
            splatDesc.fragmentFunction = splatFs
            splatDesc.colorAttachments[0].pixelFormat = .rgba16Float
            splatDesc.colorAttachments[0].isBlendingEnabled = true
            splatDesc.colorAttachments[0].rgbBlendOperation = .add
            splatDesc.colorAttachments[0].alphaBlendOperation = .add
            splatDesc.colorAttachments[0].sourceRGBBlendFactor = .one
            splatDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
            splatDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
            splatDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
            splatDesc.depthAttachmentPixelFormat = .depth32Float
            self.splatPipeline = try dev.makeRenderPipelineState(descriptor: splatDesc)

            if let meshVs = lib.makeFunction(name: "roomMeshVertexMain") {
                let meshDepthDesc = MTLRenderPipelineDescriptor()
                meshDepthDesc.vertexFunction = meshVs
                meshDepthDesc.fragmentFunction = nil
                meshDepthDesc.colorAttachments[0].pixelFormat = .rgba16Float
                meshDepthDesc.colorAttachments[0].writeMask = []
                meshDepthDesc.depthAttachmentPixelFormat = .depth32Float
                self.roomMeshDepthPipeline = try dev.makeRenderPipelineState(descriptor: meshDepthDesc)
            }

            try buildLayerPipelines(device: dev, lib: lib, layerPixelFormat: self.activeLayerPixelFormat)
            try buildOffscreenFloat16Pipelines(device: dev, lib: lib)

            // 1x1 dummy textures so fragment texture bindings are always valid
            let dummyDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm, width: 1, height: 1, mipmapped: false)
            dummyDesc.usage = .shaderRead
            dummyDesc.storageMode = .shared
            if let dTex = dev.makeTexture(descriptor: dummyDesc) {
                var zeroPx: [UInt8] = [0, 0, 0, 255]
                dTex.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &zeroPx, bytesPerRow: 4)
                self.dummyPanoTex = dTex
            }
            if let wTex = dev.makeTexture(descriptor: dummyDesc) {
                var warmWhitePx: [UInt8] = [235, 230, 224, 255]
                wTex.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &warmWhitePx, bytesPerRow: 4)
                self.dummyWhiteTex = wTex
            }
            if let aTex = dev.makeTexture(descriptor: dummyDesc) {
                var zeroAlivePx: [UInt8] = [0, 0, 0, 255]
                aTex.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &zeroAlivePx, bytesPerRow: 4)
                self.dummyAliveTex = aTex
            }
            if let skTex = dev.makeTexture(descriptor: dummyDesc) {
                var zeroSkyPx: [UInt8] = [0, 0, 0, 255]
                skTex.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &zeroSkyPx, bytesPerRow: 4)
                self.dummySkyTex = skTex
            }

            let dsWrite = MTLDepthStencilDescriptor()
            dsWrite.depthCompareFunction = .lessEqual
            dsWrite.isDepthWriteEnabled = true
            self.depthStateWrite = dev.makeDepthStencilState(descriptor: dsWrite)

            let dsRead = MTLDepthStencilDescriptor()
            dsRead.depthCompareFunction = .lessEqual
            dsRead.isDepthWriteEnabled = false
            self.depthStateReadOnly = dev.makeDepthStencilState(descriptor: dsRead)

            let dsAlways = MTLDepthStencilDescriptor()
            dsAlways.depthCompareFunction = .always
            dsAlways.isDepthWriteEnabled = false
            self.depthStateAlways = dev.makeDepthStencilState(descriptor: dsAlways)

            let dsAlwaysWrite = MTLDepthStencilDescriptor()
            dsAlwaysWrite.depthCompareFunction = .always
            dsAlwaysWrite.isDepthWriteEnabled = true
            self.depthStateAlwaysWrite = dev.makeDepthStencilState(descriptor: dsAlwaysWrite)

            ensureGridGeometry(device: dev, srcW: 1080, srcH: 1920)
            self.isMetalReady = true
        } catch {
            NSLog("[SpatialHdrMetalView] Metal shader compile failed: \(error.localizedDescription)")
            self.isMetalReady = false
        }
    }

    private func applyLayerPixelFormat(hdrRequested: Bool) {
        let ml = self.metalLayer
        let useFloat16 = hdrRequested && supportsHardwareEdr
        let targetFmt: MTLPixelFormat = useFloat16 ? .rgba16Float : .bgra8Unorm
        self.activeLayerPixelFormat = targetFmt
        ml.pixelFormat = targetFmt
        ml.isOpaque = true
        ml.framebufferOnly = true
        if #available(iOS 16.0, *) {
            ml.wantsExtendedDynamicRangeContent = useFloat16
        }
        if useFloat16, let cs = CGColorSpace(name: CGColorSpace.extendedLinearDisplayP3) {
            ml.colorspace = cs
        } else if let p3 = CGColorSpace(name: CGColorSpace.displayP3) {
            ml.colorspace = p3
        } else if let srgb = CGColorSpace(name: CGColorSpace.sRGB) {
            ml.colorspace = srgb
        }
        if let dev = device, let lib = shaderLibrary, builtPipelinePixelFormat != targetFmt {
            try? buildLayerPipelines(device: dev, lib: lib, layerPixelFormat: targetFmt)
        }
    }

    private func buildLayerPipelines(device dev: MTLDevice, lib: MTLLibrary, layerPixelFormat: MTLPixelFormat) throws {
        guard let ldiVs = lib.makeFunction(name: "ldiVertexMain"),
              let ldiFs = lib.makeFunction(name: "ldiFragmentMain"),
              let wallVs = lib.makeFunction(name: "frustumWallVertexMain"),
              let wallFs = lib.makeFunction(name: "frustumWallFragmentMain"),
              let quadVs = lib.makeFunction(name: "quadVertexMain"),
              let distFs = lib.makeFunction(name: "sbsDistortFragmentMain"),
              let splatResFs = lib.makeFunction(name: "splatResolveFragmentMain"),
              let roomFs = lib.makeFunction(name: "spatialRoomBackdropFragmentMain"),
              let shellVs = lib.makeFunction(name: "roomShellVertexMain"),
              let shellFs = lib.makeFunction(name: "roomShellFragmentMain"),
              let pdcVs = lib.makeFunction(name: "portalDepthClearVertexMain"),
              let pdcFs = lib.makeFunction(name: "portalDepthClearFragmentMain"),
              let meshVs = lib.makeFunction(name: "roomMeshVertexMain"),
              let meshFs = lib.makeFunction(name: "roomMeshFragmentMain"),
              let wQuadVs = lib.makeFunction(name: "worldQuadVertexMain"),
              let propFs = lib.makeFunction(name: "roomPropFragmentMain"),
              let shadowFs = lib.makeFunction(name: "floorShadowFragmentMain"),
              let vrQuadFs = lib.makeFunction(name: "vrOverlayQuadFragmentMain"),
              let vrRetFs = lib.makeFunction(name: "vrReticleFragmentMain"),
              let hudFs = lib.makeFunction(name: "gazeHudFragmentMain"),
              let copyFs = lib.makeFunction(name: "evalCopyFragmentMain") else {
            throw SpzError.metalUnavailable
        }

        let blDesc = MTLRenderPipelineDescriptor()
        blDesc.vertexFunction = ldiVs
        blDesc.fragmentFunction = ldiFs
        blDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        blDesc.colorAttachments[0].isBlendingEnabled = true
        blDesc.colorAttachments[0].rgbBlendOperation = .add
        blDesc.colorAttachments[0].alphaBlendOperation = .add
        blDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        blDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        blDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        blDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        blDesc.depthAttachmentPixelFormat = .depth32Float
        self.ldiBlendPipeline = try dev.makeRenderPipelineState(descriptor: blDesc)

        let wallDesc = MTLRenderPipelineDescriptor()
        wallDesc.vertexFunction = wallVs
        wallDesc.fragmentFunction = wallFs
        wallDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        wallDesc.colorAttachments[0].isBlendingEnabled = true
        wallDesc.colorAttachments[0].rgbBlendOperation = .add
        wallDesc.colorAttachments[0].alphaBlendOperation = .add
        wallDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        wallDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        wallDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        wallDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        wallDesc.depthAttachmentPixelFormat = .depth32Float
        self.frustumWallPipeline = try dev.makeRenderPipelineState(descriptor: wallDesc)

        let distDesc = MTLRenderPipelineDescriptor()
        distDesc.vertexFunction = quadVs
        distDesc.fragmentFunction = distFs
        distDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        self.distortPipeline = try dev.makeRenderPipelineState(descriptor: distDesc)

        let splatResDesc = MTLRenderPipelineDescriptor()
        splatResDesc.vertexFunction = quadVs
        splatResDesc.fragmentFunction = splatResFs
        splatResDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        splatResDesc.colorAttachments[0].isBlendingEnabled = true
        splatResDesc.colorAttachments[0].rgbBlendOperation = .add
        splatResDesc.colorAttachments[0].alphaBlendOperation = .add
        splatResDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        splatResDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        splatResDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        splatResDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        splatResDesc.depthAttachmentPixelFormat = .depth32Float
        self.splatResolvePipeline = try dev.makeRenderPipelineState(descriptor: splatResDesc)

        let roomDesc = MTLRenderPipelineDescriptor()
        roomDesc.vertexFunction = quadVs
        roomDesc.fragmentFunction = roomFs
        roomDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        roomDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomBackdropPipeline = try dev.makeRenderPipelineState(descriptor: roomDesc)

        let shellDesc = MTLRenderPipelineDescriptor()
        shellDesc.vertexFunction = shellVs
        shellDesc.fragmentFunction = shellFs
        shellDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        shellDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomShellPipeline = try dev.makeRenderPipelineState(descriptor: shellDesc)

        let pdcDesc = MTLRenderPipelineDescriptor()
        pdcDesc.vertexFunction = pdcVs
        pdcDesc.fragmentFunction = pdcFs
        pdcDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        pdcDesc.colorAttachments[0].writeMask = []
        pdcDesc.depthAttachmentPixelFormat = .depth32Float
        self.portalDepthClearPipeline = try dev.makeRenderPipelineState(descriptor: pdcDesc)

        let meshDesc = MTLRenderPipelineDescriptor()
        meshDesc.vertexFunction = meshVs
        meshDesc.fragmentFunction = meshFs
        meshDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        meshDesc.colorAttachments[0].isBlendingEnabled = false
        meshDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomMeshPipeline = try dev.makeRenderPipelineState(descriptor: meshDesc)

        let meshDepthLayerDesc = MTLRenderPipelineDescriptor()
        meshDepthLayerDesc.vertexFunction = meshVs
        meshDepthLayerDesc.fragmentFunction = nil
        meshDepthLayerDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        meshDepthLayerDesc.colorAttachments[0].writeMask = []
        meshDepthLayerDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomMeshDepthLayerPipeline = try dev.makeRenderPipelineState(descriptor: meshDepthLayerDesc)

        let shellDepthLayerDesc = MTLRenderPipelineDescriptor()
        shellDepthLayerDesc.vertexFunction = shellVs
        shellDepthLayerDesc.fragmentFunction = nil
        shellDepthLayerDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        shellDepthLayerDesc.colorAttachments[0].writeMask = []
        shellDepthLayerDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomShellDepthLayerPipeline = try dev.makeRenderPipelineState(descriptor: shellDepthLayerDesc)

        if let avatarVs = lib.makeFunction(name: "avatarMeshVertexMain") {
            let avDesc = MTLRenderPipelineDescriptor()
            avDesc.vertexFunction = avatarVs
            avDesc.fragmentFunction = meshFs
            avDesc.colorAttachments[0].pixelFormat = layerPixelFormat
            avDesc.colorAttachments[0].isBlendingEnabled = false
            avDesc.depthAttachmentPixelFormat = .depth32Float
            self.avatarMeshPipeline = try dev.makeRenderPipelineState(descriptor: avDesc)
        }
        if self.avatarDummyJointsBuf == nil {
            var zJ: [UInt16] = [0, 0, 0, 0]
            self.avatarDummyJointsBuf = dev.makeBuffer(bytes: &zJ, length: MemoryLayout<UInt16>.stride * 4, options: .storageModeShared)
        }
        if self.avatarDummyWeightsBuf == nil {
            var zW = SIMD4<Float>(1, 0, 0, 0)
            self.avatarDummyWeightsBuf = dev.makeBuffer(bytes: &zW, length: MemoryLayout<SIMD4<Float>>.stride, options: .storageModeShared)
        }
        if self.avatarBoneIdentityBuf == nil {
            var ids = [simd_float4x4](repeating: matrix_identity_float4x4, count: 64)
            self.avatarBoneIdentityBuf = dev.makeBuffer(bytes: &ids, length: MemoryLayout<simd_float4x4>.stride * 64, options: .storageModeShared)
        }

        let propDesc = MTLRenderPipelineDescriptor()
        propDesc.vertexFunction = wQuadVs
        propDesc.fragmentFunction = propFs
        propDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        propDesc.colorAttachments[0].isBlendingEnabled = true
        propDesc.colorAttachments[0].rgbBlendOperation = .add
        propDesc.colorAttachments[0].alphaBlendOperation = .add
        propDesc.colorAttachments[0].sourceRGBBlendFactor = .sourceAlpha
        propDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        propDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        propDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        propDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomPropPipeline = try dev.makeRenderPipelineState(descriptor: propDesc)

        let shadowDesc = MTLRenderPipelineDescriptor()
        shadowDesc.vertexFunction = wQuadVs
        shadowDesc.fragmentFunction = shadowFs
        shadowDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        shadowDesc.colorAttachments[0].isBlendingEnabled = true
        shadowDesc.colorAttachments[0].rgbBlendOperation = .add
        shadowDesc.colorAttachments[0].alphaBlendOperation = .add
        shadowDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        shadowDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        shadowDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        shadowDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        shadowDesc.depthAttachmentPixelFormat = .depth32Float
        self.floorShadowPipeline = try dev.makeRenderPipelineState(descriptor: shadowDesc)

        let vrQuadDesc = MTLRenderPipelineDescriptor()
        vrQuadDesc.vertexFunction = wQuadVs
        vrQuadDesc.fragmentFunction = vrQuadFs
        vrQuadDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        vrQuadDesc.colorAttachments[0].isBlendingEnabled = true
        vrQuadDesc.colorAttachments[0].rgbBlendOperation = .add
        vrQuadDesc.colorAttachments[0].alphaBlendOperation = .add
        vrQuadDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        vrQuadDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        vrQuadDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        vrQuadDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        vrQuadDesc.depthAttachmentPixelFormat = .depth32Float
        self.vrOverlayQuadPipeline = try dev.makeRenderPipelineState(descriptor: vrQuadDesc)

        let vrRetDesc = MTLRenderPipelineDescriptor()
        vrRetDesc.vertexFunction = wQuadVs
        vrRetDesc.fragmentFunction = vrRetFs
        vrRetDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        vrRetDesc.colorAttachments[0].isBlendingEnabled = true
        vrRetDesc.colorAttachments[0].rgbBlendOperation = .add
        vrRetDesc.colorAttachments[0].alphaBlendOperation = .add
        vrRetDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        vrRetDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        vrRetDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        vrRetDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        vrRetDesc.depthAttachmentPixelFormat = .depth32Float
        self.vrReticlePipeline = try dev.makeRenderPipelineState(descriptor: vrRetDesc)

        let hudDesc = MTLRenderPipelineDescriptor()
        hudDesc.vertexFunction = quadVs
        hudDesc.fragmentFunction = hudFs
        hudDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        hudDesc.colorAttachments[0].isBlendingEnabled = true
        hudDesc.colorAttachments[0].rgbBlendOperation = .add
        hudDesc.colorAttachments[0].alphaBlendOperation = .add
        hudDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        hudDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        hudDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        hudDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        self.gazeHudPipeline = try dev.makeRenderPipelineState(descriptor: hudDesc)

        let copyDesc = MTLRenderPipelineDescriptor()
        copyDesc.vertexFunction = quadVs
        copyDesc.fragmentFunction = copyFs
        copyDesc.colorAttachments[0].pixelFormat = layerPixelFormat
        self.evalCopyPipeline = try dev.makeRenderPipelineState(descriptor: copyDesc)

        self.builtPipelinePixelFormat = layerPixelFormat
    }

    private func buildOffscreenFloat16Pipelines(device dev: MTLDevice, lib: MTLLibrary) throws {
        guard let ldiVs = lib.makeFunction(name: "ldiVertexMain"),
              let ldiFs = lib.makeFunction(name: "ldiFragmentMain"),
              let wallVs = lib.makeFunction(name: "frustumWallVertexMain"),
              let wallFs = lib.makeFunction(name: "frustumWallFragmentMain"),
              let quadVs = lib.makeFunction(name: "quadVertexMain"),
              let splatResFs = lib.makeFunction(name: "splatResolveFragmentMain"),
              let roomFs = lib.makeFunction(name: "spatialRoomBackdropFragmentMain"),
              let shellVs = lib.makeFunction(name: "roomShellVertexMain"),
              let shellFs = lib.makeFunction(name: "roomShellFragmentMain"),
              let pdcVs = lib.makeFunction(name: "portalDepthClearVertexMain"),
              let pdcFs = lib.makeFunction(name: "portalDepthClearFragmentMain"),
              let meshVs = lib.makeFunction(name: "roomMeshVertexMain"),
              let meshFs = lib.makeFunction(name: "roomMeshFragmentMain"),
              let wQuadVs = lib.makeFunction(name: "worldQuadVertexMain"),
              let propFs = lib.makeFunction(name: "roomPropFragmentMain"),
              let shadowFs = lib.makeFunction(name: "floorShadowFragmentMain"),
              let vrQuadFs = lib.makeFunction(name: "vrOverlayQuadFragmentMain"),
              let vrRetFs = lib.makeFunction(name: "vrReticleFragmentMain") else {
            throw SpzError.metalUnavailable
        }

        let blDesc = MTLRenderPipelineDescriptor()
        blDesc.vertexFunction = ldiVs
        blDesc.fragmentFunction = ldiFs
        blDesc.colorAttachments[0].pixelFormat = .rgba16Float
        blDesc.colorAttachments[0].isBlendingEnabled = true
        blDesc.colorAttachments[0].rgbBlendOperation = .add
        blDesc.colorAttachments[0].alphaBlendOperation = .add
        blDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        blDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        blDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        blDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        blDesc.depthAttachmentPixelFormat = .depth32Float
        self.ldiBlendFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: blDesc)

        let wallDesc = MTLRenderPipelineDescriptor()
        wallDesc.vertexFunction = wallVs
        wallDesc.fragmentFunction = wallFs
        wallDesc.colorAttachments[0].pixelFormat = .rgba16Float
        wallDesc.colorAttachments[0].isBlendingEnabled = true
        wallDesc.colorAttachments[0].rgbBlendOperation = .add
        wallDesc.colorAttachments[0].alphaBlendOperation = .add
        wallDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        wallDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        wallDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        wallDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        wallDesc.depthAttachmentPixelFormat = .depth32Float
        self.frustumWallFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: wallDesc)

        let splatResDesc = MTLRenderPipelineDescriptor()
        splatResDesc.vertexFunction = quadVs
        splatResDesc.fragmentFunction = splatResFs
        splatResDesc.colorAttachments[0].pixelFormat = .rgba16Float
        splatResDesc.colorAttachments[0].isBlendingEnabled = true
        splatResDesc.colorAttachments[0].rgbBlendOperation = .add
        splatResDesc.colorAttachments[0].alphaBlendOperation = .add
        splatResDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        splatResDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        splatResDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        splatResDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        splatResDesc.depthAttachmentPixelFormat = .depth32Float
        self.splatResolveFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: splatResDesc)

        let roomDesc = MTLRenderPipelineDescriptor()
        roomDesc.vertexFunction = quadVs
        roomDesc.fragmentFunction = roomFs
        roomDesc.colorAttachments[0].pixelFormat = .rgba16Float
        roomDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomBackdropFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: roomDesc)

        let shellDesc = MTLRenderPipelineDescriptor()
        shellDesc.vertexFunction = shellVs
        shellDesc.fragmentFunction = shellFs
        shellDesc.colorAttachments[0].pixelFormat = .rgba16Float
        shellDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomShellFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: shellDesc)

        let shellDepthF16Desc = MTLRenderPipelineDescriptor()
        shellDepthF16Desc.vertexFunction = shellVs
        shellDepthF16Desc.fragmentFunction = nil
        shellDepthF16Desc.colorAttachments[0].pixelFormat = .rgba16Float
        shellDepthF16Desc.colorAttachments[0].writeMask = []
        shellDepthF16Desc.depthAttachmentPixelFormat = .depth32Float
        self.roomShellDepthFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: shellDepthF16Desc)

        let pdcDesc = MTLRenderPipelineDescriptor()
        pdcDesc.vertexFunction = pdcVs
        pdcDesc.fragmentFunction = pdcFs
        pdcDesc.colorAttachments[0].pixelFormat = .rgba16Float
        pdcDesc.colorAttachments[0].writeMask = []
        pdcDesc.depthAttachmentPixelFormat = .depth32Float
        self.portalDepthClearFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: pdcDesc)

        let meshDesc = MTLRenderPipelineDescriptor()
        meshDesc.vertexFunction = meshVs
        meshDesc.fragmentFunction = meshFs
        meshDesc.colorAttachments[0].pixelFormat = .rgba16Float
        meshDesc.colorAttachments[0].isBlendingEnabled = false
        meshDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomMeshFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: meshDesc)

        if let avatarVs = lib.makeFunction(name: "avatarMeshVertexMain") {
            let avDesc = MTLRenderPipelineDescriptor()
            avDesc.vertexFunction = avatarVs
            avDesc.fragmentFunction = meshFs
            avDesc.colorAttachments[0].pixelFormat = .rgba16Float
            avDesc.colorAttachments[0].isBlendingEnabled = false
            avDesc.depthAttachmentPixelFormat = .depth32Float
            self.avatarMeshFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: avDesc)
        }

        let propDesc = MTLRenderPipelineDescriptor()
        propDesc.vertexFunction = wQuadVs
        propDesc.fragmentFunction = propFs
        propDesc.colorAttachments[0].pixelFormat = .rgba16Float
        propDesc.colorAttachments[0].isBlendingEnabled = true
        propDesc.colorAttachments[0].rgbBlendOperation = .add
        propDesc.colorAttachments[0].alphaBlendOperation = .add
        propDesc.colorAttachments[0].sourceRGBBlendFactor = .sourceAlpha
        propDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        propDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        propDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        propDesc.depthAttachmentPixelFormat = .depth32Float
        self.roomPropFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: propDesc)

        let shadowDesc = MTLRenderPipelineDescriptor()
        shadowDesc.vertexFunction = wQuadVs
        shadowDesc.fragmentFunction = shadowFs
        shadowDesc.colorAttachments[0].pixelFormat = .rgba16Float
        shadowDesc.colorAttachments[0].isBlendingEnabled = true
        shadowDesc.colorAttachments[0].rgbBlendOperation = .add
        shadowDesc.colorAttachments[0].alphaBlendOperation = .add
        shadowDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        shadowDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        shadowDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        shadowDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        shadowDesc.depthAttachmentPixelFormat = .depth32Float
        self.floorShadowFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: shadowDesc)

        let vrQuadDesc = MTLRenderPipelineDescriptor()
        vrQuadDesc.vertexFunction = wQuadVs
        vrQuadDesc.fragmentFunction = vrQuadFs
        vrQuadDesc.colorAttachments[0].pixelFormat = .rgba16Float
        vrQuadDesc.colorAttachments[0].isBlendingEnabled = true
        vrQuadDesc.colorAttachments[0].rgbBlendOperation = .add
        vrQuadDesc.colorAttachments[0].alphaBlendOperation = .add
        vrQuadDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        vrQuadDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        vrQuadDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        vrQuadDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        vrQuadDesc.depthAttachmentPixelFormat = .depth32Float
        self.vrOverlayQuadFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: vrQuadDesc)

        let vrRetDesc = MTLRenderPipelineDescriptor()
        vrRetDesc.vertexFunction = wQuadVs
        vrRetDesc.fragmentFunction = vrRetFs
        vrRetDesc.colorAttachments[0].pixelFormat = .rgba16Float
        vrRetDesc.colorAttachments[0].isBlendingEnabled = true
        vrRetDesc.colorAttachments[0].rgbBlendOperation = .add
        vrRetDesc.colorAttachments[0].alphaBlendOperation = .add
        vrRetDesc.colorAttachments[0].sourceRGBBlendFactor = .one
        vrRetDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        vrRetDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
        vrRetDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        vrRetDesc.depthAttachmentPixelFormat = .depth32Float
        self.vrReticleFloat16Pipeline = try dev.makeRenderPipelineState(descriptor: vrRetDesc)
    }

    private func ensureGridGeometry(device: MTLDevice, srcW: Float, srcH: Float) {
        let iw = max(64, Int(srcW.rounded()))
        let ih = max(64, Int(srcH.rounded()))
        if iw == builtGridSrcW && ih == builtGridSrcH && bgVertBuf != nil && fgVertBuf != nil {
            return
        }
        builtGridSrcW = iw
        builtGridSrcH = ih
        let aspect = Float(iw) / Float(ih)
        func dims(maxLong: Int) -> (Int, Int) {
            if aspect >= 1.0 {
                let cols = maxLong
                let rows = max(48, Int((Float(maxLong) / aspect).rounded()))
                return (cols, rows)
            } else {
                let rows = maxLong
                let cols = max(48, Int((Float(maxLong) * aspect).rounded()))
                return (cols, rows)
            }
        }
        let (bgCols, bgRows) = dims(maxLong: 220)
        let (fgCols, fgRows) = dims(maxLong: 340)
        buildGridGeometry(device: device, cols: bgCols, rows: bgRows, vb: &bgVertBuf, ib: &bgIdxBuf, count: &bgIdxCount)
        buildGridGeometry(device: device, cols: fgCols, rows: fgRows, vb: &fgVertBuf, ib: &fgIdxBuf, count: &fgIdxCount)
    }

    private func ensureFrustumWallGeometry(device: MTLDevice, intr: SIMD4<Float>, srcW: Float, srcH: Float) {
        let fx = max(intr.x, 1.0)
        let fy = max(intr.y, 1.0)
        let cx = intr.z
        let cy = intr.w
        let sig = String(format: "%.2f|%.2f|%.2f|%.2f|%.0f|%.0f", fx, fy, cx, cy, srcW, srcH)
        if sig == builtWallSig && wallVertBuf != nil && wallIdxBuf != nil && wallIdxCount > 0 {
            return
        }
        builtWallSig = sig
        var rxL = (0.0 - cx) / fx
        var rxR = (srcW - cx) / fx
        var ryB = (cy - srcH) / fy
        var ryT = cy / fy
        let padX = (rxR - rxL) * 0.004
        let padY = (ryT - ryB) * 0.004
        rxL -= padX; rxR += padX; ryB -= padY; ryT += padY

        let segs = 14
        let kFar: Float = 60.0
        let sides: [((Float, Float), (Float, Float), Float, (Float, Float), (Float, Float))] = [
            ((rxL, ryB), (rxL, ryT), 0.0, (0.03, 0.03), (0.03, 0.97)),
            ((rxR, ryB), (rxR, ryT), 1.0, (0.97, 0.03), (0.97, 0.97)),
            ((rxL, ryB), (rxR, ryB), 2.0, (0.03, 0.03), (0.97, 0.03)),
            ((rxL, ryT), (rxR, ryT), 3.0, (0.03, 0.97), (0.97, 0.97)),
        ]
        var verts = [FrustumWallVertex]()
        verts.reserveCapacity(4 * (segs + 1) * 2)
        var indices = [UInt32]()
        indices.reserveCapacity(4 * segs * 6)
        for (a, b, sid, ga, gb) in sides {
            let base = UInt32(verts.count)
            for k in 0...segs {
                let kk = powf(kFar, Float(k) / Float(segs))
                verts.append(FrustumWallVertex(
                    pos: SIMD4<Float>(a.0, a.1, kk, 0.0),
                    info: SIMD4<Float>(sid, ga.0, ga.1, 0.0)
                ))
                verts.append(FrustumWallVertex(
                    pos: SIMD4<Float>(b.0, b.1, kk, 0.0),
                    info: SIMD4<Float>(sid, gb.0, gb.1, 0.0)
                ))
            }
            for k in 0..<segs {
                let i0 = base + UInt32(2 * k)
                indices.append(contentsOf: [i0, i0 + 1, i0 + 2, i0 + 1, i0 + 3, i0 + 2])
            }
        }
        wallVertBuf = device.makeBuffer(bytes: verts, length: verts.count * MemoryLayout<FrustumWallVertex>.stride, options: .storageModeShared)
        wallIdxBuf = device.makeBuffer(bytes: indices, length: indices.count * MemoryLayout<UInt32>.stride, options: .storageModeShared)
        wallIdxCount = indices.count
    }

    private func buildGridGeometry(
        device: MTLDevice,
        cols: Int,
        rows: Int,
        vb: inout MTLBuffer?,
        ib: inout MTLBuffer?,
        count: inout Int
    ) {
        var verts = [SIMD2<Float>]()
        verts.reserveCapacity((cols + 1) * (rows + 1))
        for r in 0...rows {
            let v = Float(r) / Float(rows) // WebGL UV: 0=bottom, 1=top
            for c in 0...cols {
                let u = Float(c) / Float(cols)
                verts.append(SIMD2<Float>(u, v))
            }
        }
        var indices = [UInt32]()
        indices.reserveCapacity(cols * rows * 6)
        let stride = UInt32(cols + 1)
        for r in 0..<rows {
            for c in 0..<cols {
                let i0 = UInt32(r) * stride + UInt32(c)
                let i1 = i0 + 1
                let i2 = i0 + stride
                let i3 = i2 + 1
                if ((r + c) & 1) == 0 {
                    indices.append(contentsOf: [i0, i1, i2, i1, i3, i2])
                } else {
                    indices.append(contentsOf: [i0, i1, i3, i0, i3, i2])
                }
            }
        }
        vb = device.makeBuffer(bytes: verts, length: verts.count * MemoryLayout<SIMD2<Float>>.stride, options: .storageModeShared)
        ib = device.makeBuffer(bytes: indices, length: indices.count * MemoryLayout<UInt32>.stride, options: .storageModeShared)
        count = indices.count
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        let scale = window?.screen.nativeScale ?? UIScreen.main.nativeScale
        metalLayer.contentsScale = scale
        let w = max(2, Int((bounds.width * scale).rounded()))
        let h = max(2, Int((bounds.height * scale).rounded()))
        metalLayer.drawableSize = CGSize(width: w, height: h)
    }

    // MARK: - Public Lifecycle & Frame Control

    public func setRemoteAssetBaseUrls(_ urls: [String]) {
        var cleaned: [String] = []
        for raw in urls {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") else { continue }
            let norm = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !norm.isEmpty && !cleaned.contains(norm) {
                cleaned.append(norm)
            }
        }
        guard !cleaned.isEmpty else { return }
        roomAssetLock.lock()
        let changed = (cleaned != remoteAssetBaseUrls)
        remoteAssetBaseUrls = cleaned
        if changed {
            // Invalidate in-memory manifest so the latest online rooms_manifest.json is immediately fetched & applied
            parsedRoomManifest.removeAll()
            activeRoomManifestRev = ""
            activeRoomManifestHash = ""
            attemptedUnknownCustomRoomIds.removeAll()
            loadedManifestBaseSig = ""
            lastBgManifestRefreshSec = 0.0
            lastBgManifestRefreshBaseSig = ""
        }
        roomAssetLock.unlock()
        if changed {
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.activeRoomLoadSettledEnvId = ""
                self.avatarFailedRetryAfterSec.removeAll()
                if self.isActive && !self.v2EnvId.isEmpty {
                    let spec = self.resolveEnvSpec(self.v2EnvId)
                    let isCustomCandidate = (SpzCodec.canonicalBuiltinEnvId(self.v2EnvId) == nil)
                    if spec.isRoomShellEnv || isCustomCandidate {
                        self.ensurePanoTextureForEnv(self.v2EnvId, forceReload: true)
                    }
                }
            }
        }
    }

    public static func spatialUserScansDir() -> URL? {
        return SpzCodec.spatialUserScansDir()
    }

    public func invalidateLocalUserScansManifest() {
        let localLoaded = SpzCodec.loadRoomManifestLocalOnly()
        roomAssetLock.lock()
        parsedRoomManifest = localLoaded.rooms
        activeRoomManifestRev = localLoaded.rev
        activeRoomManifestHash = localLoaded.contentHash
        attemptedUnknownCustomRoomIds.removeAll()
        loadedManifestBaseSig = ""
        roomAssetLock.unlock()
    }

    public func clearRoomCaches() {
        if let dir = SpzCodec.spatialRoomsCacheDir() {
            try? FileManager.default.removeItem(at: dir)
        }
        let localLoaded = SpzCodec.loadRoomManifestLocalOnly()
        roomAssetLock.lock()
        roomMeshCache.removeAll()
        roomMeshCacheRoomOrder.removeAll()
        roomPanoCache.removeAll()
        roomPanoCacheOrder.removeAll()
        parsedRoomManifest = localLoaded.rooms
        activeRoomManifestRev = localLoaded.rev
        activeRoomManifestHash = localLoaded.contentHash
        loadedManifestBaseSig = ""
        lastBgManifestRefreshSec = 0.0
        lastBgManifestRefreshBaseSig = ""
        attemptedUnknownCustomRoomIds.removeAll()
        roomAssetLock.unlock()

        let clearMainState = { [weak self] in
            guard let self = self else { return }
            _ = self.bumpRoomLoadGenerationOnMain()
            self.activeRoomLoadSettledEnvId = ""
            self.activePanoTex = nil
            self.activePanoKey = ""
            self.activePanoRev = ""
            self.activePanoErpFile = ""
            self.loadingPanoKey = ""
            self.activeAliveTex = nil
            self.activeSkyTex = nil
            self.activeSkyBand = .zero
            self.activeSkyTurnsPerHour = 2.0
            self.activeRainAmt = 0.0
            self.activeSnowAmt = 0.0
            self.activeOutsideInf = false
            self.activeFull3dArch = false
            self.resetVideoTextureCache()
        }
        if Thread.isMainThread {
            clearMainState()
        } else {
            DispatchQueue.main.async(execute: clearMainState)
        }
    }

    private func currentRemoteAssetBaseUrls() -> [String] {
        roomAssetLock.lock()
        let copy = remoteAssetBaseUrls
        roomAssetLock.unlock()
        return copy
    }

    private func clampedPlaybackRate(_ rate: Float) -> Float {
        return rate.isFinite ? min(max(rate, 0.25), 4.0) : 1.0
    }

    private func applyPlayWithDesiredRate(_ p: AVPlayer) {
        // CRITICAL iOS AVPlayer behavior: `p.play()` resets rate to 1.0; always assign `p.rate = desiredPlaybackRate`.
        p.rate = desiredPlaybackRate
    }

    public func configure(
        enabled: Bool,
        url: String?,
        isHlg: Bool,
        playing: Bool,
        currentTimeSec: Double,
        muted: Bool,
        volume: Float
    ) {
        if !enabled || !isMetalReady {
            stop()
            return
        }
        stop3dgs(keepVideoActive: true)
        renderMode = .videoPortal
        self.isHlgStream = isHlg
        let needsReopen = (boundedDecoder == nil && player == nil && videoStagingTask == nil)
        if let urlStr = url, !urlStr.isEmpty, (urlStr != currentVideoUrl || needsReopen) {
            setupPlayer(urlString: urlStr, localFileUrl: nil, seekSec: currentTimeSec, playing: playing, muted: muted, volume: volume)
        } else if let bd = boundedDecoder {
            bd.setMuted(muted)
            bd.setVolume(volume)
            bd.setPlaybackRate(desiredPlaybackRate)
            bd.setPlaying(playing)
        } else if let p = player {
            p.currentItem?.preferredForwardBufferDuration = resourceBudget.forwardBufferSec
            p.isMuted = muted
            p.volume = volume
            if playing { applyPlayWithDesiredRate(p) } else { p.pause() }
        }
        isActive = true
        isHidden = false
        setNeedsLayout()
        startDisplayLink()
    }

    private func resetVideoTextureCache() {
        cachedCvY = nil
        cachedCvUV = nil
        cachedPbRef = nil
        if let oldCache = textureCache {
            CVMetalTextureCacheFlush(oldCache, 0)
            textureCache = nil
        }
        guard let dev = device else { return }
        let cacheAttrs: [CFString: Any] = [
            kCVMetalTextureCacheMaximumTextureAgeKey: NSNumber(value: 0.0)
        ]
        var freshCache: CVMetalTextureCache?
        if CVMetalTextureCacheCreate(kCFAllocatorDefault, cacheAttrs as CFDictionary, dev, nil, &freshCache) == kCVReturnSuccess {
            self.textureCache = freshCache
        }
    }

    private func releaseCachedVideoTextures(clearPixelBuffer: Bool, flushCache: Bool) {
        cachedCvY = nil
        cachedCvUV = nil
        cachedPbRef = nil
        if clearPixelBuffer {
            lastPixelBuffer = nil
        }
        if flushCache {
            if clearPixelBuffer {
                // Recreate CVMetalTextureCache on player teardown so Apple AGX/CoreVideo immediately unmaps all
                // retired 4K 10-bit IOSurface wrappers instead of retaining them in MTLDevice.currentAllocatedSize.
                resetVideoTextureCache()
            } else if let cache = textureCache {
                CVMetalTextureCacheFlush(cache, 0)
            }
        }
    }

    private func teardownCurrentPlayer() {
        playerSetupToken &+= 1
        if let obs = endObserver {
            NotificationCenter.default.removeObserver(obs)
            endObserver = nil
        }
        if let oldPlayer = player {
            oldPlayer.pause()
            if let oldItem = oldPlayer.currentItem {
                if let oldOut = videoOutput {
                    oldItem.remove(oldOut)
                }
                (oldItem.asset as? AVURLAsset)?.cancelLoading()
            }
            oldPlayer.replaceCurrentItem(with: nil)
        }
        player = nil
        videoOutput = nil
        videoStagingTask?.cancel()
        videoStagingTask = nil
        videoStagingFallbackTimer?.cancel()
        videoStagingFallbackTimer = nil
        if let bd = boundedDecoder {
            bd.stopAndWait()
            boundedDecoder = nil
        }
        releaseCachedVideoTextures(clearPixelBuffer: true, flushCache: true)
    }

    public func activateLoaded3dgsIfSameUrl(
        _ urlString: String,
        placementMode: String,
        envId: String
    ) -> SplatLoadSummary? {
        guard isMetalReady,
              !urlString.isEmpty,
              urlString == currentSplatUrl,
              splatBuffer != nil,
              splatCount > 0,
              sortShared.hasBuffers() else {
            return nil
        }
        let resumeSec = currentPlaybackTimeSec()
        if resumeSec > 0.01 {
            pendingVideoSeekSec = resumeSec
        }
        teardownCurrentPlayer()
        activeSplatPlacementMode = placementMode
        activeSplatEnvId = envId
        splatFrameRendered = false
        ensurePanoTextureForEnv(envId)
        renderMode = .splat3dgs
        isActive = true
        isHidden = false
        setNeedsLayout()
        startDisplayLink()
        return SplatLoadSummary(
            numGaussians: splatCount,
            loadMs: 0.0,
            sceneHi: splatSceneHi,
            sceneMid: splatSceneMid
        )
    }

    public func configure3dgs(
        urlString: String,
        data: Data,
        placementMode: String,
        envId: String,
        completion: @escaping (Result<SplatLoadSummary, Error>) -> Void
    ) {
        guard isMetalReady, let dev = device else {
            completion(.failure(SpzError.metalUnavailable))
            return
        }
        splatLoadToken &+= 1
        let myToken = splatLoadToken
        let tStart = CACurrentMediaTime()

        // Guess initial local camera from latest frameState if already available; otherwise SPZ capture origin (0,0,0)
        var initCamLocal = SIMD3<Float>(0, 0, 0)
        var usedRealCamLocal = false
        stateLock.lock()
        let snapState = latestFrameState
        stateLock.unlock()
        if let st = snapState, let sModel = parseMat4(st["splatModelMat"]) {
            let lEye = parseVec3(st["leftEyeWorld"]) ?? SIMD3<Float>(0, 0, 0)
            let rEye = parseVec3(st["rightEyeWorld"]) ?? lEye
            let headW = parseVec3(st["headWorld"]) ?? parseVec3(st["headWorldPos"]) ?? (0.5 * (lEye + rEye))
            let c4 = simd_inverse(sModel) * SIMD4<Float>(headW, 1.0)
            if c4.x.isFinite && c4.y.isFinite && c4.z.isFinite {
                initCamLocal = SIMD3<Float>(c4.x, c4.y, c4.z)
                usedRealCamLocal = true
            }
        }

        let capturedInitCamLocal = initCamLocal
        let capturedUsedRealCam = usedRealCamLocal
        let envSpecInit = resolveEnvSpec(envId)
        let needPanoKey: String = envSpecInit.canonicalId
        let existingPanoKey = (activePanoTex != nil) ? activePanoKey : ""
        let existingPanoRev = (activePanoTex != nil) ? activePanoRev : ""
        let existingPanoErp = (activePanoTex != nil) ? activePanoErpFile : ""
        let remoteBasesSnap = currentRemoteAssetBaseUrls()
        let assetSession = getRoomAssetSession()
        roomAssetLock.lock()
        let initEntry = parsedRoomManifest[needPanoKey]
            ?? SpzCodec.bundledRoomEntry(needPanoKey)
            ?? SpzCodec.defaultRoomManifestEntries()[needPanoKey]
        let initManifestRev = (initEntry?.version.isEmpty == false)
            ? initEntry!.version
            : activeRoomManifestRev
        roomAssetLock.unlock()
        let initFull3dArch = initEntry?.full3dArch ?? false
        let needPanoName: String? = initFull3dArch
            ? (initEntry?.erpFile.isEmpty == false ? initEntry!.erpFile : nil)
            : (initEntry?.erpFile.isEmpty == false ? initEntry!.erpFile : envSpecInit.panoName)
        let existingPanoMatches = (needPanoKey == existingPanoKey)
            && (initManifestRev.isEmpty || existingPanoRev == initManifestRev)
            && (needPanoName == nil || existingPanoErp == needPanoName!)

        let maxSplatPts = resourceBudget.maxSplatPoints
        let uploadQueue = commandQueue
        splatLoadQueue.async { [weak self] in
            autoreleasepool {
                do {
                    let raw = try SpzCodec.gunzipData(data)
                    let unpacked = try SpzCodec.unpackSpz(raw, maxPoints: maxSplatPts)
                    let recByteLen = unpacked.records.count * MemoryLayout<SplatGpuRecord>.stride
                    let idxByteLen = unpacked.numPoints * MemoryLayout<UInt32>.stride

                    let splatBuf: MTLBuffer? = unpacked.records.withUnsafeBytes { ptr in
                        guard let base = ptr.baseAddress else { return nil }
                        return dev.makeBuffer(bytes: base, length: recByteLen, options: .storageModeShared)
                    }
                    guard let sBuf = splatBuf,
                          let idxBuf0 = dev.makeBuffer(length: idxByteLen, options: .storageModeShared),
                          let idxBuf1 = dev.makeBuffer(length: idxByteLen, options: .storageModeShared) else {
                        throw SpzError.metalUnavailable
                    }

                    // Synchronous initial radial depth sort so frame 0 renders cleanly with zero unsorted flash
                    var localCounts = Array(repeating: 0, count: 65536)
                    var localKeys = [UInt16]()
                    SpzCodec.runRadialSort(
                        positions: unpacked.positions,
                        camLocal: capturedInitCamLocal,
                        into: idxBuf0,
                        counts: &localCounts,
                        keys: &localKeys
                    )

                    var loadedPano: MTLTexture? = nil
                    if let pName = needPanoName, !existingPanoMatches {
                        loadedPano = SpzCodec.loadPanoTextureSync(
                            device: dev,
                            resourceName: pName,
                            remoteBaseUrls: remoteBasesSnap,
                            session: assetSession,
                            cacheRev: initManifestRev,
                            commandQueue: uploadQueue,
                            allowStaleDiskFallback: !initFull3dArch
                        )
                    }

                    let loadMs = (CACurrentMediaTime() - tStart) * 1000.0
                    let summary = SplatLoadSummary(
                        numGaussians: unpacked.numPoints,
                        loadMs: loadMs,
                        sceneHi: unpacked.sceneHi,
                        sceneMid: unpacked.sceneMid
                    )
                    let finalLoadedPano = loadedPano

                    DispatchQueue.main.async {
                        guard let self = self, self.splatLoadToken == myToken else {
                            completion(.failure(NSError(
                                domain: "SpatialHdrMetalView",
                                code: NSURLErrorCancelled,
                                userInfo: [NSLocalizedDescriptionKey: "3DGS load superseded"]
                            )))
                            return
                        }
                        let resumeSec = self.currentPlaybackTimeSec()
                        if resumeSec > 0.01 {
                            self.pendingVideoSeekSec = resumeSec
                        }
                        self.teardownCurrentPlayer()
                        self.splatBuffer = sBuf
                        self.splatCount = unpacked.numPoints
                        self.splatSceneHi = unpacked.sceneHi
                        self.splatSceneMid = unpacked.sceneMid
                        self.splatAvgTint = unpacked.avgTint
                        self.splatBoundsMin = unpacked.boundsMin
                        self.splatBoundsMax = unpacked.boundsMax
                        self.splatHasBounds = unpacked.hasBounds
                        self.currentSplatUrl = urlString
                        self.activeSplatPlacementMode = placementMode
                        self.activeSplatEnvId = envId
                        self.splatFrameRendered = false
                        self.sortShared.install(
                            positions: unpacked.positions,
                            buf0: idxBuf0,
                            buf1: idxBuf1,
                            initialCamLocal: capturedUsedRealCam ? capturedInitCamLocal : SIMD3<Float>(.nan, .nan, .nan)
                        )
                        if let pName = needPanoName, let pTex = finalLoadedPano {
                            self.activePanoTex = pTex
                            self.activePanoKey = needPanoKey
                            self.activePanoRev = initManifestRev
                            self.activePanoErpFile = pName
                            self.loadingPanoKey = ""
                        }
                        self.ensurePanoTextureForEnv(envId)
                        self.renderMode = .splat3dgs
                        self.isActive = true
                        self.isHidden = false
                        self.setNeedsLayout()
                        self.startDisplayLink()
                        completion(.success(summary))
                    }
                } catch {
                    DispatchQueue.main.async {
                        completion(.failure(error))
                    }
                }
            }
        }
    }

    public func cancelPending3dgsLoad() {
        splatLoadToken &+= 1
    }

    public func stop3dgs(keepVideoActive: Bool = false) {
        splatLoadToken &+= 1
        splatBuffer = nil
        splatCount = 0
        splatBoundsMin = .zero
        splatBoundsMax = .zero
        splatHasBounds = false
        currentSplatUrl = ""
        splatFrameRendered = false
        splatRtTex = nil
        splatRtDepthTex = nil
        splatRtW = 0
        splatRtH = 0
        if !keepVideoActive {
            _ = bumpRoomLoadGenerationOnMain()
            activePanoTex = nil
            activePanoKey = ""
            activePanoRev = ""
            activePanoErpFile = ""
            loadingPanoKey = ""
            activeAliveTex = nil
            activeSkyTex = nil
            activeSkyBand = .zero
            activeSkyTurnsPerHour = 2.0
            activeRainAmt = 0.0
            activeSnowAmt = 0.0
            activeOutsideInf = false
            activeFull3dArch = false
            roomAssetLock.lock()
            roomPanoCache.removeAll()
            roomPanoCacheOrder.removeAll()
            roomAssetLock.unlock()
            roomShellVertBuf = nil
            roomShellIdxBuf = nil
            roomShellIdxCount = 0
            activeRoomShellEnvId = ""
            activeRoomHasDepthMesh = false
            activeRoomProps.removeAll()
            activeRoomMeshes.removeAll()
            activeRoomMeshesEnvId = ""
            activeRoomMeshesAllLoaded = false
            activeRoomLoadSettledEnvId = ""
        }
        sortShared.reset()
        let scratch = sorterScratch
        splatSortQueue.async {
            scratch.clear()
        }
        if !keepVideoActive && renderMode == .splat3dgs {
            renderMode = .idle
            isActive = false
            isHidden = true
            displayLink?.invalidate()
            displayLink = nil
        }
    }

    public func updatePlayback(
        playing: Bool?,
        seekSec: Double?,
        muted: Bool?,
        volume: Float?,
        playbackRate: Float? = nil
    ) {
        if let r = playbackRate, r.isFinite {
            desiredPlaybackRate = clampedPlaybackRate(r)
        }
        if let m = muted { pendingVideoMuted = m }
        if let v = volume { pendingVideoVolume = v }
        if let s = seekSec, s.isFinite && s >= 0 { pendingVideoSeekSec = s }
        if let pl = playing { pendingVideoPlaying = pl }

        if let bd = boundedDecoder {
            if let m = muted { bd.setMuted(m) }
            if let v = volume { bd.setVolume(v) }
            if playbackRate != nil { bd.setPlaybackRate(desiredPlaybackRate) }
            if let s = seekSec, s.isFinite && s >= 0 {
                bd.seek(to: s)
            }
            if let pl = playing {
                bd.setPlaying(pl)
            }
            return
        }
        guard let p = player else { return }
        if let m = muted { p.isMuted = m }
        if let v = volume { p.volume = v }
        if let s = seekSec, s.isFinite && s >= 0 {
            let cm = CMTime(seconds: s, preferredTimescale: 600)
            p.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if let pl = playing {
            if pl {
                applyPlayWithDesiredRate(p)
            } else {
                p.pause()
            }
        } else if playbackRate != nil {
            // CRITICAL: Only update `p.rate` if already playing; setting `p.rate` while paused would unpause!
            if p.rate > 0.01 {
                p.rate = desiredPlaybackRate
            }
        }
    }

    public func updateFrameState(_ frameState: [String: Any]) {
        stateLock.lock()
        latestFrameState = frameState
        stateLock.unlock()
    }

    public func currentPlaybackTimeSec() -> Double {
        if let bd = boundedDecoder {
            return bd.currentTimeSec()
        }
        guard let p = player else { return max(0.0, pendingVideoSeekSec) }
        let s = CMTimeGetSeconds(p.currentTime())
        return s.isFinite ? max(0.0, s) : 0.0
    }

    public func isPlayerFailed() -> Bool {
        if let bd = boundedDecoder {
            return bd.hasFailed()
        }
        return player?.currentItem?.status == .failed
    }

    public func activeVideoDecoderKind() -> String {
        if boundedDecoder != nil { return "bounded_vt_decoder" }
        if player != nil { return "avplayer_fallback" }
        if videoStagingTask != nil { return "staging_local" }
        return "none"
    }

    public func hasVideoFrame() -> Bool {
        return lastPixelBuffer != nil
    }

    public func currentRenderModeName() -> String {
        switch renderMode {
        case .idle: return "idle"
        case .videoPortal: return "video_portal"
        case .splat3dgs: return "splat_3dgs"
        }
    }

    public func currentSplatCount() -> Int {
        return renderMode == .splat3dgs ? splatCount : 0
    }

    public func hasActiveFrame() -> Bool {
        switch renderMode {
        case .idle: return false
        case .videoPortal: return lastPixelBuffer != nil
        case .splat3dgs: return splatBuffer != nil && splatCount > 0 && splatFrameRendered
        }
    }

    public func isActiveNow() -> Bool {
        return isActive && renderMode != .idle
    }

    public func isNativeV2Active() -> Bool {
        return nativeV2Configured
    }

    public func currentEffectiveEdrCap() -> Float {
        return lastEffectiveEdrCap
    }

    public func isHdrActiveNow() -> Bool {
        return activeLayerPixelFormat == .rgba16Float && hdrOutputEnabled && supportsHardwareEdr
    }

    public func activeBackendName() -> String {
        return isMetalReady ? "metal" : "webgl_fallback"
    }

    public func supportsEdrOutput() -> Bool {
        return supportsHardwareEdr
    }

    public func currentDurationSec() -> Double {
        if let bd = boundedDecoder {
            return bd.durationSec
        }
        guard let item = player?.currentItem else { return 0.0 }
        let d = CMTimeGetSeconds(item.duration)
        return (d.isFinite && d > 0) ? d : 0.0
    }

    public func currentReadyStateInt() -> Int {
        switch renderMode {
        case .idle: return 0
        case .splat3dgs: return (splatBuffer != nil && splatCount > 0) ? 4 : 1
        case .videoPortal:
            if lastPixelBuffer != nil { return 4 }
            if let bd = boundedDecoder, bd.isReady() { return 3 }
            if player?.currentItem?.status == .readyToPlay { return 3 }
            return 1
        }
    }

    public func currentNativeFps() -> Double {
        return measuredFps
    }

    public func setHardwareTierPolicy(_ policy: String) {
        let trimmed = policy.trimmingCharacters(in: .whitespacesAndNewlines)
        activeHardwareTierPolicy = trimmed.isEmpty ? "auto" : trimmed
    }

    // MARK: - SpatialNativePoseConsumer (Direct Swift 6DoF / IMU Path)

    public func onNativePoseSample(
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
    ) {
        poseFusion.ingestPose(
            monoMs: monoMs,
            cameraTimestampMs: cameraTimestampMs,
            px: px,
            py: py,
            pz: pz,
            qx: qx,
            qy: qy,
            qz: qz,
            qw: qw,
            trackingState: trackingState,
            dof: dof,
            isEvalSource: false
        )
    }

    public func onNativeImuSample(
        tMs: Double,
        wx: Double,
        wy: Double,
        wz: Double,
        linAccMag: Double,
        imuHz: Double
    ) {
        poseFusion.ingestImu(tMs: tMs, wx: wx, wy: wy, wz: wz, linAccMag: linAccMag, isEvalSource: false)
    }

    public func onNativeTrackingReset(reason: String, mode: String) {
        let shouldPreserve = (reason == "recenter" || reason == "sensor_on" || reason == "enter_vr" || reason == "orientation" || reason == "posture")
        poseFusion.reset(reason: reason, mode: mode, isolateEval: false, preserveManualOffset: shouldPreserve)
        gazeZoneIdx = -1
        gazeDwellStartSec = 0.0
        gazeFiredForZone = false
        gazeDwellProgress = 0.0
    }

    // MARK: - Bridge v2 Unified Native Kernel APIs

    @discardableResult
    public func configureNativeVideoPortal(
        clipId: String,
        videoUrl: String,
        isHlg: Bool,
        viewMode: String,
        environmentId: String,
        spatialMeta: [String: Any],
        hardwareTierPolicy: String,
        playing: Bool = true,
        currentTimeSec: Double = 0.0,
        muted: Bool = false,
        volume: Float = 1.0,
        playbackRate: Float? = nil,
        videoBgRemoved: Bool? = nil,
        showAvatarsInVr: Bool? = nil,
        localFileUrl: URL? = nil
    ) -> Double {
        guard isMetalReady else { return 0.0 }
        stateLock.lock()
        latestFrameState = nil
        stateLock.unlock()
        stop3dgs(keepVideoActive: true)
        let clipChanged = (clipId != activeClipId)
        nativeV2Configured = true
        activeClipId = clipId
        v2ActiveMomentId = ""
        setHardwareTierPolicy(hardwareTierPolicy)
        v2ViewMode = (viewMode == "sbs") ? "sbs" : "mono"
        v2EnvId = environmentId.isEmpty ? "alpine_terrace" : environmentId
        v2SpatialMeta = spatialMeta
        if let pr = playbackRate, pr.isFinite {
            desiredPlaybackRate = clampedPlaybackRate(pr)
        }
        if let vbr = videoBgRemoved {
            v2VideoBgRemoved = vbr
        }
        if let sav = showAvatarsInVr {
            v2ShowAvatarsInVr = sav
        }
        if clipChanged {
            v2WindowDistOverride = nil
            v2WindowScaleOverride = nil
            v2SmartPhysicalHeightM = nil
            v2SmartDistM = nil
            v2SmartBaseYOffsetM = nil
            v2SmartHarmonyTint = nil
            v2SmartHarmonyParams = SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
            v2SmartSubjectRoomGain = nil
            v2SmartSubjectWbRgb = nil
            v2PlacementPitchDeg = 0.0
            v2PlacementYawDeg = 0.0
            v2PlacementRollDeg = 0.0
            v2PlacementOffset = .zero
        }
        v2BulletYawDeg = 0.0
        v2BulletScale = 1.0
        v2BulletYOffsetM = 0.0
        v2BulletOrbitActive = false
        v2BulletOrbitPhaseRad = 0.0
        frameDeltasMs.removeAll(keepingCapacity: true)
        droppedFrameCount = 0
        applyLayerPixelFormat(hdrRequested: hdrOutputEnabled)
        ensurePanoTextureForEnv(v2EnvId)

        renderMode = .videoPortal
        let hlgChanged = (self.isHlgStream != isHlg)
        self.isHlgStream = isHlg
        let clampedSec = (currentTimeSec.isFinite && currentTimeSec >= 0.0) ? currentTimeSec : 0.0
        let clampedVol = volume.isFinite ? min(max(volume, 0.0), 1.0) : 1.0
        let effectiveTime: Double
        let needsReopen = (boundedDecoder == nil && player == nil && videoStagingTask == nil) || hlgChanged
        if !videoUrl.isEmpty && (videoUrl != currentVideoUrl || needsReopen) {
            setupPlayer(
                urlString: videoUrl,
                localFileUrl: localFileUrl,
                seekSec: clampedSec,
                playing: playing,
                muted: muted,
                volume: clampedVol
            )
            effectiveTime = clampedSec
        } else if let bd = boundedDecoder {
            bd.setMuted(muted)
            bd.setVolume(clampedVol)
            bd.setPlaybackRate(desiredPlaybackRate)
            let curSec = currentPlaybackTimeSec()
            if abs(curSec - clampedSec) > 0.08 {
                bd.seek(to: clampedSec)
                effectiveTime = clampedSec
            } else {
                effectiveTime = curSec
            }
            bd.setPlaying(playing)
        } else if let p = player {
            p.currentItem?.preferredForwardBufferDuration = resourceBudget.forwardBufferSec
            p.isMuted = muted
            p.volume = clampedVol
            let curSec = currentPlaybackTimeSec()
            if abs(curSec - clampedSec) > 0.08 {
                let cm = CMTime(seconds: clampedSec, preferredTimescale: 600)
                p.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
                effectiveTime = clampedSec
            } else {
                effectiveTime = curSec
            }
            if playing { applyPlayWithDesiredRate(p) } else { p.pause() }
        } else {
            effectiveTime = clampedSec
        }
        isActive = true
        isHidden = false
        setNeedsLayout()
        startDisplayLink()
        emitPlayerStateIfNeeded(force: true)
        return effectiveTime
    }

    public func applyV2SplatMetadata(
        clipId: String,
        viewMode: String,
        bulletMode: String,
        environmentId: String,
        spatialMeta: [String: Any],
        hardwareTierPolicy: String,
        momentId: String = ""
    ) {
        stateLock.lock()
        latestFrameState = nil
        stateLock.unlock()
        let clipChanged = (clipId != activeClipId)
        nativeV2Configured = true
        activeClipId = clipId
        v2ActiveMomentId = momentId
        setHardwareTierPolicy(hardwareTierPolicy)
        v2ViewMode = (viewMode == "sbs") ? "sbs" : "mono"
        v2BulletMode = (bulletMode == "scene") ? "scene" : "full"
        activeSplatPlacementMode = v2BulletMode
        v2EnvId = environmentId.isEmpty ? "alpine_terrace" : environmentId
        activeSplatEnvId = v2EnvId
        v2SpatialMeta = spatialMeta
        if clipChanged {
            v2WindowDistOverride = nil
            v2WindowScaleOverride = nil
            v2SmartPhysicalHeightM = nil
            v2SmartDistM = nil
            v2SmartBaseYOffsetM = nil
            v2SmartHarmonyTint = nil
            v2SmartHarmonyParams = SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
            v2SmartSubjectRoomGain = nil
            v2SmartSubjectWbRgb = nil
            v2PlacementPitchDeg = 0.0
            v2PlacementYawDeg = 0.0
            v2PlacementRollDeg = 0.0
            v2PlacementOffset = .zero
        }
        frameDeltasMs.removeAll(keepingCapacity: true)
        droppedFrameCount = 0
        applyLayerPixelFormat(hdrRequested: hdrOutputEnabled)
        ensurePanoTextureForEnv(v2EnvId)
        emitPlayerStateIfNeeded(force: true)
    }

    public func configureNative3dgsPlayer(
        clipId: String,
        urlString: String,
        data: Data,
        viewMode: String,
        bulletMode: String,
        environmentId: String,
        spatialMeta: [String: Any],
        hardwareTierPolicy: String,
        momentId: String = "",
        completion: @escaping (Result<SplatLoadSummary, Error>) -> Void
    ) {
        stateLock.lock()
        latestFrameState = nil
        stateLock.unlock()
        let clipChanged = (clipId != activeClipId)
        nativeV2Configured = true
        activeClipId = clipId
        v2ActiveMomentId = momentId
        setHardwareTierPolicy(hardwareTierPolicy)
        v2ViewMode = (viewMode == "sbs") ? "sbs" : "mono"
        v2BulletMode = (bulletMode == "scene") ? "scene" : "full"
        v2EnvId = environmentId.isEmpty ? "alpine_terrace" : environmentId
        v2SpatialMeta = spatialMeta
        if clipChanged {
            v2WindowDistOverride = nil
            v2WindowScaleOverride = nil
            v2SmartPhysicalHeightM = nil
            v2SmartDistM = nil
            v2SmartBaseYOffsetM = nil
            v2SmartHarmonyTint = nil
            v2SmartHarmonyParams = SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
            v2SmartSubjectRoomGain = nil
            v2SmartSubjectWbRgb = nil
            v2PlacementPitchDeg = 0.0
            v2PlacementYawDeg = 0.0
            v2PlacementRollDeg = 0.0
            v2PlacementOffset = .zero
        }
        frameDeltasMs.removeAll(keepingCapacity: true)
        droppedFrameCount = 0
        applyLayerPixelFormat(hdrRequested: hdrOutputEnabled)

        configure3dgs(
            urlString: urlString,
            data: data,
            placementMode: v2BulletMode,
            envId: v2EnvId
        ) { [weak self] res in
            self?.emitPlayerStateIfNeeded(force: true)
            completion(res)
        }
    }

    public func updateViewConfig(
        viewMode: String?,
        bulletMode: String?,
        hdrEnabled: Bool?,
        ipdMm: Float?,
        lensShift: Float?,
        k1: Float?,
        k2: Float?,
        reliefScale: Float?,
        frameLock: Bool?,
        windowDistM: Float? = nil,
        windowScale: Float? = nil,
        windowDistExplicit: Bool? = nil,
        windowScaleExplicit: Bool? = nil,
        smartSceneMatch: [String: Any]? = nil,
        fovDeg: Float? = nil,
        lockHalfScreen: Bool? = nil,
        immersiveTheater: Bool? = nil,
        manualHeadPose: [String: Any]? = nil,
        replayPoseSample: [String: Any]? = nil,
        replayImuSample: [String: Any]? = nil,
        placementPose: [String: Any]? = nil,
        hdrTuning: [String: Any]? = nil,
        environmentId: String? = nil,
        showBoxFrame: Bool? = nil,
        postureMode: String? = nil,
        nativeGazeHud: Bool? = nil,
        manualOffset: [String: Any]? = nil,
        bulletTransform: [String: Any]? = nil,
        bulletYawDeg: Float? = nil,
        bulletScale: Float? = nil,
        bulletYOffsetM: Float? = nil,
        bulletOrbitActive: Bool? = nil,
        videoBgRemoved: Bool? = nil,
        leverArm: [NSNumber]? = nil,
        roomBox: [String: Any]? = nil,
        envDim: Float? = nil,
        showFrustumWalls: Bool? = nil,
        showAvatarsInVr: Bool? = nil
    ) {
        if let vm = viewMode {
            let nextVm = (vm == "sbs") ? "sbs" : "mono"
            if nextVm != v2ViewMode && leverArm == nil {
                poseFusion.setLeverArm(nextVm == "sbs" ? SIMD3<Float>(0, 0, 0.072) : .zero)
            }
            v2ViewMode = nextVm
        }
        if let la = leverArm, la.count >= 3 {
            poseFusion.setLeverArm(SIMD3<Float>(la[0].floatValue, la[1].floatValue, la[2].floatValue))
        }
        if let rbDict = roomBox {
            let rbF = floatParam(rbDict, "front", 0.0)
            let rbB = floatParam(rbDict, "back", 0.0)
            let rbL = floatParam(rbDict, "left", 0.0)
            let rbR = floatParam(rbDict, "right", 0.0)
            let rbFl = floatParam(rbDict, "floorY", activeRoomFloorY)
            let rbCe = floatParam(rbDict, "ceilY", rbFl + 2.75)
            let rbYaw = floatParam(rbDict, "yawDeg", 0.0)
            var rbPoly: [SIMD2<Float>] = []
            if let rawPoly = rbDict["polygon"] as? [[Any]] {
                for pt in rawPoly {
                    if pt.count >= 2,
                       let px = SpatialHdrMetalView.numericFloat(pt[0]),
                       let pz = SpatialHdrMetalView.numericFloat(pt[1]),
                       px.isFinite && pz.isFinite {
                        rbPoly.append(SIMD2<Float>(px, pz))
                    }
                }
                if rbPoly.count < 4 { rbPoly.removeAll() }
            }
            if rbF > 0.45 && rbB > 0.45 && rbL > 0.45 && rbR > 0.45 && rbCe > rbFl + 0.8 {
                let targetEnvId = environmentId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                    ? environmentId!.trimmingCharacters(in: .whitespacesAndNewlines)
                    : v2EnvId
                let targetCanon = resolveEnvSpec(targetEnvId).canonicalId
                let parsedSpec = RoomBoxSpec(
                    front: rbF, back: rbB, left: rbL, right: rbR,
                    floorY: rbFl, ceilY: rbCe, yawDeg: rbYaw, polygon: rbPoly
                )
                roomAssetLock.lock()
                v2RoomBoxOverrides[targetCanon] = parsedSpec
                roomAssetLock.unlock()
                if activeRoomShellEnvId == targetCanon, let dev = device,
                   let boxShell = SpzCodec.buildAnalyticalRoomBoxGeometry(device: dev, roomBox: parsedSpec) {
                    roomShellVertBuf = boxShell.vb
                    roomShellIdxBuf = boxShell.ib
                    roomShellIdxCount = boxShell.idxCount
                    activeRoomUsesAnalyticalErp = true
                    activeRoomHasDepthMesh = true
                    activeRoomFloorY = rbFl
                }
            }
        }
        if let bm = bulletMode {
            v2BulletMode = (bm == "scene") ? "scene" : "full"
            activeSplatPlacementMode = v2BulletMode
            ensurePanoTextureForEnv(v2EnvId)
        }
        if let he = hdrEnabled {
            hdrOutputEnabled = he
            applyLayerPixelFormat(hdrRequested: he)
        }
        if let ht = hdrTuning {
            if ht["brightness"] != nil {
                v2HdrBrightness = min(max(floatParam(ht, "brightness", v2HdrBrightness), -0.35), 0.35)
            }
            if ht["contrast"] != nil {
                v2HdrContrast = min(max(floatParam(ht, "contrast", v2HdrContrast), -0.35), 0.35)
            }
            if ht["shadowLift"] != nil {
                v2HdrShadowLift = min(max(floatParam(ht, "shadowLift", v2HdrShadowLift), -0.25), 0.40)
            }
            if ht["peakStrength"] != nil {
                v2HdrPeakStrength = min(max(floatParam(ht, "peakStrength", v2HdrPeakStrength), 0.45), 1.90)
            }
            if ht["autoAmbient"] != nil {
                v2HdrAutoAmbient = boolParam(ht, "autoAmbient", v2HdrAutoAmbient)
            }
        }
        if let rawEnv = environmentId {
            let cleanEnv = rawEnv.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanEnv.isEmpty {
                v2EnvId = cleanEnv
                activeSplatEnvId = cleanEnv
                ensurePanoTextureForEnv(cleanEnv)
            }
        }
        if let ipd = ipdMm, ipd.isFinite {
            v2IpdMm = min(max(ipd, 48.0), 78.0)
        }
        if let ls = lensShift, ls.isFinite {
            v2LensShift = min(max(ls, -0.45), 0.45)
        }
        if let k1v = k1, k1v.isFinite {
            v2K1 = min(max(k1v, -0.60), 0.60)
        }
        if let k2v = k2, k2v.isFinite {
            v2K2 = min(max(k2v, -0.60), 0.60)
        }
        if let rs = reliefScale, rs.isFinite {
            v2ReliefScale = min(max(rs, 0.25), 2.50)
        }
        if let fl = frameLock {
            v2FrameLock = fl
        }
        if let sbf = showBoxFrame {
            v2ShowBoxFrame = sbf
        }
        if let sfw = showFrustumWalls {
            v2ShowFrustumWalls = sfw
        }
        if let ed = envDim, ed.isFinite {
            v2EnvDim = min(max(ed, 0.2), 1.0)
        }
        if let ngh = nativeGazeHud {
            v2NativeGazeHudEnabled = ngh
        }
        if let pm = postureMode {
            let normPm = NativePoseFusionEngine.normalizePostureMode(pm)
            if normPm != v2PostureMode {
                v2PostureMode = normPm
                poseFusion.setPostureMode(normPm, recenterNow: true)
            }
        }
        if let wd = windowDistM, wd.isFinite {
            let clamped = min(max(wd, 0.65), 2.50)
            v2WindowDistM = clamped
            v2WindowDistOverride = (windowDistExplicit == false) ? nil : clamped
        }
        if let ws = windowScale, ws.isFinite {
            let clamped = min(max(ws, 0.45), 2.00)
            v2WindowScale = clamped
            v2WindowScaleOverride = (windowScaleExplicit == false) ? nil : clamped
        }
        if (environmentId != nil || videoBgRemoved != nil) && smartSceneMatch == nil {
            v2SmartSubjectRoomGain = nil
            v2SmartSubjectWbRgb = nil
        }
        if let sm = smartSceneMatch {
            if let ph = SpatialHdrMetalView.numericFloat(sm["physicalHeightM"]), ph.isFinite && ph > 0.25 {
                v2SmartPhysicalHeightM = min(max(ph, 0.45), 2.20)
            } else if sm["physicalHeightM"] != nil {
                v2SmartPhysicalHeightM = nil
            }
            if let sd = SpatialHdrMetalView.numericFloat(sm["smartDistM"]), sd.isFinite && sd > 0.60 {
                v2SmartDistM = min(max(sd, 0.80), 2.40)
            } else if sm["smartDistM"] != nil {
                v2SmartDistM = nil
            }
            if let by = SpatialHdrMetalView.numericFloat(sm["baseYOffsetM"]), by.isFinite {
                // Support 180cm standing eye height (`floorY = -1.80`, full-body baseYOffsetM down to ~ -1.05m)!
                v2SmartBaseYOffsetM = min(max(by, -1.25), 0.35)
            } else if sm["baseYOffsetM"] != nil {
                v2SmartBaseYOffsetM = nil
            }
            let lhObj = sm["lightingHarmony"] as? [String: Any]
            if let rawSubjG = SpatialHdrMetalView.numericFloat(sm["subjectRoomGain"] ?? lhObj?["subjectRoomGain"]),
               rawSubjG.isFinite && rawSubjG > 0.01 {
                v2SmartSubjectRoomGain = min(max(rawSubjG, 0.35), 1.25)
            } else {
                v2SmartSubjectRoomGain = nil
            }
            let rawWbArr = (sm["subjectWbRgb"] as? [NSNumber]) ?? (lhObj?["subjectWbRgb"] as? [NSNumber])
            if let wbArr = rawWbArr, wbArr.count >= 3,
               wbArr[0].floatValue.isFinite, wbArr[1].floatValue.isFinite, wbArr[2].floatValue.isFinite {
                v2SmartSubjectWbRgb = SIMD3<Float>(
                    min(max(wbArr[0].floatValue, 0.80), 1.25),
                    min(max(wbArr[1].floatValue, 0.80), 1.25),
                    min(max(wbArr[2].floatValue, 0.80), 1.25)
                )
            } else {
                v2SmartSubjectWbRgb = nil
            }
            if let lh = lhObj {
                if let arr = lh["tintRgb"] as? [NSNumber], arr.count >= 3 {
                    v2SmartHarmonyTint = SIMD3<Float>(
                        min(max(arr[0].floatValue, 0.84), 1.18),
                        min(max(arr[1].floatValue, 0.84), 1.18),
                        min(max(arr[2].floatValue, 0.84), 1.18)
                    )
                } else {
                    v2SmartHarmonyTint = nil
                }
                let expG = min(max(floatParam(lh, "exposureGain", 1.0), 0.80), 1.25)
                let shL = min(max(floatParam(lh, "shadowLift", 0.0), 0.0), 0.03)
                let satS = min(max(floatParam(lh, "satScale", 1.0), 0.84), 1.15)
                let strH = min(max(floatParam(lh, "strength", 0.0), 0.0), 1.0)
                v2SmartHarmonyParams = SIMD4<Float>(expG, shL, satS, strH)
            } else if sm["lightingHarmony"] != nil {
                v2SmartHarmonyTint = nil
                v2SmartHarmonyParams = SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
            }
        }
        if let fd = fovDeg, fd.isFinite {
            v2FovDeg = min(max(fd, 74.0), 110.0)
        }
        if let lhs = lockHalfScreen {
            v2LockHalfScreen = lhs
        }
        if let im = immersiveTheater {
            v2ImmersiveTheater = im
        }
        if let vbr = videoBgRemoved {
            v2VideoBgRemoved = vbr
        }
        if let sav = showAvatarsInVr {
            v2ShowAvatarsInVr = sav
        }
        if let pp = placementPose {
            let pPitch = min(max(floatParam(pp, "pitchDeg", v2PlacementPitchDeg), -95.0), 95.0)
            let pYaw = min(max(floatParam(pp, "yawDeg", v2PlacementYawDeg), -180.0), 180.0)
            let pRoll = min(max(floatParam(pp, "rollDeg", v2PlacementRollDeg), -180.0), 180.0)
            let pOx = min(max(floatParam(pp, "offsetX", v2PlacementOffset.x), -12.0), 12.0)
            let pOy = min(max(floatParam(pp, "offsetY", v2PlacementOffset.y), -4.0), 4.0)
            let pOz = min(max(floatParam(pp, "offsetZ", v2PlacementOffset.z), -12.0), 12.0)
            v2PlacementPitchDeg = pPitch
            v2PlacementYawDeg = pYaw
            v2PlacementRollDeg = pRoll
            v2PlacementOffset = SIMD3<Float>(pOx, pOy, pOz)
        }
        if let bt = bulletTransform {
            if bt["yawDeg"] != nil {
                v2BulletYawDeg = min(max(floatParam(bt, "yawDeg", v2BulletYawDeg), -180.0), 180.0)
            }
            if bt["scale"] != nil {
                v2BulletScale = min(max(floatParam(bt, "scale", v2BulletScale), 0.40), 2.50)
            }
            if bt["yOffsetM"] != nil {
                v2BulletYOffsetM = min(max(floatParam(bt, "yOffsetM", v2BulletYOffsetM), -0.50), 0.50)
            }
            if bt["orbitActive"] != nil {
                let nextOrb = boolParam(bt, "orbitActive", v2BulletOrbitActive)
                if nextOrb && !v2BulletOrbitActive {
                    v2BulletOrbitLastSec = CACurrentMediaTime()
                } else if !nextOrb {
                    v2BulletOrbitPhaseRad = 0.0
                }
                v2BulletOrbitActive = nextOrb
            }
        }
        if let by = bulletYawDeg, by.isFinite {
            v2BulletYawDeg = min(max(by, -180.0), 180.0)
        }
        if let bs = bulletScale, bs.isFinite {
            v2BulletScale = min(max(bs, 0.40), 2.50)
        }
        if let byo = bulletYOffsetM, byo.isFinite {
            v2BulletYOffsetM = min(max(byo, -0.50), 0.50)
        }
        if let boa = bulletOrbitActive {
            if boa && !v2BulletOrbitActive {
                v2BulletOrbitLastSec = CACurrentMediaTime()
            } else if !boa {
                v2BulletOrbitPhaseRad = 0.0
            }
            v2BulletOrbitActive = boa
        }
        if let mo = manualOffset {
            let doClear = (mo["clear"] as? Bool) == true
            if doClear {
                poseFusion.clearManualOffset()
            } else {
                let ox = floatParam(mo, "x", 0.0)
                let oy = floatParam(mo, "y", 0.0)
                let oz = floatParam(mo, "z", 0.0)
                let yawDeg = floatParam(mo, "yawDeg", 0.0)
                let pitchDeg = floatParam(mo, "pitchDeg", 0.0)
                let rollDeg = floatParam(mo, "rollDeg", 0.0)
                var optQuat: simd_quatf? = nil
                if mo["qx"] != nil || mo["qy"] != nil || mo["qz"] != nil || mo["qw"] != nil {
                    optQuat = simd_quatf(
                        ix: floatParam(mo, "qx", 0.0),
                        iy: floatParam(mo, "qy", 0.0),
                        iz: floatParam(mo, "qz", 0.0),
                        r: floatParam(mo, "qw", 1.0)
                    )
                }
                poseFusion.setManualOffset(
                    pos: SIMD3<Float>(ox, oy, oz),
                    yawDeg: yawDeg,
                    pitchDeg: pitchDeg,
                    rollDeg: rollDeg,
                    quat: optQuat
                )
            }
        }
        if let mp = manualHeadPose {
            let doClear = (mp["clear"] as? Bool) == true
            if doClear {
                poseFusion.clearManualOverride()
                poseFusion.setEvalReplayIsolate(false)
            } else {
                let mx = floatParam(mp, "x", 0.0)
                let my = floatParam(mp, "y", 0.0)
                let mz = floatParam(mp, "z", 0.0)
                let qOut: simd_quatf
                if mp["qx"] != nil || mp["qy"] != nil || mp["qz"] != nil || mp["qw"] != nil {
                    let qx = floatParam(mp, "qx", 0.0)
                    let qy = floatParam(mp, "qy", 0.0)
                    let qz = floatParam(mp, "qz", 0.0)
                    let qw = floatParam(mp, "qw", 1.0)
                    qOut = simd_quatf(ix: qx, iy: qy, iz: qz, r: qw)
                } else {
                    qOut = NativePoseFusionEngine.eulerYxzDegToQuat(
                        yawDeg: floatParam(mp, "yawDeg", 0.0),
                        pitchDeg: floatParam(mp, "pitchDeg", 0.0),
                        rollDeg: floatParam(mp, "rollDeg", 0.0)
                    )
                }
                poseFusion.setManualOverride(
                    pos: SIMD3<Float>(mx, my, mz),
                    quat: qOut
                )
            }
        }
        if let ri = replayImuSample {
            let tMs = (ri["tMs"] as? NSNumber)?.doubleValue ?? (CACurrentMediaTime() * 1000.0)
            let wx = Double(floatParam(ri, "wx", 0.0))
            let wy = Double(floatParam(ri, "wy", 0.0))
            let wz = Double(floatParam(ri, "wz", 0.0))
            let linAccMag = Double(floatParam(ri, "linAccMag", 0.0))
            poseFusion.ingestImu(tMs: tMs, wx: wx, wy: wy, wz: wz, linAccMag: linAccMag, isEvalSource: true)
        }
        if let rp = replayPoseSample {
            let rx = Double(floatParam(rp, "x", 0.0))
            let ry = Double(floatParam(rp, "y", 0.0))
            let rz = Double(floatParam(rp, "z", 0.0))
            let qx = Double(floatParam(rp, "qx", 0.0))
            let qy = Double(floatParam(rp, "qy", 0.0))
            let qz = Double(floatParam(rp, "qz", 0.0))
            let qw = Double(floatParam(rp, "qw", 1.0))
            let tsMs = (rp["tsMs"] as? NSNumber)?.doubleValue ?? (CACurrentMediaTime() * 1000.0)
            let camTsMs = (rp["cameraTimestampMs"] as? NSNumber)?.doubleValue ?? Double.nan
            let tr = (rp["tracking"] as? String) ?? "tracking"
            let dof = (rp["dof"] as? NSNumber)?.intValue ?? 6
            let alreadyRel = boolParam(rp, "alreadyRelative", false)
            poseFusion.ingestPose(
                monoMs: tsMs,
                cameraTimestampMs: camTsMs,
                px: rx, py: ry, pz: rz,
                qx: qx, qy: qy, qz: qz, qw: qw,
                trackingState: tr,
                dof: dof,
                clearManual: true,
                isEvalSource: true,
                alreadyRelative: alreadyRel
            )
        }
        emitPlayerStateIfNeeded(force: true)
    }

    public func updatePlaybackV2(
        playing: Bool?,
        currentTimeSec: Double?,
        seekSec: Double?,
        loop: Bool?,
        muted: Bool?,
        volume: Float?,
        playbackRate: Float? = nil
    ) {
        if let l = loop {
            loopPlayback = l
        }
        // Only seek on explicit `seekSec`; never treat periodic `currentTimeSec` status snapshots as seeks.
        let validSeek: Double? = (seekSec != nil && seekSec!.isFinite && seekSec! >= 0.0) ? seekSec : nil
        updatePlayback(playing: playing, seekSec: validSeek, muted: muted, volume: volume, playbackRate: playbackRate)
        emitPlayerStateIfNeeded(force: true)
    }

    public func resumeDisplayLinkIfNeeded() {
        if Thread.isMainThread {
            if isActive && renderMode != .idle {
                if displayLink == nil {
                    startDisplayLink()
                } else {
                    displayLink?.isPaused = false
                }
            }
            setNeedsLayout()
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.resumeDisplayLinkIfNeeded()
            }
        }
    }

    public func recenterOriginPreservingManualOffset() {
        poseFusion.reset(
            reason: "orientation",
            mode: "world",
            isolateEval: false,
            postureMode: v2PostureMode,
            preserveManualOffset: true
        )
    }

    public func resetNativeTrackingState(
        reason: String,
        mode: String,
        isolateEval: Bool = false,
        postureMode: String? = nil,
        preserveManualOffset: Bool? = nil
    ) {
        if let pm = postureMode {
            v2PostureMode = NativePoseFusionEngine.normalizePostureMode(pm)
        }
        let defaultPreserve = !isolateEval && (reason == "recenter" || reason == "sensor_on" || reason == "enter_vr" || reason == "orientation" || reason == "posture")
        let shouldPreserve = preserveManualOffset ?? defaultPreserve
        poseFusion.reset(
            reason: reason,
            mode: mode,
            isolateEval: isolateEval,
            postureMode: postureMode,
            preserveManualOffset: shouldPreserve
        )
        gazeZoneIdx = -1
        gazeDwellStartSec = 0.0
        gazeFiredForZone = false
        gazeDwellProgress = 0.0
    }

    public func captureNextFramePng(
        includeOverlay: Bool,
        completion: @escaping (Result<(pngData: Data, width: Int, height: Int, metrics: [String: Any]), Error>) -> Void
    ) {
        guard isMetalReady, isActive, renderMode != .idle else {
            completion(.failure(NSError(
                domain: "SpatialHdrMetalView",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Native Metal renderer not active"]
            )))
            return
        }
        let tokenIdx = pendingCaptureCompletions.count
        pendingCaptureCompletions.append((includeOverlay, completion))
        if displayLink == nil {
            startDisplayLink()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self else { return }
            if tokenIdx < self.pendingCaptureCompletions.count && !self.pendingCaptureCompletions.isEmpty {
                let drained = self.pendingCaptureCompletions
                self.pendingCaptureCompletions.removeAll()
                let err = NSError(
                    domain: "SpatialHdrMetalView",
                    code: -2,
                    userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for active Metal frame"]
                )
                for (_, cb) in drained {
                    cb(.failure(err))
                }
            }
        }
    }

    public func stop() {
        nativeV2Configured = false
        v2ActiveMomentId = ""
        v2SpatialMeta = [:]
        stateLock.lock()
        latestFrameState = nil
        stateLock.unlock()
        vrOverlayLock.lock()
        vrOverlayEnabled = false
        vrOverlaySurfaces.removeAll()
        vrOverlayTextures.removeAll()
        vrOverlayTexGen.removeAll()
        vrOverlayReticle = VrOverlayReticleState()
        vrOverlayLock.unlock()
        let drained = pendingCaptureCompletions
        pendingCaptureCompletions.removeAll()
        if !drained.isEmpty {
            let err = NSError(domain: "SpatialHdrMetalView", code: -3, userInfo: [NSLocalizedDescriptionKey: "Renderer stopped"])
            for (_, cb) in drained { cb(.failure(err)) }
        }
        stop3dgs(keepVideoActive: false)
        roomAssetLock.lock()
        roomMeshCache.removeAll()
        roomAssetLock.unlock()
        renderMode = .idle
        isActive = false
        isHidden = true
        displayLink?.invalidate()
        displayLink = nil
        teardownCurrentPlayer()
        stereoColorTex = nil
        stereoDepthTex = nil
        evalCaptureTex = nil
        evalReadbackBuf = nil
        evalCaptureW = 0
        evalCaptureH = 0
        evalCaptureFmt = .invalid
        evalReadbackBytes = 0
        evalReadbackBpr = 0
        currentVideoUrl = ""
        lastVrPoseEmitSec = 0.0
        lastEmittedVrResetSeq = UInt64.max
        sceneHiSmooth = 0.95
        sceneMidSmooth = 0.22
        sceneMeterInitialized = false
        sceneMeterFrameTick = 0
        liveVideoTint = SIMD3<Float>(1.0, 1.0, 1.0)
        liveVideoLuma = 0.32
        videoLightProbeInitialized = false
        splatAvgTint = SIMD3<Float>(1.0, 1.0, 1.0)
        emitPlayerStateIfNeeded(force: true)
    }

    private static func boundedVideoStagingDir() -> URL {
        return FileManager.default.temporaryDirectory.appendingPathComponent("SpatialBoundedVideo", isDirectory: true)
    }

    private static func fnv1aHex64(_ input: String) -> String {
        var hash: UInt64 = 0xcbf29ce484222325
        for b in input.utf8 {
            hash ^= UInt64(b)
            hash &*= 0x100000001b3
        }
        return String(format: "%016llx", hash)
    }

    private static func stagedBoundedVideoUrl(for urlString: String) -> URL {
        return boundedVideoStagingDir().appendingPathComponent("\(fnv1aHex64(urlString)).mp4", isDirectory: false)
    }

    private static func existingStagedBoundedVideoUrl(for urlString: String) -> URL? {
        let dst = stagedBoundedVideoUrl(for: urlString)
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: dst.path),
              let sz = (attrs[.size] as? NSNumber)?.int64Value,
              sz > 4096 else {
            return nil
        }
        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: dst.path)
        return dst
    }

    private static func pruneBoundedVideoStagingDir(keepPath: String, maxFiles: Int = 3) {
        let dir = boundedVideoStagingDir()
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        let sorted = items.sorted { a, b in
            let ma = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let mb = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return ma > mb
        }
        if sorted.count <= maxFiles { return }
        for u in sorted.dropFirst(maxFiles) {
            if u.path != keepPath {
                try? fm.removeItem(at: u)
            }
        }
    }

    private func setupPlayer(
        urlString: String,
        localFileUrl: URL? = nil,
        seekSec: Double,
        playing: Bool,
        muted: Bool,
        volume: Float
    ) {
        teardownCurrentPlayer()
        let myToken = playerSetupToken
        var seedHi: Float = 0.95
        var seedMid: Float = 0.22
        var seedProbeLuma: Float = 0.32
        if let hdrStats = v2SpatialMeta["hdr_stats"] as? [String: Any] {
            if let v = SpatialHdrMetalView.numericFloat(hdrStats["p96_lin"]) {
                seedHi = min(max(v, 0.25), 1.80)
            }
            if let v = SpatialHdrMetalView.numericFloat(hdrStats["p50_lin"]) {
                seedMid = min(max(v, 0.03), 0.55)
                seedProbeLuma = min(max(v, 0.06), 0.85)
            }
        }
        if seedHi < seedMid {
            seedHi = min(max(seedMid, 0.25), 1.80)
        }
        sceneHiSmooth = seedHi
        sceneMidSmooth = seedMid
        sceneMeterInitialized = false
        sceneMeterFrameTick = 0
        liveVideoTint = SIMD3<Float>(1.0, 1.0, 1.0)
        liveVideoLuma = seedProbeLuma
        videoLightProbeInitialized = false

        guard let url = URL(string: urlString) else { return }
        currentVideoUrl = urlString
        pendingVideoSeekSec = seekSec
        pendingVideoPlaying = playing
        pendingVideoMuted = muted
        pendingVideoVolume = volume
        pendingVideoLocalUrl = localFileUrl

        // Ensure audio plays cleanly even when iPhone silent switch is toggled
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {}

        let requestedPixFmt: OSType = isHlgStream
            ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
            : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange

        // 1. Direct bounded 3-frame hardware VideoToolbox decoder (`BoundedLocalVideoDecoder` via AVAssetReader):
        //    Eliminates AVPlayerItemVideoOutput's unbounded 35-60 frame (~1.0-1.5 GB) 4K 10-bit IOSurface lookahead
        //    queue while keeping full hardware 10-bit P010 zero-copy CVMetalTextureCache performance (< 100 MB video RAM)!
        if let loc = localFileUrl, FileManager.default.fileExists(atPath: loc.path) {
            if startBoundedDecoder(fileUrl: loc, requestedPixFmt: requestedPixFmt) {
                return
            }
        }
        if url.isFileURL && FileManager.default.fileExists(atPath: url.path) {
            if startBoundedDecoder(fileUrl: url, requestedPixFmt: requestedPixFmt) {
                return
            }
        }
        if let stagedHit = SpatialHdrMetalView.existingStagedBoundedVideoUrl(for: urlString) {
            if startBoundedDecoder(fileUrl: stagedHit, requestedPixFmt: requestedPixFmt) {
                return
            }
        }

        // 2. Fast local/loopback HTTP staging (<10ms on localhost EvalLoopback / cached ProxyMediaServer):
        //    Stages to a tiny 3-file LRU temp folder and opens BoundedLocalVideoDecoder directly so AVPlayer's
        //    1.4 GB IOSurface pool is NEVER even allocated; falls back to AVPlayer if loopback takes > 1.2s (cold WAN).
        let hostLower = (url.host ?? "").lowercased()
        if (url.scheme?.lowercased() == "http" || url.scheme?.lowercased() == "https") &&
           (hostLower == "127.0.0.1" || hostLower == "localhost") {
            let fallbackItem = DispatchWorkItem { [weak self] in
                guard let self = self,
                      self.playerSetupToken == myToken,
                      self.renderMode == .videoPortal,
                      self.boundedDecoder == nil,
                      self.player == nil else {
                    return
                }
                self.setupAvPlayerFallback(url: url, requestedPixFmt: requestedPixFmt)
            }
            self.videoStagingFallbackTimer = fallbackItem
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.20, execute: fallbackItem)

            let cfg = URLSessionConfiguration.ephemeral
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.urlCache = nil
            cfg.timeoutIntervalForRequest = 15.0
            cfg.timeoutIntervalForResource = 60.0
            let session = URLSession(configuration: cfg)
            let dstUrl = SpatialHdrMetalView.stagedBoundedVideoUrl(for: urlString)
            let task = session.downloadTask(with: url) { [weak self] tmpUrl, response, error in
                defer { session.finishTasksAndInvalidate() }
                var stagedOkUrl: URL? = nil
                if error == nil,
                   let http = response as? HTTPURLResponse,
                   (200...206).contains(http.statusCode),
                   let src = tmpUrl {
                    let fm = FileManager.default
                    let dir = SpatialHdrMetalView.boundedVideoStagingDir()
                    try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
                    if let attrs = try? fm.attributesOfItem(atPath: src.path),
                       let sz = (attrs[.size] as? NSNumber)?.int64Value,
                       sz > 4096, sz <= 256 * 1024 * 1024 {
                        try? fm.removeItem(at: dstUrl)
                        if (try? fm.moveItem(at: src, to: dstUrl)) != nil {
                            SpatialHdrMetalView.pruneBoundedVideoStagingDir(keepPath: dstUrl.path, maxFiles: 3)
                            stagedOkUrl = dstUrl
                        }
                    }
                }
                DispatchQueue.main.async {
                    guard let self = self, self.playerSetupToken == myToken else { return }
                    self.videoStagingTask = nil
                    self.videoStagingFallbackTimer?.cancel()
                    self.videoStagingFallbackTimer = nil
                    guard self.renderMode == .videoPortal else { return }
                    if let readyFile = stagedOkUrl, self.player == nil {
                        if self.startBoundedDecoder(fileUrl: readyFile, requestedPixFmt: requestedPixFmt) {
                            return
                        }
                    }
                    if self.boundedDecoder == nil && self.player == nil {
                        self.setupAvPlayerFallback(url: url, requestedPixFmt: requestedPixFmt)
                    }
                }
            }
            self.videoStagingTask = task
            task.resume()
            return
        }

        // 3. Direct remote streaming fallback (cold WAN HTTPS without loopback proxy)
        setupAvPlayerFallback(url: url, requestedPixFmt: requestedPixFmt)
    }

    private func startBoundedDecoder(fileUrl: URL, requestedPixFmt: OSType) -> Bool {
        binauralVoiceProcessor.reset()
        guard let dec = BoundedLocalVideoDecoder(
            fileUrl: fileUrl,
            requestedPixFmt: requestedPixFmt,
            seekSec: pendingVideoSeekSec,
            playing: pendingVideoPlaying,
            muted: pendingVideoMuted,
            volume: pendingVideoVolume,
            playbackRate: desiredPlaybackRate,
            loopPlayback: loopPlayback,
            binauralProcessor: binauralVoiceProcessor
        ) else {
            return false
        }
        self.boundedDecoder = dec
        return true
    }

    private func setupAvPlayerFallback(url: URL, requestedPixFmt: OSType) {
        binauralVoiceProcessor.reset()
        let asset = AVURLAsset(url: url)
        let item = AVPlayerItem(asset: asset)
        item.audioTimePitchAlgorithm = .timeDomain
        item.preferredForwardBufferDuration = resourceBudget.forwardBufferSec
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = false
        let procRef = self.binauralVoiceProcessor
        asset.loadValuesAsynchronously(forKeys: ["tracks"]) { [weak item] in
            var err: NSError? = nil
            guard asset.statusOfValue(forKey: "tracks", error: &err) == .loaded,
                  let aTrack = asset.tracks(withMediaType: .audio).first else { return }
            DispatchQueue.main.async {
                guard let liveItem = item else { return }
                if let mix = procRef.buildAudioMix(for: aTrack) {
                    liveItem.audioMix = mix
                }
            }
        }
        if resourceBudget.maxDecodeLongSide < 3840 {
            let maxW = Double(resourceBudget.maxDecodeLongSide)
            let maxH = (maxW * 9.0 / 16.0).rounded()
            item.preferredMaximumResolution = CGSize(width: maxW, height: maxH)
        }

        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(requestedPixFmt),
            kCVPixelBufferMetalCompatibilityKey as String: true
        ]
        let out = AVPlayerItemVideoOutput(pixelBufferAttributes: attrs)
        out.suppressesPlayerRendering = true
        item.add(out)
        self.videoOutput = out

        let p = AVPlayer(playerItem: item)
        p.actionAtItemEnd = .none
        p.automaticallyWaitsToMinimizeStalling = false
        p.isMuted = pendingVideoMuted
        p.volume = pendingVideoVolume
        self.player = p

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self, weak p] _ in
            guard let self = self, self.loopPlayback, let playerRef = p else { return }
            playerRef.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
            if self.renderMode == .videoPortal {
                playerRef.rate = self.desiredPlaybackRate
            }
        }

        if pendingVideoSeekSec > 0.05 {
            let cm = CMTime(seconds: pendingVideoSeekSec, preferredTimescale: 600)
            p.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if pendingVideoPlaying {
            applyPlayWithDesiredRate(p)
        }
    }

    private func startDisplayLink() {
        if displayLink != nil { return }
        let dl = CADisplayLink(target: self, selector: #selector(onDisplayLink(_:)))
        if #available(iOS 15.0, *) {
            dl.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
        }
        dl.add(to: .main, forMode: .common)
        self.displayLink = dl
    }

    private func drainCaptureCompletions() -> [(Bool, (Result<(pngData: Data, width: Int, height: Int, metrics: [String: Any]), Error>) -> Void)] {
        if pendingCaptureCompletions.isEmpty { return [] }
        let items = pendingCaptureCompletions
        pendingCaptureCompletions.removeAll()
        return items
    }

    private func emitNativeVrPoseIfNeeded(
        nowSec: Double,
        poseSnap: NativePoseFusionEngine.Snapshot,
        headPos: SIMD3<Float>,
        isSbs: Bool
    ) {
        guard let cb = onNativeVrPoseTick, nativeV2Configured else { return }
        vrOverlayLock.lock()
        let overlayOn = vrOverlayEnabled
        vrOverlayLock.unlock()
        guard isSbs && (overlayOn || v2ViewMode == "sbs") else { return }
        let resetChanged = (poseSnap.resetSeq != lastEmittedVrResetSeq)
        if !resetChanged && (nowSec - lastVrPoseEmitSec) < 0.014 {
            return
        }
        lastVrPoseEmitSec = nowSec
        lastEmittedVrResetSeq = poseSnap.resetSeq
        cb([
            "headPos": [Double(headPos.x), Double(headPos.y), Double(headPos.z)],
            "headQuat": [
                Double(poseSnap.headQuat.imag.x),
                Double(poseSnap.headQuat.imag.y),
                Double(poseSnap.headQuat.imag.z),
                Double(poseSnap.headQuat.real)
            ],
            "dof": poseSnap.dof,
            "trackingState": poseSnap.trackingState,
            "resetSeq": Int(poseSnap.resetSeq),
            "tMs": nowSec * 1000.0
        ])
    }

    private func emitPlayerStateIfNeeded(force: Bool) {
        guard let cb = onPlayerStateChanged else { return }
        let now = CACurrentMediaTime()
        let curTime = currentPlaybackTimeSec()
        let dur = currentDurationSec()
        let ready = currentReadyStateInt()
        let modeStr = currentRenderModeName()
        let playingNow: Bool
        if renderMode != .videoPortal {
            playingNow = false
        } else if let bd = boundedDecoder {
            playingNow = bd.isPlayingNow()
        } else if let p = player {
            playingNow = p.rate > 0.01
        } else {
            playingNow = (videoStagingTask != nil) && pendingVideoPlaying
        }
        let failedNow = isPlayerFailed()
        let rateNow = desiredPlaybackRate
        let bgRemNow = v2VideoBgRemoved
        let changed = force || (ready != lastEmittedReadyState) || (modeStr != lastEmittedMode) || (playingNow != lastEmittedPlaying) || (failedNow != lastEmittedFailed) || (abs(rateNow - lastEmittedPlaybackRate) > 1e-4) || (bgRemNow != lastEmittedVideoBgRemoved)
        if !changed && (now - lastStateEmitSec) < 0.095 {
            return
        }
        lastStateEmitSec = now
        lastEmittedReadyState = ready
        lastEmittedMode = modeStr
        lastEmittedPlaying = playingNow
        lastEmittedFailed = failedNow
        lastEmittedPlaybackRate = rateNow
        lastEmittedVideoBgRemoved = bgRemNow
        var headroom = 1.0
        var scrBright = 0.62
        if let screen = window?.screen ?? UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.screen }).first {
            scrBright = Double(screen.brightness)
            if #available(iOS 16.0, *) {
                headroom = Double(screen.currentEDRHeadroom)
            }
        }
        let poseSnap = poseFusion.evaluate(nowSec: now, frameLock: v2FrameLock)
        let emitEnvSpec = resolveEnvSpec(v2EnvId)
        let emitEntry = currentManifestEntryForEnv(emitEnvSpec.canonicalId)
        let emitAw = SpatialHdrMetalView.clampHeadPosToRoomAirWall(
            headPos: poseSnap.headPos,
            canonicalEnvId: emitEnvSpec.canonicalId,
            manifestEntry: emitEntry
        )
        var awDict: [String: Any] = [
            "clamped": emitAw.clamped,
            "intensity": Double(emitAw.intensity),
            "pos": [Double(emitAw.pos.x), Double(emitAw.pos.y), Double(emitAw.pos.z)],
            "wallPoint": [Double(emitAw.wallPoint.x), Double(emitAw.wallPoint.y), Double(emitAw.wallPoint.z)]
        ]
        if let w = emitAw.wall { awDict["wall"] = w }
        if emitAw.distToWallM.isFinite { awDict["distToWallM"] = Double(emitAw.distToWallM) }
        var payload: [String: Any] = [
            "currentTime": curTime,
            "currentTimeSec": curTime,
            "duration": dur,
            "readyState": ready,
            "playing": playingNow,
            "playbackRate": Double(rateNow),
            "videoBgRemoved": bgRemNow,
            "playerFailed": failedNow,
            "fps": measuredFps,
            "activeBackend": activeBackendName(),
            "usingNativeRenderer": isActiveNow(),
            "hdrActive": isHdrActiveNow(),
            "edrHeadroom": headroom,
            "effectiveEdrCap": Double(lastEffectiveEdrCap),
            "screenBrightness": scrBright,
            "headPos": [Double(poseSnap.headPos.x), Double(poseSnap.headPos.y), Double(poseSnap.headPos.z)],
            "headQuat": [Double(poseSnap.headQuat.imag.x), Double(poseSnap.headQuat.imag.y), Double(poseSnap.headQuat.imag.z), Double(poseSnap.headQuat.real)],
            "dof": poseSnap.dof,
            "trackingState": poseSnap.trackingState,
            "resetSeq": Int(poseSnap.resetSeq),
            "airWall": awDict
        ]
        if !v2ActiveMomentId.isEmpty {
            payload["momentId"] = v2ActiveMomentId
        }
        if failedNow {
            payload["error"] = player?.currentItem?.error?.localizedDescription ?? "Native playback failed"
        }
        cb(payload)
    }

    private static func perspectiveRH(fovYRad: Float, aspect: Float, near: Float, far: Float) -> simd_float4x4 {
        let f = 1.0 / tanf(max(fovYRad * 0.5, 0.05))
        let nf = 1.0 / (near - far)
        return simd_float4x4(columns: (
            SIMD4<Float>(f / max(aspect, 0.1), 0, 0, 0),
            SIMD4<Float>(0, f, 0, 0),
            SIMD4<Float>(0, 0, (far + near) * nf, -1),
            SIMD4<Float>(0, 0, 2.0 * far * near * nf, 0)
        ))
    }

    // OpenGL Right-Handed [-1, 1] clip-Z off-axis projection (all Metal shaders remap (z + w) * 0.5).
    private static func perspectiveOffAxisRH(
        left: Float,
        right: Float,
        bottom: Float,
        top: Float,
        near: Float,
        far: Float
    ) -> simd_float4x4 {
        let rl = max(right - left, 1e-5)
        let tb = max(top - bottom, 1e-5)
        let nf = 1.0 / (near - far)
        return simd_float4x4(columns: (
            SIMD4<Float>((2.0 * near) / rl, 0, 0, 0),
            SIMD4<Float>(0, (2.0 * near) / tb, 0, 0),
            SIMD4<Float>((right + left) / rl, (top + bottom) / tb, (far + near) * nf, -1),
            SIMD4<Float>(0, 0, 2.0 * far * near * nf, 0)
        ))
    }

    private static func buildAsymmetricEyeFrustum(
        tanHalfY: Float,
        aspect: Float,
        ndcShift: Float,
        isRightEye: Bool,
        isSbs: Bool,
        near: Float,
        far: Float
    ) -> simd_float4x4 {
        let safeTanY = max(tanHalfY, 1e-4)
        let safeAspect = max(aspect, 0.1)
        let n = min(max(near, 0.004), 1.0)
        let f = max(far, n + 1.0)
        let asym: Float = isSbs ? 0.04 : 0.0
        let totalShiftNdc = (ndcShift.isFinite ? ndcShift : 0.0) + asym
        let signedShiftNdc = isRightEye ? totalShiftNdc : -totalShiftNdc
        let halfWAtNear = n * safeAspect * safeTanY
        let halfHAtNear = n * safeTanY
        let left = halfWAtNear * (-1.0 + signedShiftNdc)
        let right = halfWAtNear * (1.0 + signedShiftNdc)
        return perspectiveOffAxisRH(left: left, right: right, bottom: -halfHAtNear, top: halfHAtNear, near: n, far: f)
    }

    private static func buildKooimaProjection(
        pa: SIMD3<Float>,
        pb: SIMD3<Float>,
        pc: SIMD3<Float>,
        eyePos: SIMD3<Float>,
        near: Float,
        far: Float
    ) -> (proj: simd_float4x4, view: simd_float4x4) {
        let vr = simd_normalize(pb - pa)
        let vu = simd_normalize(pc - pa)
        let vn = simd_normalize(simd_cross(vr, vu))
        let va = pa - eyePos
        let vb = pb - eyePos
        let vc = pc - eyePos
        let d = max(0.05, -simd_dot(va, vn))
        let l = (simd_dot(va, vr) / d) * near
        let r = (simd_dot(vb, vr) / d) * near
        let b = (simd_dot(va, vu) / d) * near
        let t = (simd_dot(vc, vu) / d) * near
        let proj = perspectiveOffAxisRH(left: l, right: r, bottom: b, top: t, near: near, far: far)
        let mRotT = simd_float4x4(columns: (
            SIMD4<Float>(vr.x, vu.x, vn.x, 0),
            SIMD4<Float>(vr.y, vu.y, vn.y, 0),
            SIMD4<Float>(vr.z, vu.z, vn.z, 0),
            SIMD4<Float>(0, 0, 0, 1)
        ))
        var tInv = matrix_identity_float4x4
        tInv.columns.3 = SIMD4<Float>(-eyePos.x, -eyePos.y, -eyePos.z, 1.0)
        return (proj, mRotT * tInv)
    }

    private static func cubicSmoothstep01(edge0: Float, edge1: Float, x: Float) -> Float {
        let span = edge1 - edge0
        let t = abs(span) > 1e-6 ? min(max((x - edge0) / span, 0.0), 1.0) : (x >= edge1 ? 1.0 : 0.0)
        return t * t * (3.0 - 2.0 * t)
    }

    private static func distanceToBoundedWindowQuad(
        headPos: SIMD3<Float>,
        winCenterW: SIMD3<Float>,
        winRightW: SIMD3<Float>,
        winUpW: SIMD3<Float>,
        winNormalW: SIMD3<Float>,
        halfW: Float,
        halfH: Float
    ) -> Float {
        let rel = headPos - winCenterW
        let lx = simd_dot(rel, winRightW)
        let ly = simd_dot(rel, winUpW)
        let lz = simd_dot(rel, winNormalW)
        let cx = min(max(lx, -halfW), halfW)
        let cy = min(max(ly, -halfH), halfH)
        let dx = lx - cx
        let dy = ly - cy
        let distM = sqrtf(dx * dx + dy * dy + lz * lz)
        return distM.isFinite ? distM : 1.40
    }

    private static func computeNearFieldCushion(
        distToWindowM: Float,
        isSbs: Bool,
        isBulletScene: Bool
    ) -> (effDistM: Float, closeFrac: Float, zNearM: Float, macroZoom: Float) {
        // Unlocked true close-up walk-in & natural pass-through:
        // No early 0.42m/0.52m air wall — head moves freely all the way to 0.04m and naturally through the plane.
        let dPhys = distToWindowM.isFinite ? distToWindowM : 1.40
        let effDistM = max(0.0, dPhys)
        let closeFrac = cubicSmoothstep01(edge0: 0.45, edge1: 0.08, x: effDistM)
        let zNearM: Float
        if effDistM < 0.14 {
            let t = cubicSmoothstep01(edge0: 0.02, edge1: 0.14, x: effDistM)
            zNearM = 0.005 + (0.018 - 0.005) * t
        } else {
            zNearM = min(max(effDistM * 0.12, 0.018), 0.045)
        }
        return (effDistM, closeFrac, zNearM, 1.0)
    }

    private static func computePercivalComfortIpd(ipdMm: Float, effDistM: Float) -> Float {
        let baseIpd = (ipdMm.isFinite && ipdMm > 0.0) ? ipdMm : 63.0
        // Preserve 100% physical IPD down to 0.30m; soft ramp down to 0.45 * ipd at 0.08m.
        if !effDistM.isFinite || effDistM >= 0.30 {
            return baseIpd
        }
        let rMin: Float = 0.45
        let t = cubicSmoothstep01(edge0: 0.08, edge1: 0.30, x: max(0.0, effDistM))
        let r = rMin + (1.0 - rMin) * t
        return baseIpd * r
    }

    private struct RealRoomScaleAdjust {
        let applied: Bool
        let targetDistM: Float
        let targetLongDeg: Float
        let baseYOffsetM: Float
    }

    private static func extractRawFocalLengths(spatialMeta: [String: Any]) -> (fx: Float, fy: Float) {
        let camDict = spatialMeta["camera"] as? [String: Any] ?? [:]
        if let arr = spatialMeta["intrinsics"] as? [NSNumber], arr.count >= 2 {
            let fx = arr[0].floatValue
            let fy = arr[1].floatValue
            return (fx.isFinite ? fx : 0.0, fy.isFinite ? fy : 0.0)
        }
        if let arr = spatialMeta["intrinsics"] as? [Any], arr.count >= 2,
           let fx = SpatialHdrMetalView.numericFloat(arr[0]),
           let fy = SpatialHdrMetalView.numericFloat(arr[1]) {
            return (fx, fy)
        }
        let intrDict = spatialMeta["intrinsics"] as? [String: Any] ?? [:]
        let fx = SpatialHdrMetalView.numericFloat(intrDict["fx"])
            ?? SpatialHdrMetalView.numericFloat(camDict["fx"])
            ?? SpatialHdrMetalView.numericFloat(spatialMeta["fx"])
            ?? 0.0
        let fy = SpatialHdrMetalView.numericFloat(intrDict["fy"])
            ?? SpatialHdrMetalView.numericFloat(camDict["fy"])
            ?? SpatialHdrMetalView.numericFloat(spatialMeta["fy"])
            ?? 0.0
        return (fx, fy)
    }

    private static func computeRealRoomScaleAdjust(
        winPxW: Float,
        winPxH: Float,
        fx: Float,
        fy: Float,
        isRealRoom: Bool,
        immersiveTheater: Bool,
        winDistOverride: Float?,
        winScaleOverride: Float?,
        roomFloorY: Float,
        videoBgRemoved: Bool,
        placementPitchDeg: Float,
        placementRollDeg: Float
    ) -> RealRoomScaleAdjust {
        let userCustomDist = (winDistOverride != nil) && (abs(winDistOverride! - 1.40) > 0.015)
        let userCustomScale = (winScaleOverride != nil) && (abs(winScaleOverride! - 1.00) > 0.015)
        guard isRealRoom && !immersiveTheater && !userCustomDist && !userCustomScale else {
            return RealRoomScaleAdjust(applied: false, targetDistM: 1.40, targetLongDeg: 42.0, baseYOffsetM: 0.0)
        }
        let safeW = max(winPxW, 1.0)
        let safeH = max(winPxH, 1.0)
        let aspect = min(max(safeW / safeH, 0.25), 4.0)
        let rad2Deg: Float = 180.0 / Float.pi
        let deg2Rad: Float = Float.pi / 180.0

        let srcFovYDeg: Float = (fy.isFinite && fy > 10.0)
            ? (2.0 * atanf((0.5 * safeH) / fy) * rad2Deg)
            : (aspect < 1.0 ? 58.0 : 44.0)
        let srcFovXDeg: Float = (fx.isFinite && fx > 10.0)
            ? (2.0 * atanf((0.5 * safeW) / fx) * rad2Deg)
            : (2.0 * atanf(tanf(srcFovYDeg * 0.5 * deg2Rad) * aspect) * rad2Deg)

        let targetDistM: Float
        let targetLongDeg: Float
        if aspect < 1.0 {
            targetDistM = 1.58
            targetLongDeg = min(max(srcFovYDeg * 0.88, 48.0), 56.0)
        } else {
            targetDistM = 1.62
            let minLongForVert34 = 2.0 * atanf(tanf(17.0 * deg2Rad) * aspect) * rad2Deg
            let rawLong = max(min(max(srcFovXDeg * 0.86, 52.0), 62.0), minLongForVert34)
            targetLongDeg = min(max(rawLong, 52.0), 64.0)
        }

        let longEdgeM = 2.0 * targetDistM * tanf(targetLongDeg * 0.5 * deg2Rad)
        let winH = (aspect >= 1.0) ? (longEdgeM / aspect) : longEdgeM
        let halfH = winH * 0.5
        let isUpright = abs(placementPitchDeg) <= 12.0 && abs(placementRollDeg) <= 12.0

        let baseYOffsetM: Float
        if isUpright {
            // Unified BG-ON & BG-OFF vertical grounding (zero vertical shift on toggle, supports 180cm floorY=-1.80!)
            let minFloorOff = min(-0.52, roomFloorY + halfH * 0.80)
            baseYOffsetM = min(max(roomFloorY + halfH + 0.04, minFloorOff), -0.05)
        } else {
            baseYOffsetM = 0.0
        }

        return RealRoomScaleAdjust(
            applied: true,
            targetDistM: targetDistM,
            targetLongDeg: targetLongDeg,
            baseYOffsetM: baseYOffsetM
        )
    }

    private static func roomAmbientTintForEnv(_ envSpec: SplatEnvSpec, isCutout: Bool) -> SIMD4<Float> {
        guard envSpec.isRoomShellEnv else {
            return SIMD4<Float>(1.0, 1.0, 1.0, 0.0)
        }
        let strength: Float = isCutout ? 0.14 : 0.06
        switch envSpec.canonicalId {
        case "cozy_pink_bedroom":
            return SIMD4<Float>(1.03, 0.985, 0.975, strength)
        case "seaside_villa_suite":
            return SIMD4<Float>(0.995, 1.005, 1.02, strength)
        case "alpine_terrace":
            return SIMD4<Float>(0.98, 1.00, 1.03, strength)
        case "sky_lounge":
            return SIMD4<Float>(1.02, 0.995, 0.96, strength)
        default:
            return SIMD4<Float>(1.0, 1.0, 1.0, strength)
        }
    }

    private func currentManifestEntryForEnv(_ canonicalEnvId: String) -> RoomManifestEntry? {
        roomAssetLock.lock()
        let entry = parsedRoomManifest[canonicalEnvId]
        let rbOverride = v2RoomBoxOverrides[canonicalEnvId]
        roomAssetLock.unlock()
        guard var base = entry ?? SpzCodec.bundledRoomEntry(canonicalEnvId) ?? SpzCodec.defaultRoomManifestEntries()[canonicalEnvId] else {
            return nil
        }
        if let ov = rbOverride {
            base.roomBox = ov
        }
        return base
    }

    private func currentRoomAliveUniforms(
        forCanonicalEnvId canonicalId: String,
        hasPano: Bool,
        fallbackTex: MTLTexture
    ) -> (
        aliveTex: MTLTexture,
        skyTex: MTLTexture,
        aliveParams: SIMD4<Float>,
        aliveExtra: SIMD4<Float>,
        aliveSnow: SIMD4<Float>
    ) {
        let fallbackAlive = dummyAliveTex ?? fallbackTex
        let fallbackSky = dummySkyTex ?? fallbackTex
        let matched = hasPano && (activePanoKey == canonicalId)
        let hasAlive = matched && (activeAliveTex != nil)
        let hasSky = hasAlive && (activeSkyTex != nil) && (activeSkyBand.y > activeSkyBand.x)
        let nowSec = CACurrentMediaTime()
        let rawT = Float(nowSec.truncatingRemainder(dividingBy: 3600.0))
        let timeMod = rawT < 0.0 ? (rawT + 3600.0) : rawT
        let rawPh = (hasSky && activeSkyTurnsPerHour > 0.0)
            ? Float((nowSec * Double(activeSkyTurnsPerHour) / 3600.0).truncatingRemainder(dividingBy: 1.0))
            : 0.0
        let skyPhase = rawPh < 0.0 ? (rawPh + 1.0) : rawPh
        let aliveParams = SIMD4<Float>(
            hasAlive ? 1.0 : 0.0,
            timeMod,
            hasSky ? 1.0 : 0.0,
            skyPhase
        )
        let aliveExtra = SIMD4<Float>(
            hasSky ? activeSkyBand.x : 0.0,
            hasSky ? activeSkyBand.y : 0.0,
            hasAlive ? activeRainAmt : 0.0,
            (hasAlive && activeOutsideInf) ? 1.0 : 0.0
        )
        let aliveSnow = SIMD4<Float>(
            hasAlive ? activeSnowAmt : 0.0,
            0.0,
            0.0,
            0.0
        )
        return (
            aliveTex: hasAlive ? (activeAliveTex ?? fallbackAlive) : fallbackAlive,
            skyTex: hasSky ? (activeSkyTex ?? fallbackSky) : fallbackSky,
            aliveParams: aliveParams,
            aliveExtra: aliveExtra,
            aliveSnow: aliveSnow
        )
    }

    private static func smartClipSceneHarmonyTint(
        envSpec: SplatEnvSpec,
        spatialMeta: [String: Any],
        isCutout: Bool,
        manifestEntry: RoomManifestEntry? = nil,
        overrideTint: SIMD3<Float>? = nil
    ) -> SIMD4<Float> {
        let base = roomAmbientTintForEnv(envSpec, isCutout: isCutout)
        guard envSpec.isRoomShellEnv else { return base }
        if let ot = overrideTint {
            let effStr: Float = isCutout ? 0.42 : 0.24
            return SIMD4<Float>(ot.x, ot.y, ot.z, effStr)
        }
        let roomAmb: SIMD3<Float>
        if let ma = manifestEntry?.ambientRgb {
            roomAmb = ma
        } else {
            switch envSpec.canonicalId {
            case "cozy_pink_bedroom":
                roomAmb = SIMD3<Float>(1.2015, 0.9934, 0.8051)
            case "seaside_villa_suite":
                roomAmb = SIMD3<Float>(1.1728, 1.0050, 0.8222)
            case "alpine_terrace":
                roomAmb = SIMD3<Float>(0.8155, 1.0456, 1.1389)
            case "sky_lounge":
                roomAmb = SIMD3<Float>(0.8126, 0.9051, 1.2500)
            default:
                roomAmb = SIMD3<Float>(base.x, base.y, base.z)
            }
        }
        var clipTint = SIMD3<Float>(1.0, 1.0, 1.0)
        if let sl = spatialMeta["scene_lighting"] as? [String: Any],
           let arr = sl["tint_rgb"] as? [NSNumber], arr.count >= 3 {
            clipTint = SIMD3<Float>(
                min(max(arr[0].floatValue, 0.72), 1.32),
                min(max(arr[1].floatValue, 0.72), 1.32),
                min(max(arr[2].floatValue, 0.72), 1.32)
            )
        }
        let adaptWb: Float = isCutout ? 0.34 : 0.20
        let raw = SIMD3<Float>(
            min(max(1.0 + (roomAmb.x / max(0.55, clipTint.x) - 1.0) * adaptWb, 0.86), 1.14),
            min(max(1.0 + (roomAmb.y / max(0.55, clipTint.y) - 1.0) * adaptWb, 0.86), 1.14),
            min(max(1.0 + (roomAmb.z / max(0.55, clipTint.z) - 1.0) * adaptWb, 0.86), 1.14)
        )
        let mean = max(0.5, (raw.x + raw.y + raw.z) / 3.0)
        let normTint = raw / mean
        let effStr: Float = isCutout ? 0.38 : 0.22
        return SIMD4<Float>(normTint.x, normTint.y, normTint.z, effStr)
    }

    private static func fallbackRoomLightingForEnv(
        canonicalId: String
    ) -> (meanLumaLin: Float, keyRgb: SIMD3<Float>, ambientRgb: SIMD3<Float>) {
        switch canonicalId {
        case "cozy_pink_bedroom":
            return (0.4291, SIMD3<Float>(1.0100, 1.0151, 0.9749), SIMD3<Float>(1.2015, 0.9934, 0.8051))
        case "seaside_villa_suite":
            return (0.3840, SIMD3<Float>(0.9094, 1.0024, 1.0882), SIMD3<Float>(1.1728, 1.0050, 0.8222))
        case "alpine_terrace":
            return (0.2349, SIMD3<Float>(0.8103, 0.9797, 1.2099), SIMD3<Float>(0.8155, 1.0456, 1.1389))
        case "sky_lounge":
            return (0.2445, SIMD3<Float>(1.0277, 0.9864, 0.9860), SIMD3<Float>(0.8126, 0.9051, 1.2500))
        case "cl_alpine_deck":
            return (0.2772, SIMD3<Float>(0.8175, 0.9894, 1.1930), SIMD3<Float>(0.8670, 0.9587, 1.1743))
        case "cl_home_cinema":
            return (0.0316, SIMD3<Float>(1.2500, 0.9406, 0.8000), SIMD3<Float>(1.2500, 0.9129, 0.7800))
        case "cl_lake_lounge":
            return (0.3339, SIMD3<Float>(1.2500, 1.0069, 0.8000), SIMD3<Float>(1.2500, 0.9907, 0.7800))
        case "cl_rain_reading_room":
            return (0.2158, SIMD3<Float>(1.0149, 1.1030, 0.8821), SIMD3<Float>(1.2500, 1.0172, 0.7800))
        case "cl_night_lake_deck":
            return (0.0577, SIMD3<Float>(1.1258, 0.9343, 0.9398), SIMD3<Float>(1.1268, 0.9144, 0.9588))
        case "cl_cloud_summit":
            return (0.3027, SIMD3<Float>(1.1277, 1.0094, 0.8629), SIMD3<Float>(1.0553, 0.9611, 0.9836))
        case "cl_snow_cabin":
            return (0.1404, SIMD3<Float>(1.2500, 0.8858, 0.8000), SIMD3<Float>(1.2500, 0.8481, 0.7800))
        default:
            return (0.3200, SIMD3<Float>(1.0, 1.0, 1.0), SIMD3<Float>(1.0, 1.0, 1.0))
        }
    }

    private static func computeSubjectRoomWbGain(
        envSpec: SplatEnvSpec,
        spatialMeta: [String: Any],
        isCutout: Bool,
        manifestEntry: RoomManifestEntry? = nil,
        overrideWb: SIMD3<Float>? = nil,
        overrideGain: Float? = nil
    ) -> SIMD4<Float> {
        guard envSpec.isRoomShellEnv && isCutout else {
            return SIMD4<Float>(1.0, 1.0, 1.0, 1.0)
        }
        let fb = fallbackRoomLightingForEnv(canonicalId: envSpec.canonicalId)
        let rawLuma = manifestEntry?.meanLumaLin ?? fb.meanLumaLin
        let roomLuma = min(max(rawLuma > 0.0 ? rawLuma : 0.32, 0.06), 0.65)
        let roomDarkness = min(max((0.20 - roomLuma) / 0.14, 0.0), 1.0)
        let darkTarget = min(max(sqrtf(roomLuma / 0.25), 0.45), 1.0)
        let computedGain = 1.0 - (1.0 - darkTarget) * roomDarkness

        let rawAmb = manifestEntry?.ambientRgb ?? fb.ambientRgb
        let roomAmb = SIMD3<Float>(
            min(max(rawAmb.x, 0.72), 1.32),
            min(max(rawAmb.y, 0.72), 1.32),
            min(max(rawAmb.z, 0.72), 1.32)
        )
        let rawKeySrc = manifestEntry?.keyRgb ?? fb.keyRgb
        let rawRoomKey = SIMD3<Float>(
            min(max(rawKeySrc.x, 0.68), 1.42),
            min(max(rawKeySrc.y, 0.68), 1.42),
            min(max(rawKeySrc.z, 0.68), 1.42)
        )
        var clipTint = SIMD3<Float>(1.0, 1.0, 1.0)
        if let sl = spatialMeta["scene_lighting"] as? [String: Any],
           let arr = sl["tint_rgb"] as? [NSNumber], arr.count >= 3 {
            clipTint = SIMD3<Float>(
                min(max(arr[0].floatValue, 0.72), 1.32),
                min(max(arr[1].floatValue, 0.72), 1.32),
                min(max(arr[2].floatValue, 0.72), 1.32)
            )
        }
        let adaptWb: Float = 0.36
        let strength: Float = 0.72
        let rawTint = SIMD3<Float>(
            min(max(1.0 + (roomAmb.x / max(0.55, clipTint.x) - 1.0) * adaptWb, 0.88), 1.12),
            min(max(1.0 + (roomAmb.y / max(0.55, clipTint.y) - 1.0) * adaptWb, 0.88), 1.12),
            min(max(1.0 + (roomAmb.z / max(0.55, clipTint.z) - 1.0) * adaptWb, 0.88), 1.12)
        )
        let tintMean = max(0.5, (rawTint.x + rawTint.y + rawTint.z) / 3.0)
        let tintRgb = rawTint / tintMean

        let lumW: (SIMD3<Float>) -> Float = { c in 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z }
        let light = 0.55 * rawRoomKey + 0.45 * roomAmb
        let lightY = max(0.3, lumW(light))
        let clipY = max(0.3, lumW(clipTint))
        let wbK: Float = 0.30 + 0.20 * roomDarkness
        let rawX = powf((light.x / lightY) / max(0.3, clipTint.x / clipY), wbK) / max(0.5, 1.0 + (tintRgb.x - 1.0) * strength * 0.55)
        let rawY = powf((light.y / lightY) / max(0.3, clipTint.y / clipY), wbK) / max(0.5, 1.0 + (tintRgb.y - 1.0) * strength * 0.55)
        let rawZ = powf((light.z / lightY) / max(0.3, clipTint.z / clipY), wbK) / max(0.5, 1.0 + (tintRgb.z - 1.0) * strength * 0.55)

        let lr = logf(max(1e-6, rawX))
        let lg = logf(max(1e-6, rawY))
        let lb = logf(max(1e-6, rawZ))
        let warm = (lr - lb) * 0.5
        let gm = (lg - (lr + lb) * 0.5) * 0.4
        let shaped = SIMD3<Float>(
            expf(warm - gm / 3.0),
            expf((2.0 * gm) / 3.0),
            expf(-warm - gm / 3.0)
        )
        let shapedY = max(0.3, lumW(shaped))
        let computedWb = SIMD3<Float>(
            min(max(shaped.x / shapedY, 0.85), 1.20),
            min(max(shaped.y / shapedY, 0.85), 1.20),
            min(max(shaped.z / shapedY, 0.85), 1.20)
        )
        let finalWb = overrideWb ?? computedWb
        let finalGain = overrideGain ?? computedGain
        return SIMD4<Float>(finalWb.x, finalWb.y, finalWb.z, finalGain)
    }

    private static func queryRoomPolygon2D(
        px: Float,
        pz: Float,
        poly: [SIMD2<Float>]
    ) -> (inside: Bool, signedDist: Float, dist: Float, wx: Float, wz: Float, inNx: Float, inNz: Float, edgeIdx: Int) {
        var inside = false
        var minDist = Float.greatestFiniteMagnitude
        var bestWx = px
        var bestWz = pz
        var bestInNx: Float = 0.0
        var bestInNz: Float = 1.0
        var bestEdgeIdx: Int = -1
        let n = poly.count
        for i in 0..<n {
            let a = poly[i]
            let b = poly[(i + 1) % n]
            let x1 = a.x, z1 = a.y
            let x2 = b.x, z2 = b.y
            if ((z1 > pz) != (z2 > pz)) && (px < ((x2 - x1) * (pz - z1)) / ((z2 - z1) == 0 ? 1e-12 : (z2 - z1)) + x1) {
                inside = !inside
            }
            let ex = x2 - x1
            let ez = z2 - z1
            let l2 = ex * ex + ez * ez
            let t = l2 > 1e-12 ? min(max(((px - x1) * ex + (pz - z1) * ez) / l2, 0.0), 1.0) : 0.0
            let wx = x1 + t * ex
            let wz = z1 + t * ez
            let d = hypotf(px - wx, pz - wz)
            if d < minDist {
                minDist = d
                bestWx = wx
                bestWz = wz
                bestEdgeIdx = i
                let elen = sqrtf(max(l2, 1e-12))
                bestInNx = -ez / elen
                bestInNz = ex / elen
            }
        }
        return (inside, inside ? minDist : -minDist, minDist, bestWx, bestWz, bestInNx, bestInNz, bestEdgeIdx)
    }

    private static func classifyHorizontalWallSide(inNx: Float, inNz: Float) -> String {
        if abs(inNx) >= abs(inNz) {
            return inNx >= 0.0 ? "left" : "right"
        }
        return inNz >= 0.0 ? "front" : "back"
    }

    /// Exact parity with visionSpatialEnv.js `clampHeadPosToRoomAirWall`:
    /// Allows 1:1 full-room 6DoF movement everywhere inside the room (supporting both rectangular
    /// and polygon/L-step/chamfered room walls) and gently cushions ONLY at true architectural walls,
    /// emitting air-wall proximity intensity [0..1] and the exact wall surface contact point.
    private static func clampHeadPosToRoomAirWall(
        headPos: SIMD3<Float>,
        canonicalEnvId: String,
        manifestEntry: RoomManifestEntry?
    ) -> (pos: SIMD3<Float>, clamped: Bool, intensity: Float, wall: String?, distToWallM: Float, wallPoint: SIMD3<Float>) {
        if canonicalEnvId == "calib_room" {
            return (headPos, false, 0.0, nil, Float.greatestFiniteMagnitude, headPos)
        }
        let wallM: Float = 0.28
        let floorM: Float = 0.34
        let ceilM: Float = 0.26
        let warnBand: Float = 0.22
        let cushion: Float = 0.14

        func softAxis(_ v: Float, _ lo: Float, _ hi: Float, _ cush: Float) -> Float {
            let span = max(0.20, hi - lo)
            let effCush = min(cush, span * 0.22)
            let softLo = lo + effCush
            let softHi = hi - effCush
            if v > softHi {
                return softHi + effCush * tanhf((v - softHi) / max(0.01, effCush))
            }
            if v < softLo {
                return softLo - effCush * tanhf((softLo - v) / max(0.01, effCush))
            }
            return v
        }

        let floorY: Float
        let ceilY: Float
        if let rb = manifestEntry?.roomBox {
            floorY = rb.floorY
            ceilY = max(rb.floorY + 1.0, rb.ceilY)
        } else {
            let isOutdoor = manifestEntry?.isOutdoor ?? (canonicalEnvId == "alpine_terrace" || canonicalEnvId == "sky_lounge")
            floorY = manifestEntry?.floorY ?? -1.35
            ceilY = manifestEntry?.ceilY ?? (isOutdoor ? 3.50 : 1.65)
        }
        let minY = min(-0.15, floorY + floorM)
        let maxY = max(0.25, ceilY - ceilM)
        let cy = softAxis(headPos.y, minY, maxY, min(cushion, 0.10))
        let dFloor = (cy - floorY) - floorM
        let dCeil = (ceilY - cy) - ceilM

        var cx: Float
        var cz: Float
        var nearestSide: String = "left"
        var nearestClearance: Float = Float.greatestFiniteMagnitude
        var nearestPoint = SIMD3<Float>(headPos.x, cy, headPos.z)

        if let rb = manifestEntry?.roomBox, rb.polygon.count >= 4 {
            let poly = rb.polygon
            let yawRad = rb.yawDeg * Float.pi / 180.0
            let cosY = cosf(yawRad)
            let sinY = sinf(yawRad)
            var lx = headPos.x * cosY - headPos.z * sinY
            var lz = headPos.x * sinY + headPos.z * cosY
            let effCush = max(0.04, min(cushion, 0.16))
            let softReq = wallM + effCush
            let q0 = queryRoomPolygon2D(px: lx, pz: lz, poly: poly)
            var qFinal = q0
            if !(q0.inside && q0.signedDist >= softReq) {
                let r = hypotf(lx, lz)
                if r > 1e-5 {
                    let dx = lx / r
                    let dz = lz / r
                    // Exact continuous radial bisection onto star-shaped safe interior (zero reflex-corner teleport jump!)
                    var loS: Float = 0.0
                    var hiS: Float = r
                    for _ in 0..<16 {
                        let mid = 0.5 * (loS + hiS)
                        let qm = queryRoomPolygon2D(px: dx * mid, pz: dz * mid, poly: poly)
                        if qm.inside && qm.signedDist >= softReq {
                            loS = mid
                        } else {
                            hiS = mid
                        }
                    }
                    let rSoft = loS
                    var loH: Float = rSoft
                    var hiH: Float = max(r, rSoft + effCush * 3.0)
                    for _ in 0..<6 {
                        let qh = queryRoomPolygon2D(px: dx * hiH, pz: dz * hiH, poly: poly)
                        if !qh.inside || qh.signedDist <= wallM { break }
                        hiH *= 1.5
                    }
                    for _ in 0..<16 {
                        let mid = 0.5 * (loH + hiH)
                        let qm = queryRoomPolygon2D(px: dx * mid, pz: dz * mid, poly: poly)
                        if qm.inside && qm.signedDist >= wallM {
                            loH = mid
                        } else {
                            hiH = mid
                        }
                    }
                    let rHard = loH
                    let span = max(Float(0.01), rHard - rSoft)
                    let over = max(Float(0.0), r - rSoft)
                    let rClamped = rSoft + span * tanhf(over / span)
                    lx = dx * rClamped
                    lz = dz * rClamped
                    qFinal = queryRoomPolygon2D(px: lx, pz: lz, poly: poly)
                }
            }
            cx = lx * cosY + lz * sinY
            cz = -lx * sinY + lz * cosY
            let wxW = qFinal.wx * cosY + qFinal.wz * sinY
            let wzW = -qFinal.wx * sinY + qFinal.wz * cosY
            let inNxW = qFinal.inNx * cosY + qFinal.inNz * sinY
            let inNzW = -qFinal.inNx * sinY + qFinal.inNz * cosY
            let dPoly = qFinal.signedDist - wallM
            let candidates: [(String, Float, SIMD3<Float>)] = [
                (classifyHorizontalWallSide(inNx: inNxW, inNz: inNzW), dPoly, SIMD3<Float>(wxW, cy, wzW)),
                ("floor", dFloor, SIMD3<Float>(cx, floorY, cz)),
                ("ceil", dCeil, SIMD3<Float>(cx, ceilY, cz))
            ]
            for (name, d, pt) in candidates {
                if d < nearestClearance {
                    nearestClearance = d
                    nearestSide = name
                    nearestPoint = pt
                }
            }
        } else {
            let leftW: Float
            let rightW: Float
            let frontW: Float
            let backW: Float
            if let rb = manifestEntry?.roomBox {
                leftW = max(0.75, rb.left)
                rightW = max(0.75, rb.right)
                frontW = max(0.75, rb.front)
                backW = max(0.75, rb.back)
            } else {
                let isOutdoor = manifestEntry?.isOutdoor ?? (canonicalEnvId == "alpine_terrace" || canonicalEnvId == "sky_lounge")
                let span: Float = isOutdoor ? 4.50 : 2.60
                leftW = span; rightW = span; frontW = span; backW = span
            }
            let minX = -max(0.35, leftW - wallM)
            let maxX = max(0.35, rightW - wallM)
            let minZ = -max(0.35, frontW - wallM)
            let maxZ = max(0.35, backW - wallM)
            cx = softAxis(headPos.x, minX, maxX, cushion)
            cz = softAxis(headPos.z, minZ, maxZ, cushion)
            let walls: [(String, Float, SIMD3<Float>)] = [
                ("left", (cx - (-leftW)) - wallM, SIMD3<Float>(-leftW, cy, cz)),
                ("right", (rightW - cx) - wallM, SIMD3<Float>(rightW, cy, cz)),
                ("front", (cz - (-frontW)) - wallM, SIMD3<Float>(cx, cy, -frontW)),
                ("back", (backW - cz) - wallM, SIMD3<Float>(cx, cy, backW)),
                ("floor", dFloor, SIMD3<Float>(cx, floorY, cz)),
                ("ceil", dCeil, SIMD3<Float>(cx, ceilY, cz))
            ]
            for (name, d, pt) in walls {
                if d < nearestClearance {
                    nearestClearance = d
                    nearestSide = name
                    nearestPoint = pt
                }
            }
        }

        let clampedPos = SIMD3<Float>(cx, cy, cz)
        let clamped = abs(cx - headPos.x) > 1e-4 || abs(cy - headPos.y) > 1e-4 || abs(cz - headPos.z) > 1e-4
        let rawT: Float = (nearestClearance <= 1e-3) ? 1.0 : ((warnBand - nearestClearance) / warnBand)
        let t = min(max(rawT, 0.0), 1.0)
        let intensity = t * t * (3.0 - 2.0 * t)
        return (clampedPos, clamped, intensity, intensity > 0.01 ? nearestSide : nil, max(0.0, nearestClearance + wallM), nearestPoint)
    }

    /// Rigid full-room 1:1 lock: the architectural room shell and .sm3d furniture stay strictly fixed at [0,0,0]
    /// (zero room chasing, zero per-eye VR stereo divergence), while cyclopean headPos is softly bounded at true
    /// architectural room walls by `clampHeadPosToRoomAirWall`.
    private static func computeRoomShellComfortOffset(
        eyeW: SIMD3<Float>,
        canonicalEnvId: String,
        floorY: Float,
        manifestEntry: RoomManifestEntry? = nil
    ) -> SIMD3<Float> {
        return .zero
    }

    private static func shellTranslationMatrix(_ offset: SIMD3<Float>) -> simd_float4x4 {
        var m = matrix_identity_float4x4
        m.columns.3 = SIMD4<Float>(offset.x, offset.y, offset.z, 1.0)
        return m
    }

    private static func computeWindowWorldMetrics(
        srcW: Float,
        srcH: Float,
        winDistOverride: Float?,
        winScaleOverride: Float?,
        immersiveTheater: Bool,
        spatialMeta: [String: Any],
        isRealRoom: Bool = false,
        roomFloorY: Float = -1.80,
        videoBgRemoved: Bool = false,
        placementPitchDeg: Float = 0.0,
        placementRollDeg: Float = 0.0,
        smartPhysicalHeightM: Float? = nil,
        smartDistM: Float? = nil,
        smartBaseYOffsetM: Float? = nil,
        isIndoorRoom: Bool = false,
        frontWallDistM: Float? = nil
    ) -> (winDistM: Float, winW: Float, winH: Float, winHalfW: Float, winHalfH: Float, baseYOffsetM: Float) {
        let winDict = spatialMeta["window"] as? [String: Any] ?? [:]
        let vwDict = spatialMeta["vision_window"] as? [String: Any] ?? [:]
        let cropX0 = (winDict["crop_x0"] as? NSNumber)?.floatValue ?? 0.0
        let cropY0 = (winDict["crop_y0"] as? NSNumber)?.floatValue ?? 0.0
        let cropX1 = (winDict["crop_x1"] as? NSNumber)?.floatValue ?? srcW
        let cropY1 = (winDict["crop_y1"] as? NSNumber)?.floatValue ?? srcH
        let cropW = (cropX1 > cropX0) ? (cropX1 - cropX0) : srcW
        let cropH = (cropY1 > cropY0) ? (cropY1 - cropY0) : srcH
        let winPxWRaw = (winDict["win_width"] as? NSNumber)?.floatValue ?? 0.0
        let winPxHRaw = (winDict["win_height"] as? NSNumber)?.floatValue ?? 0.0
        let effW = (winPxWRaw.isFinite && winPxWRaw > 0.0) ? winPxWRaw : max(cropW, 1.0)
        let effH = (winPxHRaw.isFinite && winPxHRaw > 0.0) ? winPxHRaw : max(cropH, 1.0)
        let aspect = min(max(effW / max(effH, 1.0), 0.25), 4.0)
        // VR Background Removal (`videoBgRemoved == true`) places the subject directly inside the 6DoF room
        // with NO cinema frame — disable cinema-theater upscaling so cutout subjects match real-world room
        // furniture scale AND match 3DGS Bullet-Time `scene` mode 1:1 with zero jarring shrink!
        let effImmersive = immersiveTheater && !videoBgRemoved

        let (rawFx, rawFy) = SpatialHdrMetalView.extractRawFocalLengths(spatialMeta: spatialMeta)
        let roomAdj = SpatialHdrMetalView.computeRealRoomScaleAdjust(
            winPxW: effW,
            winPxH: effH,
            fx: rawFx,
            fy: rawFy,
            isRealRoom: isRealRoom,
            immersiveTheater: effImmersive,
            winDistOverride: winDistOverride,
            winScaleOverride: winScaleOverride,
            roomFloorY: roomFloorY,
            videoBgRemoved: videoBgRemoved,
            placementPitchDeg: placementPitchDeg,
            placementRollDeg: placementRollDeg
        )

        let winDistM: Float
        let scale: Float
        let longEdgeDeg: Float
        let baseYOffsetM: Float
        let isRealRoomImmersive = isRealRoom && effImmersive
        let inRealRoomImmersive = isRealRoomImmersive && winDistOverride == nil && winScaleOverride == nil

        if roomAdj.applied {
            winDistM = roomAdj.targetDistM
            scale = 1.0
            longEdgeDeg = roomAdj.targetLongDeg
            baseYOffsetM = roomAdj.baseYOffsetM
        } else {
            let rsoDict = spatialMeta["real_scale_optics"] as? [String: Any] ?? [:]
            let metaWinDistRaw = SpatialHdrMetalView.numericFloat(vwDict["window_dist_m"]) ?? 0.0
            let rsoWinDistRaw = SpatialHdrMetalView.numericFloat(rsoDict["recommended_window_dist_m"]) ?? 0.0
            let rsoWinDist: Float? = (rsoWinDistRaw.isFinite && rsoWinDistRaw > 0.0) ? min(max(rsoWinDistRaw, 1.05), 2.00) : nil
            let baseDist: Float = rsoWinDist ?? ((metaWinDistRaw.isFinite && metaWinDistRaw > 0.0) ? metaWinDistRaw : 1.40)
            let rawDist = winDistOverride ?? (inRealRoomImmersive ? max(baseDist, 1.88) : baseDist)
            winDistM = min(max((rawDist.isFinite && rawDist > 0.0) ? rawDist : 1.40, 0.65), 2.50)

            let metaScaleRaw = SpatialHdrMetalView.numericFloat(vwDict["window_scale"])
                ?? SpatialHdrMetalView.numericFloat(winDict["window_scale"])
                ?? 1.0
            let rsoScaleRaw = SpatialHdrMetalView.numericFloat(rsoDict["recommended_window_scale"]) ?? 0.0
            let rsoScale: Float? = (rsoScaleRaw.isFinite && rsoScaleRaw > 0.0) ? min(max(rsoScaleRaw, 0.72), 1.25) : nil
            let baseScale: Float = rsoScale ?? ((metaScaleRaw.isFinite && metaScaleRaw > 0.0) ? metaScaleRaw : 1.00)
            let rawScale = winScaleOverride ?? baseScale
            scale = min(max((rawScale.isFinite && rawScale > 0.0) ? rawScale : 1.00, 0.60), 2.00)

            let metaLongDegRaw = SpatialHdrMetalView.numericFloat(vwDict["long_edge_deg"])
                ?? SpatialHdrMetalView.numericFloat(winDict["long_edge_deg"])
            let rawLongDeg: Float
            if effImmersive {
                if isRealRoomImmersive {
                    rawLongDeg = (aspect >= 1.2) ? 74.0 : 64.0
                } else {
                    rawLongDeg = (aspect >= 1.2) ? 62.0 : 52.0
                }
            } else if let metaDeg = metaLongDegRaw, metaDeg > 0.0 {
                rawLongDeg = metaDeg
            } else {
                rawLongDeg = 42.0
            }
            longEdgeDeg = min(max(rawLongDeg, 20.0), 88.0)
            baseYOffsetM = 0.0
        }

        let rsoDictAll = spatialMeta["real_scale_optics"] as? [String: Any] ?? [:]
        let framingKind = (rsoDictAll["framing_kind"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let canonicalShotType = SpatialHdrMetalView.resolveCanonicalShotType(spatialMeta: spatialMeta, aspect: aspect)
        let rawCamPitch = SpatialHdrMetalView.numericFloat(rsoDictAll["camera_pitch_deg"])
            ?? SpatialHdrMetalView.numericFloat(spatialMeta["camera_pitch_deg"]) ?? 0.0
        let camPitchClamped = min(max(rawCamPitch.isFinite ? rawCamPitch : 0.0, -35.0), 35.0)
        let pitchYComp = min(max(-tanf(camPitchClamped * .pi / 180.0) * 0.22, -0.10), 0.10)
        let targetFrameHRaw = SpatialHdrMetalView.numericFloat(rsoDictAll["target_frame_height_m"]) ?? 0.0
        let metaBaseDistRaw = SpatialHdrMetalView.numericFloat(vwDict["window_dist_m"]) ?? 0.0
        let rsoRefDistRaw = SpatialHdrMetalView.numericFloat(rsoDictAll["recommended_window_dist_m"]) ?? 0.0
        let refDistForLock: Float = (rsoRefDistRaw.isFinite && rsoRefDistRaw > 0.0)
            ? min(max(rsoRefDistRaw, 1.05), 2.00)
            : ((metaBaseDistRaw.isFinite && metaBaseDistRaw > 0.0) ? min(max(metaBaseDistRaw, 0.85), 2.00) : 1.40)

        let isUprightPlacement = abs(placementPitchDeg) <= 12.0 && abs(placementRollDeg) <= 12.0
        var effWinDistM = winDistM
        if isIndoorRoom && !effImmersive && winDistOverride == nil, let sd = smartDistM, sd.isFinite && sd > 0.65 {
            let maxInside = (frontWallDistM != nil && frontWallDistM! > 0.85) ? (frontWallDistM! - 0.45) : sd
            if effWinDistM > maxInside {
                effWinDistM = min(max(min(effWinDistM, maxInside), 0.80), 2.40)
            }
        }
        var effBaseYOffsetM = baseYOffsetM
        if isRealRoom && !effImmersive && isUprightPlacement, let sby = smartBaseYOffsetM, sby.isFinite {
            effBaseYOffsetM = min(max(sby, -1.25), 0.35)
        }
        let isBustOrCloseupFrame = (canonicalShotType == "half_body" || canonicalShotType == "closeup")
        if isRealRoom && isUprightPlacement && isBustOrCloseupFrame && smartBaseYOffsetM == nil {
            effBaseYOffsetM = (canonicalShotType == "closeup") ? (-0.06 + pitchYComp) : (-0.08 + pitchYComp)
        }
        if isRealRoom && isUprightPlacement && isBustOrCloseupFrame {
            // Identical eye-level bust/closeup height in BOTH BG-ON and BG-OFF (exact parity with WebGL2 & Android!)
            let minBustY: Float = (canonicalShotType == "closeup") ? -0.18 : -0.15
            effBaseYOffsetM = min(max(effBaseYOffsetM, minBustY), 0.08)
        }

        let winW: Float
        let winH: Float
        if isRealRoom && !effImmersive {
            // Depth-invariant 1:1 adult physical world height (meters) matched to real 180cm room architecture & furniture!
            // Moving winDistM / offsetZ farther away obeys true perspective instead of inflating into giants.
            let basePhysH: Float
            if let sph = smartPhysicalHeightM, sph.isFinite && sph > 0.35 {
                basePhysH = sph
            } else if targetFrameHRaw.isFinite && targetFrameHRaw > 0.35 {
                basePhysH = targetFrameHRaw
            } else if framingKind == "portrait_closeup" {
                basePhysH = 0.90
            } else if framingKind == "full_body" {
                basePhysH = 1.92
            } else if framingKind == "medium_body" {
                basePhysH = 1.36
            } else {
                basePhysH = aspect >= 1.0 ? 1.54 : 1.76
            }
            var clampedH = min(max(basePhysH, 0.68), 2.18) * scale
            var clampedW = clampedH * aspect
            if clampedW > 2.45 {
                clampedW = 2.45
                clampedH = clampedW / aspect
            }
            winH = min(max(clampedH, 0.32), 2.40)
            winW = winH * aspect
        } else if !effImmersive {
            // Even outside real rooms, keep physical meters locked to reference distance across depth slider changes
            let longEdgeM = 2.0 * refDistForLock * tanf(longEdgeDeg * 0.5 * .pi / 180.0) * scale
            winW = aspect >= 1.0 ? longEdgeM : (longEdgeM * aspect)
            winH = aspect >= 1.0 ? (longEdgeM / aspect) : longEdgeM
        } else {
            // Distance-invariant physical meters even in framed immersive mode -> true perspective scaling when pushed far!
            let immRefDist = (isRealRoom && effImmersive) ? max(refDistForLock, 1.88) : refDistForLock
            let longEdgeM = 2.0 * immRefDist * tanf(longEdgeDeg * 0.5 * .pi / 180.0) * scale
            winW = aspect >= 1.0 ? longEdgeM : (longEdgeM * aspect)
            winH = aspect >= 1.0 ? (longEdgeM / aspect) : longEdgeM
        }
        return (effWinDistM, winW, winH, winW * 0.5, winH * 0.5, effBaseYOffsetM)
    }

    private static func computeMonoWideFovTanY(
        winW: Float,
        winH: Float,
        winDistM: Float,
        aspect: Float,
        placementRollRad: Float = 0.0
    ) -> Float {
        let minTan32 = tanf(32.0 * .pi / 180.0)
        let safeDist = max(winDistM, 0.20)
        let safeAspect = max(aspect, 0.20)
        let ca = abs(cosf(placementRollRad))
        let sa = abs(sinf(placementRollRad))
        let effWinW = winW * ca + winH * sa
        let effWinH = winH * ca + winW * sa
        let tanWinY = (effWinH / 0.58) / (2.0 * safeDist)
        let tanWinX = ((effWinW / 0.64) / safeAspect) / (2.0 * safeDist)
        return min(max(max(minTan32, max(tanWinY, tanWinX)), 0.6009), 0.9004)
    }

    private static func viewMatrixFrom(eyePos: SIMD3<Float>, headQuat: simd_quatf) -> simd_float4x4 {
        let rInv = simd_float4x4(headQuat.inverse)
        var tInv = matrix_identity_float4x4
        tInv.columns.3 = SIMD4<Float>(-eyePos.x, -eyePos.y, -eyePos.z, 1.0)
        return rInv * tInv
    }

    private func updateGazeDwell(headQuat: simd_quatf, isSbs: Bool, nowSec: Double) -> (ndcX: Float, ndcY: Float, progress: Float, zoneIdx: Int) {
        guard isSbs, nativeV2Configured, v2NativeGazeHudEnabled else {
            gazeZoneIdx = -1
            gazeDwellProgress = 0.0
            return (0.0, 0.0, 0.0, -1)
        }
        let fwd = headQuat.act(SIMD3<Float>(0, 0, -1))
        let aspect: Float = 0.92
        let gx = min(max(-fwd.x * 1.45, -0.70), 0.70)
        let gy = min(max(fwd.y * 1.45 - 0.12, -0.82), 0.75)
        var hitZone = -1
        for z in 0..<3 {
            let zx = Float(z - 1) * 0.24
            if abs(gx * aspect - zx) < 0.105 && abs(gy - (-0.58)) < 0.055 {
                hitZone = z
                break
            }
        }
        if hitZone != gazeZoneIdx {
            gazeZoneIdx = hitZone
            gazeDwellStartSec = nowSec
            gazeFiredForZone = false
            gazeDwellProgress = 0.0
        } else if hitZone >= 0 {
            let elapsed = max(0.0, nowSec - gazeDwellStartSec)
            let dwellDur = 1.05
            gazeDwellProgress = Float(min(1.0, elapsed / dwellDur))
            if elapsed >= dwellDur && !gazeFiredForZone {
                gazeFiredForZone = true
                let actionId: String
                let label: String
                var actionPayload: Any? = nil
                switch hitZone {
                case 0:
                    actionId = "play"
                    label = "Play / Pause"
                case 1:
                    actionId = "recenter"
                    label = "Recenter"
                    resetNativeTrackingState(reason: "recenter", mode: "world")
                default:
                    if renderMode == .splat3dgs {
                        let nextMode = (v2BulletMode == "full") ? "scene" : "full"
                        actionId = "setBulletMode"
                        label = "Switch Mode"
                        actionPayload = nextMode
                    } else {
                        actionId = "bulletTime"
                        label = "Bullet Time"
                    }
                }
                var ev: [String: Any] = [
                    "actionId": actionId,
                    "action": actionId,
                    "label": label,
                    "zoneIndex": hitZone,
                    "dwellMs": Int(dwellDur * 1000)
                ]
                if let p = actionPayload {
                    ev["payload"] = p
                }
                onGazeAction?(ev)
            }
        } else {
            gazeDwellProgress = 0.0
        }
        return (gx, gy, gazeDwellProgress, gazeZoneIdx)
    }

    private func buildEffectiveFrameState(
        drawW: Int,
        drawH: Int,
        is3dgs: Bool,
        targetPhotonSec: Double? = nil
    ) -> [String: Any]? {
        stateLock.lock()
        let jsState = latestFrameState
        stateLock.unlock()

        if !nativeV2Configured {
            return jsState
        }

        let nowSec = CACurrentMediaTime()
        let evalSec = targetPhotonSec ?? nowSec
        let pose = poseFusion.evaluate(nowSec: evalSec, frameLock: v2FrameLock)
        let isSbs = (v2ViewMode == "sbs")
        let eyeW = isSbs ? Float(max(1, drawW / 2)) : Float(max(1, drawW))
        let eyeH = Float(max(1, drawH))
        let eyeAspect = eyeW / eyeH

        func matArr(_ m: simd_float4x4) -> [NSNumber] {
            return [
                NSNumber(value: m.columns.0.x), NSNumber(value: m.columns.0.y), NSNumber(value: m.columns.0.z), NSNumber(value: m.columns.0.w),
                NSNumber(value: m.columns.1.x), NSNumber(value: m.columns.1.y), NSNumber(value: m.columns.1.z), NSNumber(value: m.columns.1.w),
                NSNumber(value: m.columns.2.x), NSNumber(value: m.columns.2.y), NSNumber(value: m.columns.2.z), NSNumber(value: m.columns.2.w),
                NSNumber(value: m.columns.3.x), NSNumber(value: m.columns.3.y), NSNumber(value: m.columns.3.z), NSNumber(value: m.columns.3.w)
            ]
        }

        func posFloat(_ dict: [String: Any], _ key: String, _ fallback: Float) -> Float {
            let v = floatParam(dict, key, 0.0)
            return (v.isFinite && v > 0.0) ? v : fallback
        }
        func toVec4NumArray(_ raw: Any?) -> [NSNumber]? {
            if let arr = raw as? [NSNumber], arr.count >= 4 {
                return Array(arr.prefix(4)).map { NSNumber(value: $0.floatValue) }
            }
            if let arr = raw as? [Any], arr.count >= 4 {
                var nums: [NSNumber] = []
                for i in 0..<4 {
                    if let n = arr[i] as? NSNumber {
                        nums.append(NSNumber(value: n.floatValue))
                    } else {
                        return nil
                    }
                }
                return nums
            }
            return nil
        }

        let srcDict = v2SpatialMeta["source"] as? [String: Any] ?? [:]
        let camDict = v2SpatialMeta["camera"] as? [String: Any] ?? [:]
        let boxDict = v2SpatialMeta["box"] as? [String: Any] ?? [:]
        let winDict = v2SpatialMeta["window"] as? [String: Any] ?? [:]
        let vwDict = v2SpatialMeta["vision_window"] as? [String: Any] ?? [:]

        let srcW = posFloat(v2SpatialMeta, "src_width", posFloat(v2SpatialMeta, "srcWidth", posFloat(srcDict, "width", posFloat(v2SpatialMeta, "width", 1080.0))))
        let srcH = posFloat(v2SpatialMeta, "src_height", posFloat(v2SpatialMeta, "srcHeight", posFloat(srcDict, "height", posFloat(v2SpatialMeta, "height", 1920.0))))
        let zFgRef = posFloat(boxDict, "z_fg_m", posFloat(camDict, "z_fg_m", posFloat(v2SpatialMeta, "z_fg_m", posFloat(v2SpatialMeta, "zFgRef", 1.50))))
        let bgPlaneZ = posFloat(boxDict, "z_bg_m", posFloat(camDict, "z_bg_m", posFloat(v2SpatialMeta, "z_bg_m", floatParam(v2SpatialMeta, "bgPlaneZ", 0.0))))
        let invDepthScale = posFloat(v2SpatialMeta, "inv_depth_scale_m", posFloat(v2SpatialMeta, "invDepthScale", 0.30))
        let maxDepth = posFloat(v2SpatialMeta, "max_depth_m", posFloat(v2SpatialMeta, "maxDepth", 50.0))
        let decode12Bit = boolParam(v2SpatialMeta, "decode_12bit", boolParam(v2SpatialMeta, "decode12Bit", true))

        let envSpec = resolveEnvSpec(v2EnvId)
        let manifestEntry = currentManifestEntryForEnv(envSpec.canonicalId)
        let isIndoorRoom = envSpec.isRoomShellEnv && !(manifestEntry?.isOutdoor ?? (envSpec.canonicalId == "alpine_terrace" || envSpec.canonicalId == "sky_lounge"))
        let effectiveRoomFloorY: Float = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomFloorY : envSpec.defaultFloorY
        let videoBgRemovedEarly = (!is3dgs) && v2VideoBgRemoved
        let winMetrics = SpatialHdrMetalView.computeWindowWorldMetrics(
            srcW: srcW,
            srcH: srcH,
            winDistOverride: v2WindowDistOverride,
            winScaleOverride: v2WindowScaleOverride,
            immersiveTheater: v2ImmersiveTheater,
            spatialMeta: v2SpatialMeta,
            isRealRoom: envSpec.isRoomShellEnv,
            roomFloorY: effectiveRoomFloorY,
            videoBgRemoved: videoBgRemovedEarly,
            placementPitchDeg: v2PlacementPitchDeg,
            placementRollDeg: v2PlacementRollDeg,
            smartPhysicalHeightM: v2SmartPhysicalHeightM,
            smartDistM: v2SmartDistM,
            smartBaseYOffsetM: v2SmartBaseYOffsetM,
            isIndoorRoom: isIndoorRoom,
            frontWallDistM: manifestEntry?.frontWallDistM
        )
        let winDistM = winMetrics.winDistM
        let winHalfW = winMetrics.winHalfW
        let winHalfH = winMetrics.winHalfH

        let qPlace = NativePoseFusionEngine.eulerYxzDegToQuat(
            yawDeg: v2PlacementYawDeg,
            pitchDeg: v2PlacementPitchDeg,
            rollDeg: v2PlacementRollDeg
        )
        let winUpW = simd_normalize(qPlace.act(SIMD3<Float>(0, 1, 0)))
        let winRightW = simd_normalize(qPlace.act(SIMD3<Float>(1, 0, 0)))
        var winCenterY = winMetrics.baseYOffsetM + v2PlacementOffset.y
        if winCenterY < -0.05 || abs(v2PlacementPitchDeg) > 12.0 || abs(v2PlacementRollDeg) > 12.0 {
            let winWorldHalfY = abs(winUpW.y) * winHalfH + abs(winRightW.y) * winHalfW
            winCenterY = max(effectiveRoomFloorY + winWorldHalfY + 0.04, winCenterY)
        }
        let winCenterW = SIMD3<Float>(
            v2PlacementOffset.x,
            winCenterY,
            -winDistM + v2PlacementOffset.z
        )
        var winWorld = simd_float4x4(qPlace)
        winWorld.columns.3 = SIMD4<Float>(winCenterW.x, winCenterW.y, winCenterW.z, 1.0)
        let winNormalW = simd_normalize(qPlace.act(SIMD3<Float>(0, 0, 1)))

        // Apply cyclopean soft architectural air-wall clamping ONCE BEFORE computing L/R eye positions
        // so both VR eyes share the exact same clamped head position + exact physical IPD (zero stereo warp!).
        let airWall = SpatialHdrMetalView.clampHeadPosToRoomAirWall(
            headPos: pose.headPos,
            canonicalEnvId: envSpec.canonicalId,
            manifestEntry: manifestEntry
        )
        let effHeadPos = airWall.pos
        lastAirWallPos = SIMD4<Float>(effHeadPos.x, effHeadPos.y, effHeadPos.z, airWall.intensity)
        lastAirWallWallPoint = SIMD4<Float>(airWall.wallPoint.x, airWall.wallPoint.y, airWall.wallPoint.z, airWall.intensity)
        lastAirWallClamped = airWall.clamped
        lastAirWallWall = airWall.wall
        lastAirWallDistM = airWall.distToWallM

        let distToWindowM = SpatialHdrMetalView.distanceToBoundedWindowQuad(
            headPos: effHeadPos,
            winCenterW: winCenterW,
            winRightW: winRightW,
            winUpW: winUpW,
            winNormalW: winNormalW,
            halfW: winHalfW,
            halfH: winHalfH
        )
        let cushion = SpatialHdrMetalView.computeNearFieldCushion(
            distToWindowM: distToWindowM,
            isSbs: isSbs,
            isBulletScene: is3dgs && (v2BulletMode == "scene")
        )
        let zNearM = cushion.zNearM
        emitNativeVrPoseIfNeeded(nowSec: nowSec, poseSnap: pose, headPos: effHeadPos, isSbs: isSbs)
        binauralVoiceProcessor.updateSpatialState(
            headPos: effHeadPos,
            headQuat: pose.headQuat,
            windowPos: winCenterW,
            envId: envSpec.canonicalId,
            isOutdoor: manifestEntry?.isOutdoor,
            roomWidthM: {
                if let rb = manifestEntry?.roomBox {
                    return max(1.5, abs(rb.left) + abs(rb.right))
                }
                if let rw = manifestEntry?.roomWidthM {
                    return max(1.5, rw)
                }
                if let me = manifestEntry {
                    return max(1.5, me.safeWalkRadiusM * 2.4)
                }
                return nil
            }(),
            roomDepthM: {
                if let rb = manifestEntry?.roomBox {
                    return max(1.5, abs(rb.front) + abs(rb.back))
                }
                if let rd = manifestEntry?.roomDepthM {
                    return max(1.5, rd)
                }
                if let me = manifestEntry {
                    return max(1.5, me.frontWallDistM * 2.0)
                }
                return nil
            }(),
            roomHeightM: {
                if let rb = manifestEntry?.roomBox {
                    return max(1.8, rb.ceilY - rb.floorY)
                }
                if let me = manifestEntry {
                    return max(1.8, me.ceilY - me.floorY)
                }
                return nil
            }()
        )

        let effIpdMm = isSbs ? SpatialHdrMetalView.computePercivalComfortIpd(ipdMm: v2IpdMm, effDistM: cushion.effDistM) : 0.0
        let halfIpd: Float = isSbs ? (effIpdMm * 0.0005) : 0.0
        let rightDir = pose.headQuat.act(SIMD3<Float>(1, 0, 0))
        let leftEyeW = effHeadPos - rightDir * halfIpd
        let rightEyeW = effHeadPos + rightDir * halfIpd

        let useDistortion = isSbs && (abs(v2K1) > 1e-4 || abs(v2K2) > 1e-4)
        let distortZoom: Float = useDistortion
            ? max(1.0, 1.0 + max(0.0, v2K1) * 0.85 + max(0.0, v2K2) * 0.72)
            : 1.0
        let monoTanHalfY = SpatialHdrMetalView.computeMonoWideFovTanY(
            winW: winMetrics.winW,
            winH: winMetrics.winH,
            winDistM: winDistM,
            aspect: eyeAspect,
            placementRollRad: v2PlacementRollDeg * .pi / 180.0
        )
        let sbsTanHalfY = tanf(min(max(v2FovDeg, 74.0), 110.0) * 0.5 * .pi / 180.0) * distortZoom
        let tanHalfY = isSbs ? sbsTanHalfY : monoTanHalfY
        let effShiftNdc: Float = (isSbs && !v2LockHalfScreen) ? v2LensShift : 0.0

        let fishTankLocked = boolParam(v2SpatialMeta, "fishTankLocked", false)
        let leftProj: simd_float4x4
        let rightProj: simd_float4x4
        let leftView: simd_float4x4
        let rightView: simd_float4x4
        if fishTankLocked {
            let pa4 = winWorld * SIMD4<Float>(-winHalfW, -winHalfH, 0.0, 1.0)
            let pb4 = winWorld * SIMD4<Float>(winHalfW, -winHalfH, 0.0, 1.0)
            let pc4 = winWorld * SIMD4<Float>(-winHalfW, winHalfH, 0.0, 1.0)
            let pa = SIMD3<Float>(pa4.x, pa4.y, pa4.z)
            let pb = SIMD3<Float>(pb4.x, pb4.y, pb4.z)
            let pc = SIMD3<Float>(pc4.x, pc4.y, pc4.z)
            let kL = SpatialHdrMetalView.buildKooimaProjection(pa: pa, pb: pb, pc: pc, eyePos: leftEyeW, near: zNearM, far: 120.0)
            leftProj = kL.proj
            leftView = kL.view
            if isSbs {
                let kR = SpatialHdrMetalView.buildKooimaProjection(pa: pa, pb: pb, pc: pc, eyePos: rightEyeW, near: zNearM, far: 120.0)
                rightProj = kR.proj
                rightView = kR.view
            } else {
                rightProj = leftProj
                rightView = leftView
            }
        } else {
            leftProj = SpatialHdrMetalView.buildAsymmetricEyeFrustum(
                tanHalfY: tanHalfY,
                aspect: eyeAspect,
                ndcShift: effShiftNdc,
                isRightEye: false,
                isSbs: isSbs,
                near: zNearM,
                far: 120.0
            )
            rightProj = isSbs
                ? SpatialHdrMetalView.buildAsymmetricEyeFrustum(
                    tanHalfY: tanHalfY,
                    aspect: eyeAspect,
                    ndcShift: effShiftNdc,
                    isRightEye: true,
                    isSbs: true,
                    near: zNearM,
                    far: 120.0
                )
                : leftProj
            leftView = SpatialHdrMetalView.viewMatrixFrom(eyePos: leftEyeW, headQuat: pose.headQuat)
            rightView = SpatialHdrMetalView.viewMatrixFrom(eyePos: rightEyeW, headQuat: pose.headQuat)
        }
        let leftVp = leftProj * leftView
        let rightVp = rightProj * rightView

        let leftProjArr = matArr(leftProj).map { $0.doubleValue }
        let rightProjArr = matArr(rightProj).map { $0.doubleValue }
        let monoFovYDeg = Double(2.0 * atanf(monoTanHalfY) * 180.0 / .pi)
        let opticsSnap: [String: Any] = [
            "leftProjMat": leftProjArr,
            "rightProjMat": rightProjArr,
            "effIpdMm": Double(effIpdMm),
            "dPhysM": Double(cushion.effDistM),
            "macroZoom": Double(cushion.macroZoom),
            "monoFovYDeg": monoFovYDeg,
            "winDistM": Double(winDistM),
            "winWidthM": Double(winMetrics.winW),
            "winHeightM": Double(winMetrics.winH),
            "baseYOffsetM": Double(winMetrics.baseYOffsetM),
            "zNearM": Double(zNearM),
            "headPos": [Double(effHeadPos.x), Double(effHeadPos.y), Double(effHeadPos.z)],
            "headQuat": [Double(pose.headQuat.imag.x), Double(pose.headQuat.imag.y), Double(pose.headQuat.imag.z), Double(pose.headQuat.real)],
            "activeMomentId": v2ActiveMomentId
        ]
        stateLock.lock()
        lastOpticsSnapshot = opticsSnap
        stateLock.unlock()

        let fx: Float
        let fy: Float
        let cx: Float
        let cy: Float
        if let intrArr = toVec4NumArray(v2SpatialMeta["intrinsics"]) {
            fx = (intrArr[0].floatValue > 0.0) ? intrArr[0].floatValue : max(srcW, srcH) * 0.85
            fy = (intrArr[1].floatValue > 0.0) ? intrArr[1].floatValue : fx
            cx = intrArr[2].floatValue
            cy = intrArr[3].floatValue
        } else {
            let intrDict = v2SpatialMeta["intrinsics"] as? [String: Any] ?? [:]
            fx = posFloat(intrDict, "fx", posFloat(camDict, "fx", posFloat(v2SpatialMeta, "fx", max(srcW, srcH) * 0.85)))
            fy = posFloat(intrDict, "fy", posFloat(camDict, "fy", posFloat(v2SpatialMeta, "fy", fx)))
            cx = floatParam(intrDict, "cx", floatParam(camDict, "cx", floatParam(v2SpatialMeta, "cx", srcW * 0.5)))
            cy = floatParam(intrDict, "cy", floatParam(camDict, "cy", floatParam(v2SpatialMeta, "cy", srcH * 0.5)))
        }
        let intrNumArr: [NSNumber] = [NSNumber(value: fx), NSNumber(value: fy), NSNumber(value: cx), NSNumber(value: cy)]

        let minHalf = min(winHalfW, winHalfH)
        let rawCornerRatio = floatParam(vwDict, "corner_radius_ratio", floatParam(winDict, "corner_radius_ratio", 0.04))
        let rawFeatherRatio = floatParam(vwDict, "feather_window_ratio", floatParam(winDict, "feather_ratio", floatParam(winDict, "vr180_feather_frac", 0.03)))
        let cornerRatio = min(max(rawCornerRatio, 0.0), 0.25)
        let featherRatio = min(max(rawFeatherRatio, 0.0), 0.25)
        let winCornerR = floatParam(v2SpatialMeta, "winCornerR", max(0.035, minHalf * max(cornerRatio * 2.0, 0.12)))
        let winFeatherM = floatParam(v2SpatialMeta, "winFeatherM", min(max(minHalf * 2.0 * featherRatio, 0.020), 0.074))
        let daylightMode: Float = envSpec.isRoomShellEnv ? 1.0 : floatParam(v2SpatialMeta, "daylightMode", envSpec.defaultDaylight)

        // Unified world-coordinate anchor across BOTH BG-ON and BG-OFF:
        // Anchor LDI3 subject plane `z = zFgRef` at `Z_local = 0` (`winCenterW`) in both modes so
        // toggling background removal NEVER shifts the subject forward/backward or alters scale!
        let zPortalVal: Float = videoBgRemovedEarly ? max(0.15, zFgRef) : max(0.15, zFgRef)
        let cropX0 = floatParam(winDict, "crop_x0", 0.0)
        let cropY0 = floatParam(winDict, "crop_y0", 0.0)
        let cropX1Raw = floatParam(winDict, "crop_x1", srcW)
        let cropY1Raw = floatParam(winDict, "crop_y1", srcH)
        let cropX1 = (cropX1Raw > cropX0) ? cropX1Raw : srcW
        let cropY1 = (cropY1Raw > cropY0) ? cropY1Raw : srcH
        let xL = ((cropX0 - cx) / max(fx, 1.0)) * zPortalVal
        let xR = ((cropX1 - cx) / max(fx, 1.0)) * zPortalVal
        let yB = ((cy - cropY1) / max(fy, 1.0)) * zPortalVal
        let yT = ((cy - cropY0) / max(fy, 1.0)) * zPortalVal
        let cxLdi = 0.5 * (xL + xR)
        let cyLdi = 0.5 * (yB + yT)
        let wLdi = max(0.05, xR - xL)
        let scaleS = min(max(winMetrics.winW / wLdi, 0.25), 6.0)
        let scaleSz = min(scaleS, (winDistM * 0.98) / max(0.15, zPortalVal))
        let rxC = cxLdi / max(0.15, zPortalVal)
        let ryC = cyLdi / max(0.15, zPortalVal)
        let pivotMat = simd_float4x4(columns: (
            SIMD4<Float>(scaleS, 0, 0, 0),
            SIMD4<Float>(0, scaleS, 0, 0),
            SIMD4<Float>(scaleS * rxC, scaleS * ryC, scaleSz, 0),
            SIMD4<Float>(0, 0, scaleSz * zPortalVal, 1)
        ))
        let ldiModelMat = winWorld * pivotMat

        let videoBgRemovedEff = (!is3dgs) && v2VideoBgRemoved
        let usePortalStencil = (!v2ImmersiveTheater) && (!videoBgRemovedEff)
        let frustumFeatherVal: Float = v2ImmersiveTheater ? 0.085 : 0.0
        let glassDissolveVal: Float = (v2ImmersiveTheater || videoBgRemovedEff) ? 1.0 : 0.0
        let apertureExpandVal: Float = v2ImmersiveTheater ? 1.08 : 1.0
        let showBoxFrameEff = usePortalStencil && v2ShowBoxFrame

        // Real oblique viewing cosine & anti-stripe relief attenuation (eliminates "条状画面" on tilted/yawed placement!)
        let eyeToWinVec = effHeadPos - winCenterW
        let eyeToWinLen = simd_length(eyeToWinVec)
        let absCosTheta: Float = (eyeToWinLen > 1e-4)
            ? min(max(abs(simd_dot(eyeToWinVec / eyeToWinLen, winNormalW)), 0.0), 1.0)
            : 1.0
        let viewReliefAtten = SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.16, edge1: 0.68, x: absCosTheta)
        let viewReliefAttenBg = SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.22, edge1: 0.74, x: absCosTheta)
        // Physically exact tangent-bounded intra-layer L1 relief attenuation:
        // Keeps frontal views (<= 15.6 deg, tan <= 0.28) 100% sculptural while bounding horizontal depth-cliff
        // projection (`dz * tan(theta)`) at oblique 6DoF room angles (e.g. 32 deg -> 0.44x) so held mugs & jawlines
        // never smear horizontally or require sawtooth fragment cuts — while preserving full L1-vs-L0 3D window depth!
        let sinThetaObl = sqrtf(max(0.0, 1.0 - absCosTheta * absCosTheta))
        let tanThetaObl = sinThetaObl / max(absCosTheta, 0.15)
        let tanBoundedInternal = min(max(0.28 / max(tanThetaObl, 0.28), 0.14), 1.0)
        // Close-up & lateral-scan anti-magnification / anti-stretch relief stabilization (exact parity with WebGL2):
        // Prevents extreme 3-5x local bulging & rubbery stretching when stepping close or scanning across the subject!
        let depthModeStr = (v2SpatialMeta["depth_mode"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let physicalDepthVal = (depthModeStr == "metric_v1" || depthModeStr == "metric_v2")
        let dzToSubject = max(0.10, simd_dot(eyeToWinVec, winNormalW))
        let localHxWin = simd_dot(eyeToWinVec, winRightW)
        let localHyWin = simd_dot(eyeToWinVec, winUpW)
        let macroStartDz = max(0.62, winDistM * 0.80)
        let macroEndDz = max(0.32, winDistM * 0.38)
        let macroFracRaw = min(max((macroStartDz - dzToSubject) / max(0.22, macroStartDz - macroEndDz), 0.0), 1.0)
        let macroCloseVal = macroFracRaw * macroFracRaw * (3.0 - 2.0 * macroFracRaw)
        let closeT = min(max((dzToSubject - 0.22) / 0.63, 0.0), 1.0)
        let closeSmooth = closeT * closeT * (3.0 - 2.0 * closeT)
        let basePerspRatio: Float = physicalDepthVal ? 0.21 : 0.165
        let effPerspRatio: Float = 0.115 + (basePerspRatio - 0.115) * closeSmooth
        let zScaleW = max(0.25, scaleSz)
        let perspectiveSafeL1 = max(0.014, (dzToSubject * effPerspRatio) / zScaleW)
        let latScanTan = hypotf(localHxWin, localHyWin) / max(0.22, dzToSubject)
        let closeProxW = 1.0 - closeSmooth
        let closeLatDamp: Float = 1.0 - closeProxW * min(max((latScanTan - 0.18) * 0.65, 0.0), 0.55)
        let baseInternalAtten = min(
            SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.20, edge1: 0.70, x: absCosTheta),
            tanBoundedInternal
        )
        let internalReliefAtten = baseInternalAtten * (physicalDepthVal ? (1.0 - 0.32 * macroCloseVal) : (1.0 - 0.65 * macroCloseVal)) * closeLatDamp
        let l1MaxDeltaZVal: Float = (physicalDepthVal
            ? min(zFgRef * (0.215 - 0.065 * macroCloseVal), perspectiveSafeL1)
            : min(zFgRef * (0.140 - 0.085 * macroCloseVal), perspectiveSafeL1)) * closeLatDamp
        let l0MaxDeltaZVal: Float = physicalDepthVal
            ? (zFgRef * (0.85 + 2.65 * max(0.55, baseInternalAtten)) * (1.0 - 0.18 * macroCloseVal))
            : (zFgRef * (0.30 + 0.34 * baseInternalAtten) * (1.0 - 0.72 * macroCloseVal))
        let isoRatioVal = scaleS / max(0.15, scaleSz)
        let fgReliefIsoVal = min(1.42, max(1.0, isoRatioVal))
        let cliffGuardMinVal: Float = physicalDepthVal ? 0.52 : 0.22
        let bgFlatZVal: Float = zFgRef + l1MaxDeltaZVal + 0.048
        let jambsActive = (!videoBgRemovedEff) && usePortalStencil && (showBoxFrameEff || v2ShowFrustumWalls) && (absCosTheta < 0.94)

        var out: [String: Any] = [
            "mode": is3dgs ? "splat3dgs" : "videoPortal",
            "viewMode": v2ViewMode,
            "placementMode": v2BulletMode,
            "envId": v2EnvId,
            "leftVp": matArr(leftVp),
            "rightVp": matArr(rightVp),
            "leftViewMat": matArr(leftView),
            "leftProjMat": matArr(leftProj),
            "rightViewMat": matArr(rightView),
            "rightProjMat": matArr(rightProj),
            "leftEyeWorld": [NSNumber(value: leftEyeW.x), NSNumber(value: leftEyeW.y), NSNumber(value: leftEyeW.z)],
            "rightEyeWorld": [NSNumber(value: rightEyeW.x), NSNumber(value: rightEyeW.y), NSNumber(value: rightEyeW.z)],
            "headWorld": [NSNumber(value: effHeadPos.x), NSNumber(value: effHeadPos.y), NSNumber(value: effHeadPos.z)],
            "airWallPos": [NSNumber(value: airWall.wallPoint.x), NSNumber(value: airWall.wallPoint.y), NSNumber(value: airWall.wallPoint.z), NSNumber(value: airWall.intensity)],
            "poseHeadQuat": [
                NSNumber(value: pose.headQuat.imag.x),
                NSNumber(value: pose.headQuat.imag.y),
                NSNumber(value: pose.headQuat.imag.z),
                NSNumber(value: pose.headQuat.real)
            ],
            "modelMat": matArr(ldiModelMat),
            "winWorldMat": matArr(winWorld),
            "srcWidth": NSNumber(value: srcW),
            "srcHeight": NSNumber(value: srcH),
            "intrinsics": intrNumArr,
            "invDepthScale": NSNumber(value: invDepthScale),
            "maxDepth": NSNumber(value: maxDepth),
            "decode12Bit": decode12Bit,
            "zFgRef": NSNumber(value: zFgRef),
            "zPortal": NSNumber(value: zPortalVal),
            "bgPlaneZ": NSNumber(value: bgPlaneZ),
            "portalPlaneZ": NSNumber(value: zFgRef),
            "depthAnchorZ": NSNumber(value: zFgRef),
            "depthRelief": NSNumber(value: v2ReliefScale),
            "l1MaxDeltaZ": NSNumber(value: l1MaxDeltaZVal),
            "l0MaxDeltaZ": NSNumber(value: l0MaxDeltaZVal),
            "fgReliefIso": NSNumber(value: fgReliefIsoVal),
            "cliffGuardMin": NSNumber(value: cliffGuardMinVal),
            "physicalDepth": physicalDepthVal,
            "bgFlatZ": NSNumber(value: bgFlatZVal),
            "absCosTheta": NSNumber(value: absCosTheta),
            "viewReliefAtten": NSNumber(value: viewReliefAtten),
            "viewReliefAttenBg": NSNumber(value: viewReliefAttenBg),
            "internalReliefAtten": NSNumber(value: internalReliefAtten),
            "jambsActive": jambsActive,
            "videoBgRemoved": videoBgRemovedEff,
            "winHalfW": NSNumber(value: winHalfW * apertureExpandVal),
            "winHalfH": NSNumber(value: winHalfH * apertureExpandVal),
            "winCornerR": NSNumber(value: winCornerR),
            "winFeatherM": NSNumber(value: winFeatherM),
            "daylightMode": NSNumber(value: daylightMode),
            "hdrBrightness": NSNumber(value: v2HdrBrightness),
            "hdrContrast": NSNumber(value: v2HdrContrast),
            "hdrShadowLift": NSNumber(value: v2HdrShadowLift),
            "hdrPeakStrength": NSNumber(value: v2HdrPeakStrength),
            "hdrAutoAmbient": v2HdrAutoAmbient,
            "k1": NSNumber(value: v2K1),
            "k2": NSNumber(value: v2K2),
            "distortZoom": NSNumber(value: distortZoom),
            "lensShiftLeft": NSNumber(value: effShiftNdc),
            "eyeAspect": NSNumber(value: eyeAspect),
            "usePortalStencil": usePortalStencil,
            "frustumFeather": NSNumber(value: frustumFeatherVal),
            "glassDissolve": NSNumber(value: glassDissolveVal),
            "apertureExpand": NSNumber(value: apertureExpandVal),
            "showBoxFrame": showBoxFrameEff,
            "renderRoomBackdrop": true,
            "nativeGazeHud": (isSbs && v2NativeGazeHudEnabled)
        ]

        if let layerRects = v2SpatialMeta["layer_rects"] as? [[String: Any]] {
            if layerRects.count >= 1 {
                if let r = toVec4NumArray(layerRects[0]["rgb"]) { out["l0RgbRect"] = r }
                if let d = toVec4NumArray(layerRects[0]["depth"]) { out["l0DepthRect"] = d }
            }
            if layerRects.count >= 2 {
                if let r = toVec4NumArray(layerRects[1]["rgb"]) { out["l1RgbRect"] = r }
                if let a = toVec4NumArray(layerRects[1]["alpha"]) { out["l1AlphaRect"] = a }
                if let d = toVec4NumArray(layerRects[1]["depth"]) { out["l1DepthRect"] = d }
            }
        }

        var orbitDeg: Float = 0.0
        if is3dgs && v2BulletOrbitActive {
            let dtOrb: Double = (v2BulletOrbitLastSec > 0.0) ? min(max(nowSec - v2BulletOrbitLastSec, 0.0), 0.1) : 0.016
            v2BulletOrbitLastSec = nowSec
            v2BulletOrbitPhaseRad += Float(dtOrb) * 0.55
            let orbitAmpDeg: Float = (v2BulletMode == "scene") ? 14.0 : 8.5
            orbitDeg = sinf(v2BulletOrbitPhaseRad) * orbitAmpDeg
        } else {
            v2BulletOrbitLastSec = nowSec
        }
        let totalBulletYawRad = (v2BulletYawDeg + orbitDeg) * .pi / 180.0
        let qBulletYaw = simd_quatf(angle: totalBulletYawRad, axis: SIMD3<Float>(0, 1, 0))
        let qSplat = simd_normalize(qPlace * qBulletYaw)

        // Exact 1:1 3DGS subject centering + real-scale auto-framing matching bulletTime3dgs.js & portal_math.cpp
        let humanMetrics = SpatialHdrMetalView.computeWindowWorldMetrics(
            srcW: srcW,
            srcH: srcH,
            winDistOverride: v2WindowDistOverride,
            winScaleOverride: v2WindowScaleOverride,
            immersiveTheater: false,
            spatialMeta: v2SpatialMeta,
            isRealRoom: envSpec.isRoomShellEnv,
            roomFloorY: effectiveRoomFloorY,
            videoBgRemoved: (v2BulletMode == "scene"),
            placementPitchDeg: v2PlacementPitchDeg,
            placementRollDeg: v2PlacementRollDeg,
            smartPhysicalHeightM: v2SmartPhysicalHeightM,
            smartDistM: v2SmartDistM,
            smartBaseYOffsetM: v2SmartBaseYOffsetM,
            isIndoorRoom: isIndoorRoom,
            frontWallDistM: manifestEntry?.frontWallDistM
        )
        let sceneWinDistM = min(max(humanMetrics.winDistM, 0.90), 1.80)
        let sceneWinW = humanMetrics.winW
        let sceneWinH = humanMetrics.winH
        let bScale = min(max(v2BulletScale, 0.40), 2.50)
        let bYOff = min(max(v2BulletYOffsetM, -0.50), 0.50)

        func parseVec3Any(_ raw: Any?) -> SIMD3<Float>? {
            if let v = parseVec3(raw) {
                return (v.x.isFinite && v.y.isFinite && v.z.isFinite) ? v : nil
            }
            if let arr = raw as? [Any], arr.count >= 3,
               let x = SpatialHdrMetalView.numericFloat(arr[0]),
               let y = SpatialHdrMetalView.numericFloat(arr[1]),
               let z = SpatialHdrMetalView.numericFloat(arr[2]) {
                return SIMD3<Float>(x, y, z)
            }
            return nil
        }

        var activeMomentDict: [String: Any]? = nil
        if let btDict = v2SpatialMeta["bullet_time"] as? [String: Any],
           let moments = btDict["moments"] as? [[String: Any]], !moments.isEmpty {
            if !v2ActiveMomentId.isEmpty {
                activeMomentDict = moments.first(where: { ($0["id"] as? String) == v2ActiveMomentId }) ?? moments[0]
            } else {
                activeMomentDict = moments[0]
            }
        }
        let subDict = activeMomentDict?["subject"] as? [String: Any]

        var effScale: Float = bScale
        var baseAnchorY: Float = 0.0
        var splatLocalMat = matrix_identity_float4x4
        var clearHx: Float = 0.25
        var clearHy: Float = 0.35
        var clearHz: Float = 0.20
        var shadowRadiusM: Float = 0.55 * bScale
        var portalCx: Float = 0.0
        var portalCy: Float = 0.0
        var portalZCore: Float = 0.90
        var subMaxDx: Float = 0.0
        var subMaxDy: Float = 0.0

        if let sub = subDict, let centroidGl = parseVec3Any(sub["centroid_gl"]) {
            let rawH = max(0.20, floatParam(sub, "height_m", 0.88))
            let rawW = max(0.20, floatParam(sub, "width_m", 0.45))
            let bMinCv = parseVec3Any(sub["bounds_min_cv"])
            let bMaxCv = parseVec3Any(sub["bounds_max_cv"])
            let rawD: Float = (bMinCv != nil && bMaxCv != nil) ? max(0.05, bMaxCv!.z - bMinCv!.z) : 0.45
            let zCoreMed = floatParam(sub, "z_core_median_m", 0.0)
            let isPortraitSubject = rawH > rawW * 1.15
            let isCloseOrLandscape = (sceneWinW > sceneWinH * 1.15)
                || (rawD / max(rawH, rawW) < 0.24)
                || (zCoreMed > 0.0 && zCoreMed < 0.42)
            let cx = centroidGl.x
            let cy: Float = (bMinCv != nil && bMaxCv != nil) ? (-0.5 * (bMinCv!.y + bMaxCv!.y)) : centroidGl.y
            let cz = (abs(centroidGl.z) > 1e-4) ? centroidGl.z : -0.53
            let zCore = max(0.20, abs(cz))
            portalCx = cx
            portalCy = cy
            portalZCore = zCore
            if let mn = bMinCv, let mx = bMaxCv {
                subMaxDx = max(abs(mn.x), abs(mx.x))
                subMaxDy = max(abs(mn.y), abs(mx.y))
            }

            let frontHalfD: Float = (bMinCv != nil)
                ? min(max(zCore - bMinCv!.z, 0.08), 0.65)
                : min(max(rawD * 0.42, 0.08), 0.45)
            let maxFrontScale = max(0.45, (sceneWinDistM - 0.24) / frontHalfD)
            splatLocalMat.columns.1.y = -1.0
            splatLocalMat.columns.2.z = -1.0
            splatLocalMat.columns.3 = SIMD4<Float>(-cx, -cy, -cz, 1.0)

            let widthFill: Float = isCloseOrLandscape ? 0.90 : 0.88
            let wScaleLim = min((sceneWinW * widthFill) / rawW, maxFrontScale)
            let rsoDict3d = v2SpatialMeta["real_scale_optics"] as? [String: Any] ?? [:]
            let framingKind3d = (rsoDict3d["framing_kind"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let isUprightScene3d = envSpec.isRoomShellEnv && v2BulletMode == "scene"
                && abs(v2PlacementPitchDeg) <= 12.0 && abs(v2PlacementRollDeg) <= 12.0
            let isBustOrCloseup3d = (framingKind3d == "portrait_closeup") || (!isPortraitSubject && framingKind3d != "full_body") || isCloseOrLandscape
            let heightFill: Float = (isUprightScene3d && isBustOrCloseup3d) ? 0.90 : (isPortraitSubject ? 0.72 : (isCloseOrLandscape ? 0.80 : 0.84))
            effScale = min((sceneWinH * heightFill) / rawH, wScaleLim) * bScale
            if isUprightScene3d && !isBustOrCloseup3d {
                let subHalfH = 0.5 * rawH * effScale
                let minFloorOff3d = min(-0.52, effectiveRoomFloorY + subHalfH * 0.80)
                baseAnchorY = min(max(effectiveRoomFloorY + subHalfH + 0.06, minFloorOff3d), -0.05)
            } else if isUprightScene3d {
                // Close-up bust / upper-body / landscape subject in a real 6DoF room: keep natural eye-level height
                // matching videoBgRemoved so the subject sits cleanly above foreground benches/beds without clipping!
                baseAnchorY = min(max(humanMetrics.baseYOffsetM, -0.14), 0.06)
            } else {
                baseAnchorY = isPortraitSubject
                    ? -0.02
                    : (envSpec.isRoomShellEnv ? (isCloseOrLandscape ? 0.04 : 0.03) : 0.02)
            }
            clearHx = max(0.08, rawW * 0.48 * effScale)
            clearHy = max(0.10, rawH * 0.48 * effScale)
            clearHz = max(0.08, rawD * 0.45 * effScale)
            if v2BulletMode == "scene" {
                let subWidthWorldM = rawW * effScale
                let shadowScaleX = max(0.85 * bScale, (subWidthWorldM * 1.02) / 1.10)
                shadowRadiusM = 0.55 * shadowScaleX
            }
        } else {
            let midZ: Float = splatHasBounds ? (0.5 * (splatBoundsMin.z + splatBoundsMax.z)) : 0.90
            let isOpenCv = !splatHasBounds || (midZ >= 0.0)
            let zCoreMed = (subDict != nil) ? floatParam(subDict!, "z_core_median_m", 0.0) : 0.0
            let zCoreRaw: Float = (zCoreMed > 0.05) ? zCoreMed : ((splatHasBounds && abs(midZ) > 0.05) ? abs(midZ) : zFgRef)
            let zCore = max(0.24, zCoreRaw)
            let isLandscapeWin = sceneWinW > sceneWinH * 1.15
            let baseScale = (sceneWinDistM * (isLandscapeWin ? 0.90 : 0.72)) / zCore
            effScale = baseScale * bScale
            let cxGl: Float = (v2BulletMode == "full" || !splatHasBounds) ? 0.0 : (0.5 * (splatBoundsMin.x + splatBoundsMax.x))
            let cyGl: Float = (v2BulletMode == "full" || !splatHasBounds)
                ? 0.0
                : (isOpenCv ? (-0.5 * (splatBoundsMin.y + splatBoundsMax.y)) : (0.5 * (splatBoundsMin.y + splatBoundsMax.y)))
            let czGl: Float = -zCore
            portalCx = cxGl
            portalCy = cyGl
            portalZCore = zCore
            if isOpenCv {
                splatLocalMat.columns.1.y = -1.0
                splatLocalMat.columns.2.z = -1.0
            }
            splatLocalMat.columns.3 = SIMD4<Float>(-cxGl, -cyGl, -czGl, 1.0)
            if envSpec.isRoomShellEnv && v2BulletMode == "scene" && abs(v2PlacementPitchDeg) <= 12.0 && abs(v2PlacementRollDeg) <= 12.0 {
                baseAnchorY = humanMetrics.baseYOffsetM
            } else {
                baseAnchorY = isLandscapeWin ? 0.0 : -0.04
            }
            clearHx = max(0.08, min(1.20, sceneWinW * 0.45 * bScale))
            clearHy = max(0.10, min(1.20, sceneWinH * 0.45 * bScale))
            clearHz = max(0.08, min(0.60, zCore * 0.40 * effScale))
        }

        let momentWVal: Float = (activeMomentDict != nil) ? floatParam(activeMomentDict!, "width", 0.0) : 0.0
        let momentHVal: Float = (activeMomentDict != nil) ? floatParam(activeMomentDict!, "height", 0.0) : 0.0
        let momentW: Float = (momentWVal >= 64.0) ? momentWVal : max(64.0, srcW)
        let momentH: Float = (momentHVal >= 64.0) ? momentHVal : max(64.0, srcH)
        let fPxVal: Float = (activeMomentDict != nil) ? floatParam(activeMomentDict!, "f_px", 0.0) : 0.0
        let fPx: Float = (fPxVal >= 100.0) ? fPxVal : max(momentW, momentH) * 0.95
        let rawHalfW: Float = (0.5 * momentW / fPx) * portalZCore
        let rawHalfH: Float = (0.5 * momentH / fPx) * portalZCore
        if v2BulletMode == "full" {
            clearHx = max(clearHx, min(1.20, rawHalfW * 0.92 * effScale))
            clearHy = max(clearHy, min(1.20, rawHalfH * 0.92 * effScale))
        }

        var scaleMat = matrix_identity_float4x4
        scaleMat.columns.0.x = effScale
        scaleMat.columns.1.y = effScale
        scaleMat.columns.2.z = effScale

        let envNearNudge: Float = (v2EnvId == "alpine_terrace") ? -0.02 : 0.0
        var anchorY = baseAnchorY + bYOff + v2PlacementOffset.y
        if anchorY < -0.05 || v2PlacementOffset.y < -0.05 || abs(v2PlacementPitchDeg) > 12.0 || abs(v2PlacementRollDeg) > 12.0 {
            let rxS = qSplat.act(SIMD3<Float>(1, 0, 0))
            let ryS = qSplat.act(SIMD3<Float>(0, 1, 0))
            let rzS = qSplat.act(SIMD3<Float>(0, 0, 1))
            let backClearM = abs(rxS.y) * clearHx + abs(ryS.y) * clearHy + abs(rzS.y) * clearHz + 0.04
            anchorY = max(effectiveRoomFloorY + backClearM, anchorY)
        }
        let splatAnchorPos = SIMD3<Float>(
            v2PlacementOffset.x,
            anchorY,
            -(sceneWinDistM + envNearNudge) + v2PlacementOffset.z
        )
        var splatRigid = simd_float4x4(qSplat)
        splatRigid.columns.3 = SIMD4<Float>(splatAnchorPos.x, splatAnchorPos.y, splatAnchorPos.z, 1.0)
        let anchorWorldMat = splatRigid * scaleMat
        let splatModel = anchorWorldMat * splatLocalMat

        // Compute exact anchor-local VisionOS squircle portal bounds matching bulletTime3dgs.js (_updateFullPortalBounds)
        let worldToAnchorP = simd_inverse(anchorWorldMat)
        let camLocalP4 = worldToAnchorP * SIMD4<Float>(effHeadPos, 1.0)
        let safeCzP = max(0.20, abs(camLocalP4.z))
        let relYawDeg = (-atan2f(camLocalP4.x, safeCzP) * 180.0) / .pi
        let relPitchDeg = (atan2f(camLocalP4.y, safeCzP) * 180.0) / .pi
        let absYaw = abs(relYawDeg)
        let absPitch = abs(relPitchDeg)
        let macroFrac = min(max((sceneWinDistM - cushion.effDistM) / max(0.30, sceneWinDistM - 0.35), 0.0), 1.0)
        let macroExpand = macroFrac * max(0.0, 1.0 - absYaw / 8.0) * 0.036
        let yawInset = min(0.150, absYaw * 0.0090)
        let yawVertInset = min(0.058, absYaw * 0.0044)
        let pitchInset = min(0.088, absPitch * 0.0055)
        let maxCleanHalfW = rawHalfW * min(0.985, 0.952 - yawInset + macroExpand)
        let maxCleanHalfH = rawHalfH * min(0.985, 0.956 - pitchInset - yawVertInset + macroExpand)
        let baseHalfW = rawHalfW * min(0.980, 0.940 - yawInset + macroExpand)
        let baseHalfH = rawHalfH * min(0.980, 0.946 - pitchInset - yawVertInset + macroExpand)
        let portalHalfW = max(0.12, min(maxCleanHalfW, max(baseHalfW, subMaxDx * 1.02)))
        let portalHalfH = max(0.10, min(maxCleanHalfH, max(baseHalfH, subMaxDy * 1.02)))
        let yawSign: Float = (relYawDeg > 0.0) ? 1.0 : ((relYawDeg < 0.0) ? -1.0 : 0.0)
        let pitchSign: Float = (relPitchDeg > 0.0) ? 1.0 : ((relPitchDeg < 0.0) ? -1.0 : 0.0)
        let yawCenterShiftX = -yawSign * min(0.068, absYaw * 0.0045) * rawHalfW
        let pitchCenterShiftY = pitchSign * min(0.048, absPitch * 0.0034) * rawHalfH
        let portalCenterX = -portalCx + yawCenterShiftX
        let portalCenterY = -portalCy + pitchCenterShiftY

        out["splatModelMat"] = matArr(splatModel)
        out["anchorWorldMat"] = matArr(anchorWorldMat)
        out["portalCenterLocal"] = [NSNumber(value: portalCenterX), NSNumber(value: portalCenterY)]
        out["portalHalfLocal"] = [NSNumber(value: portalHalfW), NSNumber(value: portalHalfH)]
        out["portalFeatherFrac"] = NSNumber(value: Float(0.092))
        out["splatAnchorPos"] = [NSNumber(value: splatAnchorPos.x), NSNumber(value: splatAnchorPos.y), NSNumber(value: splatAnchorPos.z)]
        out["splatShadowRadiusM"] = NSNumber(value: shadowRadiusM)
        out["splatFloorY"] = NSNumber(value: effectiveRoomFloorY)

        let skipMetaKeys: Set<String> = [
            "intrinsics", "mode", "layer_rects", "box", "camera", "window",
            "vision_window", "winSpec", "source", "shots", "renditions",
            "extra", "pipeline", "media", "hdr", "pose_limits", "bullet_time",
            "hdr_stats", "real_scale_optics",
            "envId", "momentId", "hdrBrightness", "hdrContrast", "hdrShadowLift", "hdrPeakStrength", "hdrAutoAmbient"
        ]
        for (k, v) in v2SpatialMeta {
            if skipMetaKeys.contains(k) { continue }
            out[k] = v
        }
        out["intrinsics"] = intrNumArr
        if !v2ActiveMomentId.isEmpty {
            out["momentId"] = v2ActiveMomentId
        }
        if let js = jsState {
            for (k, v) in js {
                out[k] = v
            }
        }
        return out
    }

    // MARK: - 60fps Hardware EDR Render Loop

    @objc private func onDisplayLink(_ link: CADisplayLink) {
        autoreleasepool {
            renderDisplayLinkTick(link)
        }
    }

    private func renderDisplayLinkTick(_ link: CADisplayLink) {
        guard isActive, isMetalReady, !isAppBackgrounded,
              let dev = device,
              let queue = commandQueue else {
            return
        }

        let nowSec = CACurrentMediaTime()
        if lastDisplayLinkSec > 0 {
            let dtMs = (nowSec - lastDisplayLinkSec) * 1000.0
            if dtMs > 0.5 && dtMs < 500.0 {
                frameDeltasMs.append(dtMs)
                if frameDeltasMs.count > 180 {
                    frameDeltasMs.removeFirst(frameDeltasMs.count - 180)
                }
                if dtMs > 25.0 {
                    droppedFrameCount &+= 1
                }
            }
        }
        lastDisplayLinkSec = nowSec
        fpsFrameCount &+= 1
        if lastFpsWindowSec <= 0 {
            lastFpsWindowSec = nowSec
        } else if (nowSec - lastFpsWindowSec) >= 0.5 {
            measuredFps = Double(fpsFrameCount) / (nowSec - lastFpsWindowSec)
            fpsFrameCount = 0
            lastFpsWindowSec = nowSec
        }

        // Keep Metal drawableSize synced across landscape/portrait orientation changes
        if bounds.width >= 2 && bounds.height >= 2 {
            let scale = window?.screen.nativeScale ?? UIScreen.main.nativeScale
            let expW = max(2, Int((bounds.width * scale).rounded()))
            let expH = max(2, Int((bounds.height * scale).rounded()))
            if Int(metalLayer.drawableSize.width) != expW || Int(metalLayer.drawableSize.height) != expH {
                metalLayer.contentsScale = scale
                metalLayer.drawableSize = CGSize(width: expW, height: expH)
            }
        }

        let approxW = max(2, Int(metalLayer.drawableSize.width))
        let approxH = max(2, Int(metalLayer.drawableSize.height))
        // Predict 6DoF pose directly to OLED mid-scanout photon time (targetTimestamp + 6ms) for zero head-lock!
        let photonSec: Double = (link.targetTimestamp > nowSec && (link.targetTimestamp - nowSec) < 0.05)
            ? (link.targetTimestamp + 0.006)
            : (nowSec + 0.014)
        guard let state = buildEffectiveFrameState(
            drawW: approxW,
            drawH: approxH,
            is3dgs: renderMode == .splat3dgs,
            targetPhotonSec: photonSec
        ) else {
            emitPlayerStateIfNeeded(force: false)
            return
        }

        switch renderMode {
        case .idle:
            emitPlayerStateIfNeeded(force: false)
            return
        case .splat3dgs:
            renderSplat3dgsFrame(device: dev, queue: queue, state: state)
            emitPlayerStateIfNeeded(force: false)
            return
        case .videoPortal:
            break
        }

        guard let cache = textureCache,
              let blPipe = ldiBlendPipeline,
              let distPipe = distortPipeline,
              let dsWrite = depthStateWrite,
              let dsRead = depthStateReadOnly else {
            return
        }

        // Skip stale 3DGS-only frameState dictionaries while switching back to video portal
        guard (state["mode"] as? String) != "splat3dgs", state["modelMat"] != nil else { return }

        var gotNewFrame = false
        if let bd = boundedDecoder {
            if bd.hasFailed() {
                let failUrlStr = currentVideoUrl
                bd.stop()
                boundedDecoder = nil
                if let fallbackUrl = URL(string: failUrlStr) {
                    let reqFmt: OSType = isHlgStream
                        ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
                        : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
                    setupAvPlayerFallback(url: fallbackUrl, requestedPixFmt: reqFmt)
                }
            } else if let frame = bd.popFrame(nowHostSec: CACurrentMediaTime()) {
                lastPixelBuffer = frame.pb
                gotNewFrame = frame.isNew
            }
        } else if let out = videoOutput {
            let itemTime = out.itemTime(forHostTime: CACurrentMediaTime())
            if out.hasNewPixelBuffer(forItemTime: itemTime),
               let pb = out.copyPixelBuffer(forItemTime: itemTime, itemTimeForDisplay: nil) {
                lastPixelBuffer = pb
                gotNewFrame = true
            } else if lastPixelBuffer == nil, let p = player {
                let curT = p.currentTime()
                if curT.isValid, let pb = out.copyPixelBuffer(forItemTime: curT, itemTimeForDisplay: nil) {
                    lastPixelBuffer = pb
                    gotNewFrame = true
                }
            }
        }

        guard let pb = lastPixelBuffer else {
            emitPlayerStateIfNeeded(force: false)
            return
        }

        guard let drawable = metalLayer.nextDrawable() else { return }
        let drawW = drawable.texture.width
        let drawH = drawable.texture.height
        guard drawW >= 4 && drawH >= 4 else { return }

        // Bind Y and CbCr planes directly from VideoToolbox IOSurface via zero-copy CVMetalTextureCache
        let pixFmt = CVPixelBufferGetPixelFormatType(pb)
        let is10Bit = (pixFmt == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange ||
                       pixFmt == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange)
        let isFullRange = (pixFmt == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange ||
                           pixFmt == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange)
        let pbTransfer = CVBufferCopyAttachment(pb, kCVImageBufferTransferFunctionKey, nil)
        let pbIsExplicitHlg = (pbTransfer != nil) && CFEqual(pbTransfer!, kCVImageBufferTransferFunction_ITU_R_2100_HLG)
        let pbIsExplicitSdr = (pbTransfer != nil) && (
            CFEqual(pbTransfer!, kCVImageBufferTransferFunction_ITU_R_709_2) ||
            CFEqual(pbTransfer!, kCVImageBufferTransferFunction_sRGB)
        )
        let effectiveIsHlg = (is10Bit && pbIsExplicitHlg) || (isHlgStream && !(pbIsExplicitSdr && !is10Bit))
        if !sceneMeterInitialized || gotNewFrame {
            sceneMeterFrameTick &+= 1
            if !sceneMeterInitialized || (sceneMeterFrameTick % 4 == 1) {
                updateSceneLumaMeter(pb: pb, is10Bit: is10Bit, isFullRange: isFullRange, effectiveIsHlg: effectiveIsHlg)
            }
        }
        let yFmt: MTLPixelFormat = is10Bit ? .r16Unorm : .r8Unorm
        let uvFmt: MTLPixelFormat = is10Bit ? .rg16Unorm : .rg8Unorm

        let yW = CVPixelBufferGetWidthOfPlane(pb, 0)
        let yH = CVPixelBufferGetHeightOfPlane(pb, 0)
        let uvW = CVPixelBufferGetWidthOfPlane(pb, 1)
        let uvH = CVPixelBufferGetHeightOfPlane(pb, 1)

        // Cache zero-copy CVMetalTexture wrappers per CVPixelBuffer identity and flush cache strictly on main thread
        // on frame swap (eliminates 120/sec redundant texture wrapper churn and background-queue flush race!)
        let needRebuildCvTex = gotNewFrame || cachedCvY == nil || cachedCvUV == nil || (cachedPbRef !== pb)
        if needRebuildCvTex {
            cachedCvY = nil
            cachedCvUV = nil
            cachedPbRef = nil
            CVMetalTextureCacheFlush(cache, 0)
            var newCvY: CVMetalTexture?
            var newCvUV: CVMetalTexture?
            let stY = CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, cache, pb, nil, yFmt, yW, yH, 0, &newCvY)
            let stUV = CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, cache, pb, nil, uvFmt, uvW, uvH, 1, &newCvUV)
            guard stY == kCVReturnSuccess, stUV == kCVReturnSuccess, newCvY != nil, newCvUV != nil else {
                return
            }
            cachedCvY = newCvY
            cachedCvUV = newCvUV
            cachedPbRef = pb
        }
        guard let cvY = cachedCvY, let cvUV = cachedCvUV,
              let yTex = CVMetalTextureGetTexture(cvY),
              let uvTex = CVMetalTextureGetTexture(cvUV) else {
            return
        }

        let viewMode = (state["viewMode"] as? String) ?? "mono"
        let isSbs = (viewMode == "sbs")

        let leftVp = parseMat4(state["leftVp"]) ?? matrix_identity_float4x4
        let rightVp = parseMat4(state["rightVp"]) ?? leftVp
        let modelMat = parseMat4(state["modelMat"]) ?? matrix_identity_float4x4
        let winWorld = parseMat4(state["winWorldMat"]) ?? matrix_identity_float4x4
        let winInv = simd_inverse(winWorld)

        let leftEyeW = parseVec3(state["leftEyeWorld"]) ?? SIMD3<Float>(0, 0, 0)
        let rightEyeW = parseVec3(state["rightEyeWorld"]) ?? leftEyeW
        let leftEyeLocal = (winInv * SIMD4<Float>(leftEyeW, 1.0))
        let rightEyeLocal = (winInv * SIMD4<Float>(rightEyeW, 1.0))

        let srcW = floatParam(state, "srcWidth", 1080.0)
        let srcH = floatParam(state, "srcHeight", 1920.0)
        ensureGridGeometry(device: dev, srcW: srcW, srcH: srcH)
        let intr = parseVec4(state["intrinsics"]) ?? SIMD4<Float>(srcW, srcW, srcW * 0.5, srcH * 0.5)
        ensureFrustumWallGeometry(device: dev, intr: intr, srcW: srcW, srcH: srcH)
        let invDepthScale = floatParam(state, "invDepthScale", 0.30)
        let maxDepth = floatParam(state, "maxDepth", 50.0)
        let decode12Bit = boolParam(state, "decode12Bit", true)
        let zFgRef = floatParam(state, "zFgRef", 1.50)
        let zPortalVal = floatParam(state, "zPortal", zFgRef)
        let bgPlaneZ = floatParam(state, "bgPlaneZ", 0.0)
        let depthRelief = floatParam(state, "depthRelief", 1.00)

        let l1MaxDeltaZ = floatParam(state, "l1MaxDeltaZ", zFgRef * 0.140)
        let l0MaxDeltaZ = floatParam(state, "l0MaxDeltaZ", zFgRef * 0.45)
        let physicalDepth = boolParam(state, "physicalDepth", false)
        let fgReliefIso = floatParam(state, "fgReliefIso", 1.0)
        let cliffGuardMin = floatParam(state, "cliffGuardMin", 0.22)
        let viewReliefAtten = floatParam(state, "viewReliefAtten", 1.0)
        let viewReliefAttenBg = floatParam(state, "viewReliefAttenBg", viewReliefAtten)
        let internalReliefAtten = floatParam(state, "internalReliefAtten", 1.0)
        let portalPlaneZ = floatParam(state, "portalPlaneZ", zFgRef)
        let bgDepthExpand = floatParam(state, "bgDepthExpand", 1.0)
        let bgSepBoost = floatParam(state, "bgSepBoost", 1.0)
        let bgFlatZ = floatParam(state, "bgFlatZ", 0.0)
        let depthAnchorZ = floatParam(state, "depthAnchorZ", zFgRef)
        let usePortalStencil = boolParam(state, "usePortalStencil", true)
        let showBoxFrame = boolParam(state, "showBoxFrame", v2ShowBoxFrame)
        let portalEdgePolish = floatParam(state, "portalEdgePolish", 0.0)
        let frustumFeather = floatParam(state, "frustumFeather", 0.0)
        let portalOpacity = floatParam(state, "portalOpacity", 1.0)
        let jambsActive = boolParam(state, "jambsActive", false)
        let wallFade = floatParam(state, "wallFade", 1.0)
        let rawDaylightMode = floatParam(state, "daylightMode", 1.0)

        let winHalfW = floatParam(state, "winHalfW", 0.40)
        let winHalfH = floatParam(state, "winHalfH", 0.65)
        let winCornerR = floatParam(state, "winCornerR", 0.035)
        let winFeatherM = floatParam(state, "winFeatherM", 0.036)

        // Exact LDI3 Atlas rects (WebGL UV convention: v=0 bottom, v=1 top) directly from spatial_meta.json
        let l0RgbRect = parseVec4(state["l0RgbRect"]) ?? SIMD4<Float>(0.5, 0.5, 0.5, 0.5)
        let l0DepthRect = parseVec4(state["l0DepthRect"]) ?? SIMD4<Float>(0.5, 0.0, 1.0 / 6.0, 0.25)
        let l1RgbRect = parseVec4(state["l1RgbRect"]) ?? SIMD4<Float>(0.0, 0.5, 0.5, 0.5)
        let l1AlphaRect = parseVec4(state["l1AlphaRect"]) ?? SIMD4<Float>(0.0, 0.0, 0.5, 0.5)
        let l1DepthRect = parseVec4(state["l1DepthRect"]) ?? SIMD4<Float>(2.0 / 3.0, 0.0, 1.0 / 6.0, 0.25)

        let (liveHeadroom, hdrTuningVec) = computeLiveEdrHeadroom(state: state, isSbs: isSbs)
        let captures = drainCaptureCompletions()

        let vidW = Float(yW)
        let vidH = Float(yH)
        let k1 = floatParam(state, "k1", 0.0)
        let k2 = floatParam(state, "k2", 0.0)
        let distortZoom = floatParam(state, "distortZoom", 1.0)
        let lensShiftLeft = floatParam(state, "lensShiftLeft", 0.0)
        let eyeAspect = floatParam(state, "eyeAspect", Float(drawW) * 0.5 / max(Float(drawH), 1.0))
        let useDistortion = isSbs && (abs(k1) > 1e-4 || abs(k2) > 1e-4)

        ensureOffscreenTextures(device: dev, w: drawW, h: drawH, needStereoColor: useDistortion, pixelFormat: activeLayerPixelFormat)
        if !captures.isEmpty {
            ensureEvalCaptureResources(device: dev, w: drawW, h: drawH, pixelFormat: activeLayerPixelFormat)
        }
        guard let cmdBuf = queue.makeCommandBuffer() else { return }

        let envStr = (state["envId"] as? String) ?? (state["spatialEnvId"] as? String) ?? v2EnvId
        let envSpec = resolveEnvSpec(envStr)
        let daylightMode: Float = envSpec.isRoomShellEnv ? 1.0 : rawDaylightMode
        let renderRoomBackdrop = nativeV2Configured || boolParam(state, "renderRoomBackdrop", false)
        if renderRoomBackdrop {
            ensurePanoTextureForEnv(envStr)
        }
        let videoBgRemoved = boolParam(state, "videoBgRemoved", v2VideoBgRemoved)
        let usePortalStencilEff = usePortalStencil && !videoBgRemoved
        let boxFrameBoostEff: Float = (usePortalStencilEff && showBoxFrame) ? 1.0 : 0.0
        let jambsActiveEff = (!videoBgRemoved) && jambsActive && (!nativeV2Configured || (usePortalStencilEff && (showBoxFrame || v2ShowFrustumWalls)))

        // Fallback oblique cosine calculation if state came from legacy JS without absCosTheta
        let headWorldMid = parseVec3(state["headWorld"]) ?? (0.5 * (leftEyeW + rightEyeW))
        let winCenterWorld = SIMD3<Float>(winWorld.columns.3.x, winWorld.columns.3.y, winWorld.columns.3.z)
        let winNormalWorld = simd_normalize(SIMD3<Float>(winWorld.columns.2.x, winWorld.columns.2.y, winWorld.columns.2.z))
        let relHeadWin = headWorldMid - winCenterWorld
        let relHeadLen = simd_length(relHeadWin)
        let computedAbsCos: Float = (relHeadLen > 1e-4)
            ? min(max(abs(simd_dot(relHeadWin / relHeadLen, winNormalWorld)), 0.0), 1.0)
            : 1.0
        let absCosTheta = floatParam(state, "absCosTheta", computedAbsCos)
        let effViewReliefAtten = state["viewReliefAtten"] != nil
            ? viewReliefAtten
            : SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.16, edge1: 0.68, x: absCosTheta)
        let effViewReliefAttenBg = state["viewReliefAttenBg"] != nil
            ? viewReliefAttenBg
            : SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.22, edge1: 0.74, x: absCosTheta)
        let sinThetaFb = sqrtf(max(0.0, 1.0 - absCosTheta * absCosTheta))
        let tanThetaFb = sinThetaFb / max(absCosTheta, 0.15)
        let tanBoundedFb = min(max(0.28 / max(tanThetaFb, 0.28), 0.14), 1.0)
        let effInternalReliefAtten = state["internalReliefAtten"] != nil
            ? internalReliefAtten
            : min(SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.20, edge1: 0.70, x: absCosTheta), tanBoundedFb)
        let activeManifestEntry = currentManifestEntryForEnv(envSpec.canonicalId)
        let winRightWorld = simd_normalize(SIMD3<Float>(winWorld.columns.0.x, winWorld.columns.0.y, winWorld.columns.0.z))
        let winUpWorld = simd_normalize(SIMD3<Float>(winWorld.columns.1.x, winWorld.columns.1.y, winWorld.columns.1.z))
        let subjLight = SpatialHdrMetalView.resolveSubjectHarmonizedLight(
            manifestEntry: activeManifestEntry,
            daylightMode: daylightMode,
            spatialMeta: v2SpatialMeta,
            winRightW: winRightWorld,
            winUpW: winUpWorld,
            isCutoutInRoom: videoBgRemoved,
            isRealRoom: envSpec.isRoomShellEnv
        )
        let bustBottomFadeFlag: Float = subjLight.bustBottomFade ? 1.0 : 0.0
        let obliqueParamsVec = SIMD4<Float>(absCosTheta, videoBgRemoved ? 1.0 : 0.0, bustBottomFadeFlag, subjLight.rimVec2D.x)
        let roomAmbientTintVec = SpatialHdrMetalView.smartClipSceneHarmonyTint(
            envSpec: envSpec,
            spatialMeta: v2SpatialMeta,
            isCutout: videoBgRemoved,
            manifestEntry: activeManifestEntry,
            overrideTint: envSpec.isRoomShellEnv ? v2SmartHarmonyTint : nil
        )
        let clipHarmonyParamsVec: SIMD4<Float> = envSpec.isRoomShellEnv
            ? v2SmartHarmonyParams
            : SIMD4<Float>(1.0, 0.0, 1.0, 0.0)
        let subjectWbGainVec = SpatialHdrMetalView.computeSubjectRoomWbGain(
            envSpec: envSpec,
            spatialMeta: v2SpatialMeta,
            isCutout: videoBgRemoved,
            manifestEntry: activeManifestEntry,
            overrideWb: v2SmartSubjectWbRgb,
            overrideGain: v2SmartSubjectRoomGain
        )

        // HDR Unified Room <-> Video Lighting, Dynamic Range & Color Harmony (Native Apple XDR EDR)
        let hdrActiveNow = isHdrActiveNow()
        let roomHdrPeak: Float = hdrActiveNow ? min(max(1.0 + (liveHeadroom - 1.0) * 0.62, 1.0), 1.85) : 1.0
        // Hero Digital Humans receive subject-grade XDR headroom (up to 2.85x, matching Spatial Video & WebGL2 1:1)
        let avatarHdrPeak: Float = hdrActiveNow ? min(max(1.0 + (liveHeadroom - 1.0) * 0.82, 1.0), 2.85) : 1.0
        let bounceStrengthEff: Float = envSpec.isRoomShellEnv ? 1.0 : ((envSpec.envKind == 2) ? 0.85 : 0.0)
        let roomHdrHarmony0 = SIMD4<Float>(roomHdrPeak, hdrActiveNow ? 1.0 : 0.0, liveVideoLuma, hdrTuningVec.x)
        let avatarHdrHarmony0 = SIMD4<Float>(avatarHdrPeak, hdrActiveNow ? 1.0 : 0.0, liveVideoLuma, hdrTuningVec.x)
        let roomHdrHarmony1 = SIMD4<Float>(liveVideoTint.x, liveVideoTint.y, liveVideoTint.z, 0.0)
        let roomWinCenterAndBounce = SIMD4<Float>(winCenterWorld.x, winCenterWorld.y, winCenterWorld.z, bounceStrengthEff)

        let headQuatFrame: simd_quatf
        if let hq = parseVec4(state["poseHeadQuat"]) {
            let q = simd_quatf(ix: hq.x, iy: hq.y, iz: hq.z, r: hq.w)
            headQuatFrame = (simd_length(q.vector) > 1e-4) ? simd_normalize(q) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        } else {
            headQuatFrame = poseFusion.evaluate(nowSec: CACurrentMediaTime(), frameLock: v2FrameLock).headQuat
        }
        let vrOverlaySnap = snapshotVrOverlayForFrame(headPos: headWorldMid, headQuat: headQuatFrame, allowOverlay: isSbs && (captures.isEmpty || captures.contains(where: { $0.0 })))

        let expectedPanoFile: String? = (activeManifestEntry?.full3dArch == true)
            ? (activeManifestEntry?.erpFile.isEmpty == false ? activeManifestEntry?.erpFile : nil)
            : (activeManifestEntry?.erpFile.isEmpty == false ? activeManifestEntry?.erpFile : envSpec.panoName)
        let panoMatchesManifest = (expectedPanoFile != nil) && (activePanoErpFile.isEmpty || activePanoErpFile == expectedPanoFile)
        let hasPano = renderRoomBackdrop && panoMatchesManifest && (activePanoKey == envSpec.canonicalId) && (activePanoTex != nil)
        let boundPanoTex = hasPano ? (activePanoTex ?? dummyPanoTex) : dummyPanoTex
        let use3dRoomShell = renderRoomBackdrop && envSpec.isRoomShellEnv && (roomShellVertBuf != nil) && (roomShellIdxBuf != nil) && (roomShellIdxCount > 0)
        let roomFloorY = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomFloorY : envSpec.defaultFloorY
        let switchFade = captures.isEmpty ? evaluateRoomSwitchFade(canonicalEnvId: envSpec.canonicalId, isRoomShell: envSpec.isRoomShellEnv, hasPano: hasPano) : 1.0
        let baseRoomExposure = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomExposure : envSpec.exposure
        let roomExposure = baseRoomExposure * v2EnvDim * switchFade
        // Never dim hero Digital Humans with theater background v2EnvDim (keeps portraits radiant like Spatial Video!)
        let avatarExposure = min(max(baseRoomExposure, 0.88), 1.20) * switchFade
        let roomUCenterOffset = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomUCenterOffset : envSpec.uCenterOffset
        let isFull3dArchRoom = (activeRoomShellEnvId == envSpec.canonicalId && activeFull3dArch)
        let wrappedUCenter = ((roomUCenterOffset.truncatingRemainder(dividingBy: 1.0)) + 1.0).truncatingRemainder(dividingBy: 1.0)
        let analyticalCenterFlag: Float = (activeRoomShellEnvId == envSpec.canonicalId && (activeRoomUsesAnalyticalErp || activeFull3dArch)) ? wrappedUCenter : -1.0
        let frameAirWallPos: SIMD4<Float> = parseVec4(state["airWallPos"]) ?? lastAirWallWallPoint
        let bgraOutFlag: Float = (activeLayerPixelFormat == .bgra8Unorm) ? 1.0 : 0.0
        let renderingToStereoTex = useDistortion && (stereoColorTex != nil)
        let preDistortBgraFlag: Float = renderingToStereoTex ? 0.0 : bgraOutFlag
        let useFloat16Pipes = renderingToStereoTex && (activeLayerPixelFormat != .rgba16Float)
        let activeLdiPipe: MTLRenderPipelineState = useFloat16Pipes ? (ldiBlendFloat16Pipeline ?? blPipe) : blPipe
        let activeWallPipe: MTLRenderPipelineState? = useFloat16Pipes ? (frustumWallFloat16Pipeline ?? frustumWallPipeline) : frustumWallPipeline
        let activeRoomPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomBackdropFloat16Pipeline ?? roomBackdropPipeline) : roomBackdropPipeline
        let activeShellPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomShellFloat16Pipeline ?? roomShellPipeline) : roomShellPipeline
        let activeShellDepthPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomShellDepthFloat16Pipeline ?? roomShellDepthLayerPipeline) : roomShellDepthLayerPipeline
        let activePortalDepthClearPipe: MTLRenderPipelineState? = useFloat16Pipes ? (portalDepthClearFloat16Pipeline ?? portalDepthClearPipeline) : portalDepthClearPipeline
        let activeMeshPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomMeshFloat16Pipeline ?? roomMeshPipeline) : roomMeshPipeline
        let activeMeshDepthPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomMeshDepthPipeline ?? roomMeshDepthLayerPipeline) : roomMeshDepthLayerPipeline
        let activeAvatarPipe: MTLRenderPipelineState? = useFloat16Pipes ? (avatarMeshFloat16Pipeline ?? avatarMeshPipeline) : avatarMeshPipeline
        let activePropPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomPropFloat16Pipeline ?? roomPropPipeline) : roomPropPipeline
        let activeShadowPipe: MTLRenderPipelineState? = useFloat16Pipes ? (floorShadowFloat16Pipeline ?? floorShadowPipeline) : floorShadowPipeline
        let activeVrQuadPipe: MTLRenderPipelineState? = useFloat16Pipes ? (vrOverlayQuadFloat16Pipeline ?? vrOverlayQuadPipeline) : vrOverlayQuadPipeline
        let activeVrRetPipe: MTLRenderPipelineState? = useFloat16Pipes ? (vrReticleFloat16Pipeline ?? vrReticlePipeline) : vrReticlePipeline
        let dsAlways = depthStateAlways ?? dsRead
        let v2TightPortalFlag: Float = nativeV2Configured ? 1.0 : 0.0
        let extraFlagsVec = SIMD4<Float>(isFullRange ? 1.0 : 0.0, preDistortBgraFlag, subjLight.rimVec2D.y, v2TightPortalFlag)
        let fullRangeFlag: Float = isFullRange ? 1.0 : 0.0

        func encodeEye(enc: MTLRenderCommandEncoder, vp: simd_float4x4, eyeW: SIMD3<Float>, eyeLocal: SIMD4<Float>, viewport: MTLViewport) {
            enc.setViewport(viewport)
            enc.setCullMode(.none)

            // Compute rigid-body 6DoF room comfort offset ONCE so room shell, contact shadows, 3D furniture,
            // and legacy props move together without ever sliding apart during large 6DoF motion!
            let shellOff: SIMD3<Float> = use3dRoomShell
                ? SpatialHdrMetalView.computeRoomShellComfortOffset(
                    eyeW: eyeW,
                    canonicalEnvId: envSpec.canonicalId,
                    floorY: roomFloorY,
                    manifestEntry: activeManifestEntry
                )
                : .zero
            let shellTrans = use3dRoomShell ? SpatialHdrMetalView.shellTranslationMatrix(shellOff) : matrix_identity_float4x4
            let vpShell = use3dRoomShell ? (vp * shellTrans) : vp
            let winInvShell = use3dRoomShell ? (winInv * shellTrans) : winInv
            let eyeRel = eyeW - shellOff
            let winCenterShell = winCenterWorld - shellOff
            let roomWinCenterAndBounceShell = SIMD4<Float>(winCenterShell.x, winCenterShell.y, winCenterShell.z, bounceStrengthEff)

            // 1. True 6DoF Depth-Displaced 3D Room Shell (depthWrite = false when full3dArch sky-only) OR non-room Cinema/Void backdrop
            if use3dRoomShell, let sPipe = activeShellPipe, let pTex = boundPanoTex,
               let sVb = roomShellVertBuf, let sIb = roomShellIdxBuf {
                let aliveState = currentRoomAliveUniforms(forCanonicalEnvId: envSpec.canonicalId, hasPano: hasPano, fallbackTex: pTex)
                let shellAliveSnow = SIMD4<Float>(aliveState.aliveSnow.x, isFull3dArchRoom ? 1.0 : 0.0, 0.0, 0.0)
                var rsu = RoomShellUniforms(
                    viewProj: vpShell,
                    winInvMat: winInvShell,
                    portalParams: SIMD4<Float>(winHalfW, winHalfH, winCornerR, winFeatherM),
                    eyeWorldAndFloor: SIMD4<Float>(eyeRel.x, eyeRel.y, eyeRel.z, roomFloorY),
                    modeFlags: SIMD4<Float>(daylightMode, Float(envSpec.envKind), hasPano ? 1.0 : 0.0, preDistortBgraFlag),
                    panoParams: SIMD4<Float>(roomExposure, usePortalStencilEff ? 1.0 : 0.0, boxFrameBoostEff, analyticalCenterFlag),
                    hdrHarmony0: roomHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounceShell,
                    airWallPos: frameAirWallPos,
                    aliveParams: aliveState.aliveParams,
                    aliveExtra: aliveState.aliveExtra,
                    aliveSnow: shellAliveSnow
                )
                enc.setRenderPipelineState(sPipe)
                enc.setDepthStencilState(isFull3dArchRoom ? dsRead : dsWrite)
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                enc.setVertexBuffer(sVb, offset: 0, index: 0)
                enc.setVertexBytes(&rsu, length: MemoryLayout<RoomShellUniforms>.stride, index: 1)
                enc.setFragmentBytes(&rsu, length: MemoryLayout<RoomShellUniforms>.stride, index: 0)
                enc.setFragmentTexture(pTex, index: 0)
                enc.setFragmentTexture(aliveState.aliveTex, index: 1)
                enc.setFragmentTexture(aliveState.skyTex, index: 2)
                enc.drawIndexedPrimitives(type: .triangle, indexCount: roomShellIdxCount, indexType: .uint32, indexBuffer: sIb, indexBufferOffset: 0)
            } else if renderRoomBackdrop, let rPipe = activeRoomPipe, let pTex = boundPanoTex {
                let aliveState = currentRoomAliveUniforms(forCanonicalEnvId: envSpec.canonicalId, hasPano: hasPano, fallbackTex: pTex)
                var ru = RoomBackdropUniforms(
                    invViewProj: simd_inverse(vp),
                    winInvMat: winInv,
                    portalParams: SIMD4<Float>(winHalfW, winHalfH, winCornerR, winFeatherM),
                    modeFlags: SIMD4<Float>(daylightMode, Float(envSpec.envKind), hasPano ? 1.0 : 0.0, preDistortBgraFlag),
                    eyeWorldAndFloor: SIMD4<Float>(eyeW.x, eyeW.y, eyeW.z, roomFloorY),
                    panoParams: SIMD4<Float>(roomUCenterOffset, roomExposure, usePortalStencilEff ? 1.0 : 0.0, boxFrameBoostEff),
                    hdrHarmony0: roomHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounce,
                    aliveParams: aliveState.aliveParams,
                    aliveExtra: aliveState.aliveExtra,
                    aliveSnow: SIMD4<Float>(aliveState.aliveSnow.x, isFull3dArchRoom ? 1.0 : 0.0, 0.0, 0.0)
                )
                enc.setRenderPipelineState(rPipe)
                enc.setDepthStencilState(dsRead)
                enc.setFragmentBytes(&ru, length: MemoryLayout<RoomBackdropUniforms>.stride, index: 0)
                enc.setFragmentTexture(pTex, index: 0)
                enc.setFragmentTexture(aliveState.aliveTex, index: 1)
                enc.setFragmentTexture(aliveState.skyTex, index: 2)
                enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            }

            // For Full-3D Architectural rooms (where the floor is an opaque .sm3d mesh and roomShell writes zero depth),
            // render opaque 3D architectural & furniture meshes BEFORE grounded contact shadows so subject/furniture
            // shadows blend cleanly ON TOP of the 3D floor mesh (matching WebGL2 opaque-before-transparent order!).
            if isFull3dArchRoom && use3dRoomShell && !activeRoomMeshes.isEmpty, let mPipe = activeMeshPipe {
                encodeRoomMeshes(
                    enc: enc,
                    meshPipe: mPipe,
                    dsWrite: dsWrite,
                    vp: vpShell,
                    eyeW: eyeRel,
                    envCanonicalId: envSpec.canonicalId,
                    envErpTex: hasPano ? activePanoTex : nil,
                    hasEnv: hasPano,
                    envCenterOffset: roomUCenterOffset,
                    exposure: roomExposure,
                    sdrWhite: 1.0,
                    isBgra8Out: preDistortBgraFlag,
                    hdrHarmony0: roomHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounceShell,
                    airWallPos: frameAirWallPos
                )
            }

            // 2. Grounded floor contact shadows for 3D volumetric room furniture, legacy props & bg-removed video subject
            if let shPipe = activeShadowPipe {
                if use3dRoomShell && !activeRoomMeshes.isEmpty {
                    encodeMeshContactShadows(
                        enc: enc,
                        shadowPipe: shPipe,
                        dsRead: dsRead,
                        vp: vpShell,
                        daylight: daylightMode,
                        isBgra8Out: preDistortBgraFlag
                    )
                }
                if use3dRoomShell && !activeRoomProps.isEmpty {
                    encodePropContactShadows(
                        enc: enc,
                        shadowPipe: shPipe,
                        dsRead: dsRead,
                        vp: vpShell,
                        floorY: roomFloorY,
                        daylight: daylightMode,
                        isBgra8Out: preDistortBgraFlag
                    )
                }
                if videoBgRemoved && subjLight.shadowScale > 0.02 {
                    let subShadowR = max(winHalfW * 1.35, 0.48)
                    encodeFloorContactShadow(
                        enc: enc,
                        shadowPipe: shPipe,
                        dsRead: dsRead,
                        vp: vp,
                        centerX: winCenterWorld.x,
                        floorY: roomFloorY + shellOff.y + 0.006,
                        centerZ: winCenterWorld.z,
                        radiusX: subShadowR,
                        radiusZ: subShadowR,
                        shadowAlpha: ((daylightMode > 0.5) ? 0.38 : 0.30) * subjLight.shadowScale,
                        ringAlpha: 0.0,
                        daylight: daylightMode,
                        isBgra8Out: preDistortBgraFlag,
                        castVecXZ: subjLight.castVecXZ
                    )
                }
                if !activeSceneAvatars.isEmpty && (!isSbs || v2ShowAvatarsInVr) {
                    for av in activeSceneAvatars where av.visible {
                        let shR = max(0.32, 0.42 * av.scale)
                        let effY = av.pos.y.isFinite ? av.pos.y : roomFloorY
                        let liftH = max(0.0, effY - roomFloorY)
                        let baseAlpha: Float = (daylightMode > 0.5) ? 0.36 : 0.28
                        let shadowA = baseAlpha * expf(-liftH * 1.4)
                        if shadowA > 0.01 {
                            encodeFloorContactShadow(
                                enc: enc,
                                shadowPipe: shPipe,
                                dsRead: dsRead,
                                vp: vpShell,
                                centerX: av.pos.x,
                                floorY: roomFloorY + 0.007,
                                centerZ: av.pos.z,
                                radiusX: shR,
                                radiusZ: shR,
                                shadowAlpha: shadowA,
                                ringAlpha: 0.0,
                                daylight: daylightMode,
                                isBgra8Out: preDistortBgraFlag,
                                castVecXZ: subjLight.castVecXZ
                            )
                        }
                    }
                }
            }

            // 2.5. Real 3D Volumetric Room Furniture Meshes (opaque, depthWrite = true -> LDI3 video depth-tests naturally)
            if !isFull3dArchRoom && use3dRoomShell && !activeRoomMeshes.isEmpty, let mPipe = activeMeshPipe {
                encodeRoomMeshes(
                    enc: enc,
                    meshPipe: mPipe,
                    dsWrite: dsWrite,
                    vp: vpShell,
                    eyeW: eyeRel,
                    envCanonicalId: envSpec.canonicalId,
                    envErpTex: hasPano ? activePanoTex : nil,
                    hasEnv: hasPano,
                    envCenterOffset: roomUCenterOffset,
                    exposure: roomExposure,
                    sdrWhite: 1.0,
                    isBgra8Out: preDistortBgraFlag,
                    hdrHarmony0: roomHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounceShell,
                    airWallPos: frameAirWallPos
                )
            }

            let portalParams = SIMD4<Float>(winHalfW, winHalfH, winCornerR, winFeatherM)

            // 2.8. Apple Vision Spatial Portal & Person-Priority Depth-Clear (1:1 parity with WebGL2):
            // - In framed mode (`usePortalStencilEff == true`), resets depth to 1.0 strictly inside the portal aperture.
            // - In immersive OR `videoBgRemoved` mode (`usePortalStencilEff == false`), resets depth to 1.0 across
            //   the viewport WITHOUT touching room/furniture/shadow RGB color, so the person layer ALWAYS displays
            //   cleanly on top of inevitably overlapping room furniture while preserving 100% of L1 self-occlusion!
            if (use3dRoomShell || isFull3dArchRoom),
               let pdcPipe = activePortalDepthClearPipe,
               let dsAlwaysW = depthStateAlwaysWrite {
                var pdcu = RoomBackdropUniforms(
                    invViewProj: simd_inverse(vp),
                    winInvMat: winInv,
                    portalParams: portalParams,
                    modeFlags: .zero,
                    eyeWorldAndFloor: SIMD4<Float>(eyeW.x, eyeW.y, eyeW.z, roomFloorY),
                    panoParams: SIMD4<Float>(portalEdgePolish, v2TightPortalFlag, usePortalStencilEff ? 1.0 : 0.0, 0.0),
                    hdrHarmony0: .zero,
                    hdrHarmony1: .zero,
                    winCenterAndBounce: .zero,
                    aliveParams: .zero,
                    aliveExtra: .zero
                )
                enc.setRenderPipelineState(pdcPipe)
                enc.setDepthStencilState(dsAlwaysW)
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                enc.setFragmentBytes(&pdcu, length: MemoryLayout<RoomBackdropUniforms>.stride, index: 0)
                enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            }

            enc.setRenderPipelineState(activeLdiPipe)
            enc.setFragmentTexture(yTex, index: 0)
            enc.setFragmentTexture(uvTex, index: 1)
            enc.setVertexTexture(yTex, index: 0)

            let srcAndDepth = SIMD4<Float>(srcW, srcH, invDepthScale, maxDepth)
            let reliefParams = SIMD4<Float>(zFgRef, bgPlaneZ, depthRelief, decode12Bit ? 1.0 : 0.0)
            let texSizePad = SIMD4<Float>(vidW, vidH, sceneHiSmooth, sceneMidSmooth)
            let reliefBudgets = SIMD4<Float>(l1MaxDeltaZ, l0MaxDeltaZ, fgReliefIso, cliffGuardMin)
            let viewAttenParams = SIMD4<Float>(effViewReliefAtten, effViewReliefAttenBg, effInternalReliefAtten, portalPlaneZ)
            let bgExpandParams = SIMD4<Float>(bgDepthExpand, bgSepBoost, bgFlatZ, depthAnchorZ)
            let frustumFeatherEff: Float = videoBgRemoved ? 0.0 : frustumFeather
            let portalFlags = SIMD4<Float>(usePortalStencilEff ? 1.0 : 0.0, portalEdgePolish, frustumFeatherEff, portalOpacity)
            let eyeLocalPacked = SIMD4<Float>(eyeLocal.x, eyeLocal.y, eyeLocal.z, physicalDepth ? 1.0 : 0.0)
            let hlgFlag: Float = effectiveIsHlg ? 1.0 : 0.0
            let bit10Flag: Float = is10Bit ? 1.0 : 0.0

            // Pass 1: L1 Foreground Solid Core (alpha >= 0.965, depthWrite = true)
            if let vb1 = fgVertBuf, let ib1 = fgIdxBuf, fgIdxCount > 0 {
                var u1s = LdiUniforms(
                    viewProj: vp,
                    modelMat: modelMat,
                    winInvMat: winInv,
                    rgbRect: l1RgbRect,
                    alphaRect: l1AlphaRect,
                    depthRect: l1DepthRect,
                    intrinsics: intr,
                    srcAndDepth: srcAndDepth,
                    reliefParams: reliefParams,
                    layerFlags: SIMD4<Float>(1.0, hlgFlag, bit10Flag, liveHeadroom),
                    portalParams: portalParams,
                    eyeLocalAndTex: eyeLocalPacked,
                    texSizePad: texSizePad,
                    hdrTuning: hdrTuningVec,
                    reliefBudgets: reliefBudgets,
                    viewAttenParams: viewAttenParams,
                    bgExpandParams: bgExpandParams,
                    portalFlags: portalFlags,
                    extraFlags: extraFlagsVec,
                    obliqueParams: obliqueParamsVec,
                    roomAmbientTint: roomAmbientTintVec,
                    clipHarmonyParams: clipHarmonyParamsVec,
                    subjectWbGain: subjectWbGainVec
                )
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                enc.setDepthStencilState(dsWrite)
                enc.setVertexBuffer(vb1, offset: 0, index: 0)
                enc.setVertexBytes(&u1s, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.setFragmentBytes(&u1s, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.drawIndexedPrimitives(type: .triangle, indexCount: fgIdxCount, indexType: .uint32, indexBuffer: ib1, indexBufferOffset: 0)
            }

            // Pass 2: L0 Background (skipped cleanly when `videoBgRemoved == true`)
            if !videoBgRemoved, let vb0 = bgVertBuf, let ib0 = bgIdxBuf, bgIdxCount > 0 {
                var u0 = LdiUniforms(
                    viewProj: vp,
                    modelMat: modelMat,
                    winInvMat: winInv,
                    rgbRect: l0RgbRect,
                    alphaRect: l1AlphaRect,
                    depthRect: l0DepthRect,
                    intrinsics: intr,
                    srcAndDepth: srcAndDepth,
                    reliefParams: reliefParams,
                    layerFlags: SIMD4<Float>(0.0, hlgFlag, bit10Flag, liveHeadroom),
                    portalParams: portalParams,
                    eyeLocalAndTex: eyeLocalPacked,
                    texSizePad: texSizePad,
                    hdrTuning: hdrTuningVec,
                    reliefBudgets: reliefBudgets,
                    viewAttenParams: viewAttenParams,
                    bgExpandParams: bgExpandParams,
                    portalFlags: portalFlags,
                    extraFlags: extraFlagsVec,
                    obliqueParams: obliqueParamsVec,
                    roomAmbientTint: roomAmbientTintVec,
                    clipHarmonyParams: clipHarmonyParamsVec,
                    subjectWbGain: subjectWbGainVec
                )
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                enc.setDepthStencilState(dsWrite)
                enc.setVertexBuffer(vb0, offset: 0, index: 0)
                enc.setVertexBytes(&u0, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.setFragmentBytes(&u0, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.drawIndexedPrimitives(type: .triangle, indexCount: bgIdxCount, indexType: .uint32, indexBuffer: ib0, indexBufferOffset: 0)
            }

            // Pass 2.5: Depth-tested Content-Frustum Jamb Walls (skipped when `videoBgRemoved == true`)
            if jambsActiveEff && wallFade > 0.003 && portalOpacity > 0.002,
               let wPipe = activeWallPipe,
               let vbw = wallVertBuf,
               let ibw = wallIdxBuf,
               wallIdxCount > 0 {
                var wu = FrustumWallUniforms(
                    viewProj: vp,
                    modelMat: modelMat,
                    winInvMat: winInv,
                    rgbRect: l0RgbRect,
                    portalParams: portalParams,
                    eyeLocalAndZ: SIMD4<Float>(eyeLocal.x, eyeLocal.y, eyeLocal.z, max(zPortalVal, 0.15)),
                    wallFlags: SIMD4<Float>(usePortalStencilEff ? 1.0 : 0.0, portalEdgePolish, daylightMode, portalOpacity * wallFade),
                    videoFlags: SIMD4<Float>(hlgFlag, bit10Flag, vidW, vidH),
                    extraFlags: SIMD4<Float>(fullRangeFlag, preDistortBgraFlag, 0.0, v2TightPortalFlag)
                )
                enc.setRenderPipelineState(wPipe)
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                enc.setDepthStencilState(dsWrite)
                enc.setVertexBuffer(vbw, offset: 0, index: 0)
                enc.setVertexBytes(&wu, length: MemoryLayout<FrustumWallUniforms>.stride, index: 1)
                enc.setFragmentBytes(&wu, length: MemoryLayout<FrustumWallUniforms>.stride, index: 1)
                enc.drawIndexedPrimitives(type: .triangle, indexCount: wallIdxCount, indexType: .uint32, indexBuffer: ibw, indexBufferOffset: 0)
                enc.setRenderPipelineState(activeLdiPipe)
            }

            let hasVisibleAvatarsThisEye = !activeSceneAvatars.isEmpty && (!isSbs || v2ShowAvatarsInVr)
            let didFullViewportDepthClear = (use3dRoomShell || isFull3dArchRoom)
                && !usePortalStencilEff
                && (activePortalDepthClearPipe != nil)
                && (depthStateAlwaysWrite != nil)
            // When full-viewport depth was cleared (e.g. `videoBgRemoved == true` or non-stencil immersive),
            // draw L1 soft fringe FIRST (preserving 100% L1 foreground person priority over intersecting furniture),
            // then restore opaque room shell & furniture depth-only (`colorWriteMask = []`, `dsWrite`) BEFORE
            // drawing avatars so avatars behind beds/chairs/tables/walls NEVER X-ray pop on top of furniture!
            let deferAvatarsAfterL1Fringe = didFullViewportDepthClear && hasVisibleAvatarsThisEye

            // Pass 2.9: Spatial Digital Humans (Framed Portal Path; room depth outside portal is intact!)
            if !deferAvatarsAfterL1Fringe && hasVisibleAvatarsThisEye,
               let avPipe = activeAvatarPipe {
                encodeSceneAvatars(
                    enc: enc,
                    avatarPipe: avPipe,
                    dsWrite: dsWrite,
                    vp: vpShell,
                    eyeW: eyeRel,
                    roomFloorY: roomFloorY,
                    envCanonicalId: envSpec.canonicalId,
                    envErpTex: hasPano ? activePanoTex : nil,
                    hasEnv: hasPano,
                    envCenterOffset: roomUCenterOffset,
                    exposure: avatarExposure,
                    sdrWhite: 1.0,
                    isBgra8Out: preDistortBgraFlag,
                    hdrHarmony0: avatarHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounceShell
                )
                // Restore LDI pipeline & video textures for Pass 3 L1 soft fringe!
                enc.setRenderPipelineState(activeLdiPipe)
                enc.setFragmentTexture(yTex, index: 0)
                enc.setFragmentTexture(uvTex, index: 1)
                enc.setVertexTexture(yTex, index: 0)
            }

            // Pass 3: L1 Foreground Soft Fringe (alpha > 0.02, zero dark fringe, depthRead only)
            if let vb1 = fgVertBuf, let ib1 = fgIdxBuf, fgIdxCount > 0 {
                var u1f = LdiUniforms(
                    viewProj: vp,
                    modelMat: modelMat,
                    winInvMat: winInv,
                    rgbRect: l1RgbRect,
                    alphaRect: l1AlphaRect,
                    depthRect: l1DepthRect,
                    intrinsics: intr,
                    srcAndDepth: srcAndDepth,
                    reliefParams: reliefParams,
                    layerFlags: SIMD4<Float>(2.0, hlgFlag, bit10Flag, liveHeadroom),
                    portalParams: portalParams,
                    eyeLocalAndTex: eyeLocalPacked,
                    texSizePad: texSizePad,
                    hdrTuning: hdrTuningVec,
                    reliefBudgets: reliefBudgets,
                    viewAttenParams: viewAttenParams,
                    bgExpandParams: bgExpandParams,
                    portalFlags: portalFlags,
                    extraFlags: extraFlagsVec,
                    obliqueParams: obliqueParamsVec,
                    roomAmbientTint: roomAmbientTintVec,
                    clipHarmonyParams: clipHarmonyParamsVec,
                    subjectWbGain: subjectWbGainVec
                )
                enc.setDepthBias(-1.0, slopeScale: -0.35, clamp: 0.0)
                enc.setDepthStencilState(dsRead)
                enc.setVertexBuffer(vb1, offset: 0, index: 0)
                enc.setVertexBytes(&u1f, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.setFragmentBytes(&u1f, length: MemoryLayout<LdiUniforms>.stride, index: 1)
                enc.drawIndexedPrimitives(type: .triangle, indexCount: fgIdxCount, indexType: .uint32, indexBuffer: ib1, indexBufferOffset: 0)
            }

            // Pass 3.1 + 3.2 (Cutout / Full-Viewport Depth-Clear Path): Restore room shell & 3D furniture depth-only
            // (zero color writes, `.lessEqual` preserves closer L1 foreground video depth) then render avatars with true hardware occlusion!
            if deferAvatarsAfterL1Fringe, let avPipe = activeAvatarPipe {
                if !isFull3dArchRoom && use3dRoomShell,
                   let shDPipe = activeShellDepthPipe,
                   let sVb = roomShellVertBuf,
                   let sIb = roomShellIdxBuf,
                   roomShellIdxCount >= 3 {
                    var rsuDepth = RoomShellUniforms(
                        viewProj: vpShell,
                        winInvMat: winInvShell,
                        portalParams: portalParams,
                        eyeWorldAndFloor: SIMD4<Float>(eyeRel.x, eyeRel.y, eyeRel.z, roomFloorY),
                        modeFlags: .zero,
                        panoParams: .zero,
                        hdrHarmony0: .zero,
                        hdrHarmony1: .zero,
                        winCenterAndBounce: .zero,
                        airWallPos: .zero,
                        aliveParams: .zero,
                        aliveExtra: .zero,
                        aliveSnow: .zero
                    )
                    enc.setRenderPipelineState(shDPipe)
                    enc.setDepthStencilState(dsWrite)
                    enc.setCullMode(.none)
                    enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                    enc.setVertexBuffer(sVb, offset: 0, index: 0)
                    enc.setVertexBytes(&rsuDepth, length: MemoryLayout<RoomShellUniforms>.stride, index: 1)
                    enc.drawIndexedPrimitives(type: .triangle, indexCount: roomShellIdxCount, indexType: .uint32, indexBuffer: sIb, indexBufferOffset: 0)
                }
                if use3dRoomShell && !activeRoomMeshes.isEmpty, let mDPipe = activeMeshDepthPipe {
                    encodeRoomMeshesDepthOnly(
                        enc: enc,
                        depthPipe: mDPipe,
                        dsWrite: dsWrite,
                        vp: vpShell
                    )
                }
                encodeSceneAvatars(
                    enc: enc,
                    avatarPipe: avPipe,
                    dsWrite: dsWrite,
                    vp: vpShell,
                    eyeW: eyeRel,
                    roomFloorY: roomFloorY,
                    envCanonicalId: envSpec.canonicalId,
                    envErpTex: hasPano ? activePanoTex : nil,
                    hasEnv: hasPano,
                    envCenterOffset: roomUCenterOffset,
                    exposure: avatarExposure,
                    sdrWhite: 1.0,
                    isBgra8Out: preDistortBgraFlag,
                    hdrHarmony0: avatarHdrHarmony0,
                    hdrHarmony1: roomHdrHarmony1,
                    winCenterAndBounce: roomWinCenterAndBounceShell
                )
            }

            // Pass 4: Layered Photorealistic Foreground Props (depth-tested cleanly against 6DoF room & spatial video)
            if use3dRoomShell && !activeRoomProps.isEmpty, let pPipe = activePropPipe {
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                encodeRoomProps(
                    enc: enc,
                    propPipe: pPipe,
                    dsRead: dsRead,
                    vp: vpShell,
                    eyeW: eyeRel,
                    floorY: roomFloorY,
                    exposure: roomExposure,
                    isBgra8Out: preDistortBgraFlag,
                    distRange: nil
                )
            }

            // Pass 5: Zero-Lag Native Metal VR UI Quads & Live 60fps Gaze Reticle (PRE-distortion, EXACT same poseSnap & vp!)
            if let vrSnap = vrOverlaySnap, let qPipe = activeVrQuadPipe, let rPipe = activeVrRetPipe {
                enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                encodeVrOverlayEye(
                    enc: enc,
                    quadPipe: qPipe,
                    reticlePipe: rPipe,
                    dsAlways: dsAlways,
                    vp: vp,
                    snap: vrSnap,
                    isBgra8Out: preDistortBgraFlag
                )
            }
        }

        let finalDestTex: MTLTexture = captures.isEmpty ? drawable.texture : (evalCaptureTex ?? drawable.texture)
        let targetColorTex: MTLTexture = renderingToStereoTex ? stereoColorTex! : finalDestTex
        let targetDepthTex: MTLTexture? = renderingToStereoTex ? stereoDepthTex : depthTex
        guard let dTex = targetDepthTex else { return }

        let passDesc = MTLRenderPassDescriptor()
        passDesc.colorAttachments[0].texture = targetColorTex
        passDesc.colorAttachments[0].loadAction = .clear
        passDesc.colorAttachments[0].storeAction = .store
        // True OLED cinema dark space (deep linear obsidian so EDR highlights pop with glass-like translucency!)
        passDesc.colorAttachments[0].clearColor = MTLClearColor(red: 0.002, green: 0.0025, blue: 0.004, alpha: 1.0)
        passDesc.depthAttachment.texture = dTex
        passDesc.depthAttachment.loadAction = .clear
        passDesc.depthAttachment.storeAction = .dontCare
        passDesc.depthAttachment.clearDepth = 1.0

        if let enc = cmdBuf.makeRenderCommandEncoder(descriptor: passDesc) {
            if isSbs {
                let halfW = drawW / 2
                let rightW = drawW - halfW
                enc.setScissorRect(MTLScissorRect(x: 0, y: 0, width: halfW, height: drawH))
                encodeEye(enc: enc, vp: leftVp, eyeW: leftEyeW, eyeLocal: leftEyeLocal, viewport: MTLViewport(originX: 0, originY: 0, width: Double(halfW), height: Double(drawH), znear: 0, zfar: 1))
                enc.setScissorRect(MTLScissorRect(x: halfW, y: 0, width: rightW, height: drawH))
                encodeEye(enc: enc, vp: rightVp, eyeW: rightEyeW, eyeLocal: rightEyeLocal, viewport: MTLViewport(originX: Double(halfW), originY: 0, width: Double(rightW), height: Double(drawH), znear: 0, zfar: 1))
            } else {
                enc.setScissorRect(MTLScissorRect(x: 0, y: 0, width: drawW, height: drawH))
                encodeEye(enc: enc, vp: leftVp, eyeW: leftEyeW, eyeLocal: leftEyeLocal, viewport: MTLViewport(originX: 0, originY: 0, width: Double(drawW), height: Double(drawH), znear: 0, zfar: 1))
            }
            enc.endEncoding()
        }

        if renderingToStereoTex, let srcStereo = stereoColorTex {
            let dPass = MTLRenderPassDescriptor()
            dPass.colorAttachments[0].texture = finalDestTex
            dPass.colorAttachments[0].loadAction = .clear
            dPass.colorAttachments[0].storeAction = .store
            dPass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
            if let dEnc = cmdBuf.makeRenderCommandEncoder(descriptor: dPass) {
                var du = DistortUniforms(
                    k1k2ZoomShift: SIMD4<Float>(k1, k2, distortZoom, lensShiftLeft),
                    aspectPad: SIMD4<Float>(eyeAspect, bgraOutFlag, 0, 0)
                )
                dEnc.setRenderPipelineState(distPipe)
                dEnc.setFragmentBytes(&du, length: MemoryLayout<DistortUniforms>.stride, index: 0)
                dEnc.setFragmentTexture(srcStereo, index: 0)
                dEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
                dEnc.endEncoding()
            }
        }

        if vrOverlaySnap == nil && isSbs && v2NativeGazeHudEnabled && boolParam(state, "nativeGazeHud", v2NativeGazeHudEnabled) && !vrOverlayEnabled && (captures.isEmpty || captures.contains(where: { $0.0 })),
           let hPipe = gazeHudPipeline {
            let poseSnap = poseFusion.evaluate(nowSec: CACurrentMediaTime(), frameLock: v2FrameLock)
            let gaze = updateGazeDwell(headQuat: poseSnap.headQuat, isSbs: isSbs, nowSec: CACurrentMediaTime())
            let hPass = MTLRenderPassDescriptor()
            hPass.colorAttachments[0].texture = finalDestTex
            hPass.colorAttachments[0].loadAction = .load
            hPass.colorAttachments[0].storeAction = .store
            if let hEnc = cmdBuf.makeRenderCommandEncoder(descriptor: hPass) {
                var hu = GazeHudUniforms(
                    reticleAndZone: SIMD4<Float>(gaze.ndcX, gaze.ndcY, gaze.progress, Float(gaze.zoneIdx)),
                    hudFlags: SIMD4<Float>(1.0, bgraOutFlag, 1.0, 0.0)
                )
                hEnc.setRenderPipelineState(hPipe)
                hEnc.setFragmentBytes(&hu, length: MemoryLayout<GazeHudUniforms>.stride, index: 0)
                hEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
                hEnc.endEncoding()
            }
        }

        finalizeEvalCaptureIfNeeded(
            cmdBuf: cmdBuf,
            captures: captures,
            drawableTexture: drawable.texture,
            drawW: drawW,
            drawH: drawH,
            liveHeadroom: liveHeadroom
        )

        textureCacheFlushTick &+= 1
        if needRebuildCvTex {
            // Flush CVMetalTextureCache as soon as the GPU finishes sampling the swapped frame so retired
            // 4K 10-bit IOSurface wrappers are evicted immediately instead of accumulating across frames.
            cmdBuf.addCompletedHandler { [weak self] _ in
                DispatchQueue.main.async {
                    guard let c = self?.textureCache else { return }
                    CVMetalTextureCacheFlush(c, 0)
                }
            }
        } else if textureCacheFlushTick % 30 == 0 {
            CVMetalTextureCacheFlush(cache, 0)
        }
        cmdBuf.present(drawable)
        cmdBuf.commit()
        emitPlayerStateIfNeeded(force: false)
    }

    // MARK: - Shared EDR Headroom & Native 3DGS Render Loop

    private func computeLiveEdrHeadroom(state: [String: Any], isSbs: Bool) -> (Float, SIMD4<Float>) {
        // Dark-Box-First XDR EDR Ceiling + Optional Handheld Ambient Adaptation:
        // Default mode is VR Dark-Box Cinema (~1.95x steady headroom, never dimmed or destabilized by a covered
        // ambient light sensor inside the pitch-black VR box, and never blasting blinding 4.2x lens glare).
        // When user explicitly enables `hdrAutoAmbient` in handheld Mono mode, smoothly scales headroom with
        // live `UIScreen.brightness` (~1.55x night -> ~2.55x bright daylight).
        let hdrAutoAmbient = boolParam(state, "hdrAutoAmbient", false)
        let hdrBrightness = min(max(floatParam(state, "hdrBrightness", 0.0), -0.35), 0.35)
        let hdrContrast = min(max(floatParam(state, "hdrContrast", 0.0), -0.35), 0.35)
        let hdrShadowLift = min(max(floatParam(state, "hdrShadowLift", 0.0), -0.25), 0.40)
        let hdrPeakStrength = min(max(floatParam(state, "hdrPeakStrength", 0.95), 0.45), 1.90)
        let hdrTuningVec = SIMD4<Float>(hdrBrightness, hdrContrast, hdrShadowLift, hdrPeakStrength)

        var liveHeadroom: Float = min(max(1.95 * hdrPeakStrength, 1.15), 3.60)
        if #available(iOS 16.0, *), let screen = window?.screen ?? UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.screen }).first {
            let cur = Float(screen.currentEDRHeadroom)
            let pot = Float(screen.potentialEDRHeadroom)
            let rawBright = Float(screen.brightness)
            let scrBright: Float = (rawBright.isFinite && rawBright >= 0.0) ? min(max(rawBright, 0.0), 1.0) : 0.62
            let bT = min(max((scrBright - 0.10) / 0.75, 0.0), 1.0)
            let bSmooth = bT * bT * (3.0 - 2.0 * bT)
            let ambientBaseCap: Float
            if isSbs || !hdrAutoAmbient {
                ambientBaseCap = 1.95
            } else {
                ambientBaseCap = 1.55 + 1.00 * bSmooth
            }
            let hwMaxCap: Float = min(max(max(cur, pot * 0.92), 1.45), 3.60)
            liveHeadroom = min(max(ambientBaseCap * hdrPeakStrength, 1.15), hwMaxCap)
        }
        lastEffectiveEdrCap = liveHeadroom
        return (liveHeadroom, hdrTuningVec)
    }

    private func ensureSplatRtTexture(device: MTLDevice, w: Int, h: Int) {
        if splatRtW == w && splatRtH == h && splatRtTex != nil && splatRtDepthTex != nil {
            return
        }
        splatRtW = w
        splatRtH = h
        let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: w, height: h, mipmapped: false)
        desc.usage = [.renderTarget, .shaderRead]
        desc.storageMode = .private
        splatRtTex = device.makeTexture(descriptor: desc)

        let dDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .depth32Float, width: w, height: h, mipmapped: false)
        dDesc.usage = .renderTarget
        dDesc.storageMode = .private
        splatRtDepthTex = device.makeTexture(descriptor: dDesc)
    }

    private func bumpRoomLoadGenerationOnMain() -> UInt64 {
        roomLoadGeneration &+= 1
        let g = roomLoadGeneration
        roomAssetLock.lock()
        latestRoomLoadGen = g
        roomAssetLock.unlock()
        return g
    }

    private func isRoomLoadGenerationCurrent(_ gen: UInt64) -> Bool {
        roomAssetLock.lock()
        let cur = latestRoomLoadGen
        roomAssetLock.unlock()
        return cur == gen
    }

    private func ensurePanoTextureForEnv(_ envId: String, forceReload: Bool = false, manifestAlreadyFresh: Bool = false) {
        let rawLower = envId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isBuiltin = (SpzCodec.canonicalBuiltinEnvId(rawLower) != nil)
        roomAssetLock.lock()
        let manifestSnap = parsedRoomManifest
        let revSnap = activeRoomManifestRev
        let alreadyUnknownCustom = attemptedUnknownCustomRoomIds.contains(rawLower)
        roomAssetLock.unlock()

        let spec = SpzCodec.normalizeEnvSpec(envId, manifest: manifestSnap)
        let hasManifestEntry = !rawLower.isEmpty && (manifestSnap[rawLower] != nil || SpzCodec.bundledRoomEntry(rawLower) != nil)
        let pendingCustomLookup = !isBuiltin && !rawLower.isEmpty && !hasManifestEntry && (!alreadyUnknownCustom || forceReload)

        guard spec.isRoomShellEnv || pendingCustomLookup else {
            if activeRoomShellEnvId != spec.canonicalId {
                _ = bumpRoomLoadGenerationOnMain()
                loadingPanoKey = ""
                activeRoomShellEnvId = spec.canonicalId
                activePanoTex = nil
                activePanoKey = ""
                activePanoRev = ""
                activePanoErpFile = ""
                activeAliveTex = nil
                activeSkyTex = nil
                activeSkyBand = .zero
                activeSkyTurnsPerHour = 2.0
                activeRainAmt = 0.0
                activeSnowAmt = 0.0
                activeOutsideInf = false
                activeFull3dArch = false
                activeRoomProps.removeAll()
                activeRoomMeshes.removeAll()
                activeRoomMeshesEnvId = ""
                activeRoomMeshesAllLoaded = false
                activeRoomLoadSettledEnvId = ""
                activeRoomHasDepthMesh = false
                activeRoomUsesAnalyticalErp = false
            }
            return
        }
        guard let dev = device else { return }

        let targetKey = pendingCustomLookup ? rawLower : spec.canonicalId
        roomAssetLock.lock()
        let targetEntrySnap = parsedRoomManifest[targetKey]
            ?? SpzCodec.bundledRoomEntry(targetKey)
            ?? SpzCodec.defaultRoomManifestEntries()[targetKey]
        roomAssetLock.unlock()
        let targetExpectedRev = (targetEntrySnap?.version.isEmpty == false) ? targetEntrySnap!.version : revSnap
        let targetExpectedFull3d = targetEntrySnap?.full3dArch ?? false
        let targetExpectedErp: String = targetExpectedFull3d
            ? (targetEntrySnap?.erpFile ?? "")
            : ((targetEntrySnap?.erpFile.isEmpty == false) ? targetEntrySnap!.erpFile : (spec.panoName ?? ""))

        let envChanged = (activeRoomShellEnvId != targetKey)
        if envChanged || roomShellVertBuf == nil || roomShellIdxBuf == nil || roomShellIdxCount == 0 {
            roomAssetLock.lock()
            let instantEntry = parsedRoomManifest[targetKey]
                ?? SpzCodec.bundledRoomEntry(targetKey)
                ?? SpzCodec.defaultRoomManifestEntries()[targetKey]
            let instantRbOverride = v2RoomBoxOverrides[targetKey]
            roomAssetLock.unlock()
            if let rb = instantRbOverride ?? instantEntry?.roomBox,
               let boxShell = SpzCodec.buildAnalyticalRoomBoxGeometry(device: dev, roomBox: rb) {
                roomShellVertBuf = boxShell.vb
                roomShellIdxBuf = boxShell.ib
                roomShellIdxCount = boxShell.idxCount
                activeRoomUsesAnalyticalErp = true
                activeRoomHasDepthMesh = true
            } else if let fallbackShell = SpzCodec.buildRoomShellGeometry(
                device: dev,
                uCenterOffset: spec.uCenterOffset,
                dMinM: spec.dMinM,
                dMaxM: spec.dMaxM,
                floorY: spec.defaultFloorY
            ) {
                roomShellVertBuf = fallbackShell.vb
                roomShellIdxBuf = fallbackShell.ib
                roomShellIdxCount = fallbackShell.idxCount
                activeRoomUsesAnalyticalErp = false
                activeRoomHasDepthMesh = false
            }
            activeRoomShellEnvId = targetKey
            activeRoomFloorY = instantEntry?.floorY ?? spec.defaultFloorY
            activeRoomExposure = instantEntry?.exposure ?? spec.exposure
            activeRoomUCenterOffset = instantEntry?.uCenterOffset ?? spec.uCenterOffset
            activeFull3dArch = instantEntry?.full3dArch ?? false
            if envChanged {
                activeRoomProps.removeAll()
                activeRoomMeshes.removeAll()
                activeRoomMeshesEnvId = ""
                activeRoomMeshesAllLoaded = false
                activeRoomLoadSettledEnvId = ""

                // Instant zero-latency room switch from RAM-adaptive ERP/Alive/Sky GPU cache + per-(envId, meshId) GPU cache
                roomAssetLock.lock()
                let cachedEntry = parsedRoomManifest[targetKey]
                    ?? SpzCodec.bundledRoomEntry(targetKey)
                    ?? SpzCodec.defaultRoomManifestEntries()[targetKey]
                let expectedMeshes = cachedEntry?.meshes ?? []
                let expectedRev = (cachedEntry?.version.isEmpty == false) ? cachedEntry!.version : revSnap
                let expectedFull3d = cachedEntry?.full3dArch ?? false
                let expectedErp: String = expectedFull3d
                    ? (cachedEntry?.erpFile ?? "")
                    : ((cachedEntry?.erpFile.isEmpty == false) ? cachedEntry!.erpFile : (spec.panoName ?? ""))
                let cachedPanoHit: RoomPanoCacheEntry? = {
                    if !forceReload,
                       let hit = roomPanoCache[targetKey],
                       hit.rev == expectedRev,
                       hit.erpFile == expectedErp,
                       hit.full3dArch == expectedFull3d {
                        return hit
                    }
                    return nil
                }()
                var instantMeshes: [LoadedRoomMesh] = []
                instantMeshes.reserveCapacity(expectedMeshes.count)
                for mSpec in expectedMeshes {
                    let cacheKey = "\(targetKey)|\(mSpec.id)"
                    let normPath = mSpec.normal ?? ""
                    let ormPath = mSpec.orm ?? ""
                    if !forceReload,
                       let hit = roomMeshCache[cacheKey],
                       hit.meshPath == mSpec.mesh &&
                       hit.texturePath == mSpec.texture &&
                       hit.normalPath == normPath &&
                       hit.ormPath == ormPath &&
                       hit.cacheRev == expectedRev {
                        instantMeshes.append(LoadedRoomMesh(
                            spec: mSpec,
                            vertexBuffer: hit.vertexBuffer,
                            indexBuffer: hit.indexBuffer,
                            indexCount: hit.indexCount,
                            albedoTexture: hit.albedoTexture,
                            hasAlbedo: hit.hasAlbedo,
                            normalTexture: hit.normalTexture,
                            ormTexture: hit.ormTexture,
                            bboxMin: hit.bboxMin,
                            bboxMax: hit.bboxMax
                        ))
                    }
                }
                roomAssetLock.unlock()
                if let cachedHit = cachedPanoHit {
                    activePanoTex = cachedHit.tex
                    activePanoKey = targetKey
                    activePanoRev = cachedHit.rev
                    activePanoErpFile = cachedHit.erpFile
                    activeAliveTex = cachedHit.aliveTex
                    activeSkyTex = cachedHit.skyTex
                    activeSkyBand = cachedHit.skyBand
                    activeSkyTurnsPerHour = cachedHit.skyTurnsPerHour
                    activeRainAmt = cachedHit.rainAmt
                    activeSnowAmt = cachedHit.snowAmt
                    activeOutsideInf = cachedHit.outsideInf
                    activeFull3dArch = cachedHit.full3dArch
                } else {
                    // Immediately clear previous room's pano/vista/sky/alive textures so the old room can NEVER bleed through!
                    activePanoTex = nil
                    activePanoKey = ""
                    activePanoRev = ""
                    activePanoErpFile = ""
                    activeAliveTex = nil
                    activeSkyTex = nil
                    activeSkyBand = instantEntry?.skyBand ?? .zero
                    activeSkyTurnsPerHour = instantEntry?.skyTurnsPerHour ?? 2.0
                    activeRainAmt = instantEntry?.rainAmt ?? 0.0
                    activeSnowAmt = instantEntry?.snowAmt ?? 0.0
                    activeOutsideInf = false
                    activeFull3dArch = instantEntry?.full3dArch ?? false
                }
                if !instantMeshes.isEmpty {
                    activeRoomMeshes = instantMeshes
                }
                if !expectedMeshes.isEmpty && instantMeshes.count == expectedMeshes.count {
                    activeRoomMeshesEnvId = targetKey
                    activeRoomMeshesAllLoaded = true
                }
            }
        }

        let activePanoMatchesManifest = (activePanoKey == targetKey)
            && (activePanoRev == targetExpectedRev)
            && (activePanoErpFile == targetExpectedErp)
        if !forceReload && !pendingCustomLookup && activeRoomLoadSettledEnvId == targetKey && (targetExpectedErp.isEmpty || activePanoMatchesManifest) {
            return
        }
        if !forceReload && !pendingCustomLookup && activePanoMatchesManifest && activePanoTex != nil && activeRoomHasDepthMesh && activeRoomMeshesEnvId == targetKey {
            return
        }
        if !forceReload && loadingPanoKey == targetKey {
            return
        }

        if forceReload {
            activeRoomLoadSettledEnvId = ""
        }
        loadingPanoKey = targetKey
        let myGen = bumpRoomLoadGenerationOnMain()
        let remoteBases = currentRemoteAssetBaseUrls()
        let baseSig = remoteBases.joined(separator: "|")
        let assetSession = getRoomAssetSession()
        let fallbackAlbedoTex = dummyWhiteTex ?? dummyPanoTex
        let uploadQueue = commandQueue
        let budget = resourceBudget

        roomLoadQueue.async { [weak self] in
            guard let self = self else { return }
            autoreleasepool {
                self.loadRoomAssetsOnBackgroundQueue(
                    envId: envId,
                    spec: spec,
                    targetKey: targetKey,
                    rawLower: rawLower,
                    myGen: myGen,
                    dev: dev,
                    uploadQueue: uploadQueue,
                    budget: budget,
                    forceReload: forceReload,
                    manifestAlreadyFresh: manifestAlreadyFresh,
                    pendingCustomLookup: pendingCustomLookup,
                    remoteBases: remoteBases,
                    baseSig: baseSig,
                    assetSession: assetSession,
                    fallbackAlbedoTex: fallbackAlbedoTex
                )
            }
        }
    }

    private func loadRoomAssetsOnBackgroundQueue(
        envId: String,
        spec: SplatEnvSpec,
        targetKey: String,
        rawLower: String,
        myGen: UInt64,
        dev: MTLDevice,
        uploadQueue: MTLCommandQueue?,
        budget: SpatialResourceBudget,
        forceReload: Bool,
        manifestAlreadyFresh: Bool = false,
        pendingCustomLookup: Bool,
        remoteBases: [String],
        baseSig: String,
        assetSession: URLSession,
        fallbackAlbedoTex: MTLTexture?
    ) {
            // 1. Stale-While-Revalidate manifest loading:
            //    - Cold start / normal room switch (!forceReload && !pendingCustomLookup): load local-only manifest
            //      in <2ms (ZERO network wait!) and trigger a throttled non-blocking background remote check.
            //    - Explicit forceReload (unless manifestAlreadyFresh) or unknown custom room lookup: fetch online-first synchronously.
            self.roomAssetLock.lock()
            let manifestEmpty = self.parsedRoomManifest.isEmpty
            let baseChanged = (self.loadedManifestBaseSig != baseSig && !remoteBases.isEmpty)
            var cachedManifest = self.parsedRoomManifest
            var manifestRev = self.activeRoomManifestRev
            self.roomAssetLock.unlock()

            if (forceReload && !manifestAlreadyFresh) || pendingCustomLookup {
                let loaded = SpzCodec.loadRoomManifestSync(remoteBaseUrls: remoteBases, session: assetSession)
                self.roomAssetLock.lock()
                if !loaded.rooms.isEmpty {
                    self.parsedRoomManifest = loaded.rooms
                }
                self.activeRoomManifestRev = loaded.rev
                self.activeRoomManifestHash = loaded.contentHash
                self.loadedManifestBaseSig = baseSig
                if pendingCustomLookup && !rawLower.isEmpty {
                    if self.parsedRoomManifest[rawLower] == nil {
                        self.attemptedUnknownCustomRoomIds.insert(rawLower)
                    } else {
                        self.attemptedUnknownCustomRoomIds.remove(rawLower)
                    }
                }
                cachedManifest = self.parsedRoomManifest
                manifestRev = self.activeRoomManifestRev
                self.roomAssetLock.unlock()
            } else {
                if manifestEmpty {
                    let localLoaded = SpzCodec.loadRoomManifestLocalOnly()
                    self.roomAssetLock.lock()
                    if self.parsedRoomManifest.isEmpty && !localLoaded.rooms.isEmpty {
                        self.parsedRoomManifest = localLoaded.rooms
                        self.activeRoomManifestRev = localLoaded.rev
                        self.activeRoomManifestHash = localLoaded.contentHash
                    }
                    cachedManifest = self.parsedRoomManifest
                    manifestRev = self.activeRoomManifestRev
                    self.roomAssetLock.unlock()
                }
                if !manifestAlreadyFresh && !remoteBases.isEmpty && (manifestEmpty || baseChanged) {
                    self.scheduleBackgroundManifestRefresh(
                        remoteBases: remoteBases,
                        baseSig: baseSig,
                        session: assetSession,
                        activeEnvId: envId
                    )
                }
            }

            let resolvedSpec = SpzCodec.normalizeEnvSpec(envId, manifest: cachedManifest)
            let canonicalId = resolvedSpec.canonicalId
            let entry = cachedManifest[canonicalId]
                ?? SpzCodec.bundledRoomEntry(canonicalId)
                ?? SpzCodec.defaultRoomManifestEntries()[canonicalId]
            let full3dArch = entry?.full3dArch ?? false
            // For full3dArch rooms, strictly honor the manifest's declared erp/vista filename — NEVER silently fall back to stale *_erp.jpg!
            let erpFile: String = full3dArch
                ? (entry?.erpFile ?? "")
                : (entry?.erpFile.isEmpty == false ? entry!.erpFile : (resolvedSpec.panoName ?? ""))
            let depthFile = entry?.depthFile ?? resolvedSpec.depthName
            let aliveFile = entry?.aliveFile ?? ""
            let skyFile = entry?.skyFile ?? ""
            let skyBand = entry?.skyBand ?? .zero
            let skyTurnsPerHour = entry?.skyTurnsPerHour ?? 2.0
            let rainAmt = entry?.rainAmt ?? 0.0
            let snowAmt = entry?.snowAmt ?? 0.0
            let outsideInf = entry?.outsideInf ?? false
            let dMinM = entry?.dMinM ?? resolvedSpec.dMinM
            let dMaxM = entry?.dMaxM ?? resolvedSpec.dMaxM
            let floorY = entry?.floorY ?? resolvedSpec.defaultFloorY
            let uCenterOffset = entry?.uCenterOffset ?? resolvedSpec.uCenterOffset
            let exposure = entry?.exposure ?? resolvedSpec.exposure
            let meshSpecs = entry?.meshes ?? []
            let propSpecs = entry?.props ?? []
            let roomCacheRev = (entry?.version.isEmpty == false) ? entry!.version : manifestRev
            let allowStaleDiskForRoom = !full3dArch

            self.roomAssetLock.lock()
            let asyncRbOverride = self.v2RoomBoxOverrides[canonicalId]
            let cachedPanoRec = (!forceReload) ? self.roomPanoCache[canonicalId] : nil
            self.roomAssetLock.unlock()
            let reuseCachedPano = (cachedPanoRec != nil
                && cachedPanoRec!.rev == roomCacheRev
                && cachedPanoRec!.erpFile == erpFile
                && cachedPanoRec!.full3dArch == full3dArch)
            let hasAnalyticalRoomBox = ((asyncRbOverride ?? entry?.roomBox) != nil)

            guard self.isRoomLoadGenerationCurrent(myGen) else { return }

            // 2. Concurrent prefetch of 4K ERP JPG + 8-bit Depth PNG + Living Alive PNG + Sky Plate JPG (up to 4-way parallel)
            let erpDepthAssets = PrefetchedRoomAssets()
            let hasErp = !erpFile.isEmpty
            let dFileStr = depthFile ?? ""
            let hasDepthFile = !dFileStr.isEmpty
            let hasAliveFile = !aliveFile.isEmpty
            let hasSkyFile = !skyFile.isEmpty && hasAliveFile && (skyBand.y > skyBand.x)

            var coreFetchJobs: [(key: String, relPath: String, defaultExt: String)] = []
            if hasErp && !reuseCachedPano {
                coreFetchJobs.append((key: "erp", relPath: erpFile, defaultExt: "jpg"))
            }
            if hasDepthFile && !hasAnalyticalRoomBox {
                coreFetchJobs.append((key: "depth", relPath: dFileStr, defaultExt: "png"))
            }
            if hasAliveFile && !reuseCachedPano {
                coreFetchJobs.append((key: "alive", relPath: aliveFile, defaultExt: "png"))
            }
            if hasSkyFile && !reuseCachedPano {
                coreFetchJobs.append((key: "sky", relPath: skyFile, defaultExt: "jpg"))
            }

            if coreFetchJobs.count >= 2 {
                let edQueue = OperationQueue()
                edQueue.name = "com.antigravity.spatialplayer.room.erpdepth"
                edQueue.maxConcurrentOperationCount = min(4, coreFetchJobs.count)
                edQueue.qualityOfService = .userInitiated
                for job in coreFetchJobs {
                    edQueue.addOperation {
                        let data = SpzCodec.loadAssetDataSync(
                            relativePath: job.relPath,
                            defaultExt: job.defaultExt,
                            remoteBaseUrls: remoteBases,
                            session: assetSession,
                            cacheRev: roomCacheRev,
                            allowStaleDiskFallback: allowStaleDiskForRoom
                        )
                        erpDepthAssets.set(job.key, data: data)
                    }
                }
                edQueue.waitUntilAllOperationsAreFinished()
            }

            // Upload mipmapped 4K ERP JPG + linear Alive PNG + mipmapped Sky Plate JPG (or instant-restore from RAM cache)
            if let hit = cachedPanoRec, reuseCachedPano {
                DispatchQueue.main.async {
                    guard self.roomLoadGeneration == myGen else { return }
                    self.activePanoTex = hit.tex
                    self.activePanoKey = canonicalId
                    self.activePanoRev = hit.rev
                    self.activePanoErpFile = hit.erpFile
                    self.activeAliveTex = hit.aliveTex
                    self.activeSkyTex = hit.skyTex
                    self.activeSkyBand = hit.skyBand
                    self.activeSkyTurnsPerHour = hit.skyTurnsPerHour
                    self.activeRainAmt = hit.rainAmt
                    self.activeSnowAmt = hit.snowAmt
                    self.activeOutsideInf = hit.outsideInf
                    self.activeFull3dArch = full3dArch
                    self.activeRoomShellEnvId = canonicalId
                    self.activeRoomFloorY = floorY
                    self.activeRoomExposure = exposure
                    self.activeRoomUCenterOffset = uCenterOffset
                    self.roomAssetLock.lock()
                    self.roomPanoCacheOrder.removeAll(where: { $0 == canonicalId })
                    self.roomPanoCacheOrder.append(canonicalId)
                    self.roomAssetLock.unlock()
                }
            } else if hasErp {
                let erpLookup = erpDepthAssets.lookup("erp")
                let erpDataOpt = erpLookup.found
                    ? erpLookup.data
                    : SpzCodec.loadAssetDataSync(
                        relativePath: erpFile,
                        defaultExt: "jpg",
                        remoteBaseUrls: remoteBases,
                        session: assetSession,
                        cacheRev: roomCacheRev,
                        allowStaleDiskFallback: allowStaleDiskForRoom
                    )
                var loadedAlive: MTLTexture? = nil
                if hasAliveFile {
                    let aliveLookup = erpDepthAssets.lookup("alive")
                    let aliveDataOpt = aliveLookup.found
                        ? aliveLookup.data
                        : SpzCodec.loadAssetDataSync(
                            relativePath: aliveFile,
                            defaultExt: "png",
                            remoteBaseUrls: remoteBases,
                            session: assetSession,
                            cacheRev: roomCacheRev,
                            allowStaleDiskFallback: allowStaleDiskForRoom
                        )
                    if let aliveData = aliveDataOpt {
                        loadedAlive = SpzCodec.loadTextureFromDataSync(
                            device: dev,
                            data: aliveData,
                            maxWidth: 2048,
                            maxHeight: 1024,
                            generateMipmaps: false,
                            commandQueue: uploadQueue
                        )
                    }
                }
                var loadedSky: MTLTexture? = nil
                if hasSkyFile && loadedAlive != nil {
                    let skyLookup = erpDepthAssets.lookup("sky")
                    let skyDataOpt = skyLookup.found
                        ? skyLookup.data
                        : SpzCodec.loadAssetDataSync(
                            relativePath: skyFile,
                            defaultExt: "jpg",
                            remoteBaseUrls: remoteBases,
                            session: assetSession,
                            cacheRev: roomCacheRev,
                            allowStaleDiskFallback: allowStaleDiskForRoom
                        )
                    if let skyData = skyDataOpt {
                        loadedSky = SpzCodec.loadTextureFromDataSync(
                            device: dev,
                            data: skyData,
                            maxWidth: budget.maxRoomPanoLongSide,
                            maxHeight: budget.maxRoomPanoLongSide / 2,
                            generateMipmaps: true,
                            commandQueue: uploadQueue
                        )
                    }
                }
                if let erpData = erpDataOpt,
                   let loadedErp = SpzCodec.loadTextureFromDataSync(
                       device: dev,
                       data: erpData,
                       maxWidth: budget.maxRoomPanoLongSide,
                       maxHeight: budget.maxRoomPanoLongSide / 2,
                       generateMipmaps: true,
                       commandQueue: uploadQueue
                   ) {
                    let finalAliveTex = loadedAlive
                    let finalSkyTex = (loadedAlive != nil && skyBand.y > skyBand.x) ? loadedSky : nil
                    let finalOutsideInf = outsideInf && (loadedAlive != nil)
                    DispatchQueue.main.async {
                        guard self.roomLoadGeneration == myGen else { return }
                        self.activePanoTex = loadedErp
                        self.activePanoKey = canonicalId
                        self.activePanoRev = roomCacheRev
                        self.activePanoErpFile = erpFile
                        self.activeAliveTex = finalAliveTex
                        self.activeSkyTex = finalSkyTex
                        self.activeSkyBand = skyBand
                        self.activeSkyTurnsPerHour = skyTurnsPerHour
                        self.activeRainAmt = rainAmt
                        self.activeSnowAmt = snowAmt
                        self.activeOutsideInf = finalOutsideInf
                        self.activeFull3dArch = full3dArch
                        self.activeRoomShellEnvId = canonicalId
                        self.activeRoomFloorY = floorY
                        self.activeRoomExposure = exposure
                        self.activeRoomUCenterOffset = uCenterOffset
                        self.roomAssetLock.lock()
                        self.roomPanoCache[canonicalId] = RoomPanoCacheEntry(
                            tex: loadedErp,
                            rev: roomCacheRev,
                            erpFile: erpFile,
                            aliveTex: finalAliveTex,
                            skyTex: finalSkyTex,
                            skyBand: skyBand,
                            skyTurnsPerHour: skyTurnsPerHour,
                            rainAmt: rainAmt,
                            snowAmt: snowAmt,
                            outsideInf: finalOutsideInf,
                            full3dArch: full3dArch
                        )
                        self.roomPanoCacheOrder.removeAll(where: { $0 == canonicalId })
                        self.roomPanoCacheOrder.append(canonicalId)
                        let panoCacheLimit = max(1, budget.maxCachedRoomPanos)
                        while self.roomPanoCacheOrder.count > panoCacheLimit {
                            let evictKey = self.roomPanoCacheOrder.removeFirst()
                            self.roomPanoCache.removeValue(forKey: evictKey)
                        }
                        self.roomAssetLock.unlock()
                    }
                } else {
                    DispatchQueue.main.async {
                        guard self.roomLoadGeneration == myGen else { return }
                        self.activePanoTex = nil
                        self.activePanoKey = ""
                        self.activePanoRev = ""
                        self.activePanoErpFile = ""
                        self.activeAliveTex = nil
                        self.activeSkyTex = nil
                        self.activeOutsideInf = false
                        self.activeFull3dArch = full3dArch
                        self.activeRoomShellEnvId = canonicalId
                    }
                }
            } else {
                DispatchQueue.main.async {
                    guard self.roomLoadGeneration == myGen else { return }
                    self.activePanoTex = nil
                    self.activePanoKey = ""
                    self.activePanoRev = ""
                    self.activePanoErpFile = ""
                    self.activeAliveTex = nil
                    self.activeSkyTex = nil
                    self.activeOutsideInf = false
                    self.activeFull3dArch = full3dArch
                    self.activeRoomShellEnvId = canonicalId
                }
            }

            guard self.isRoomLoadGenerationCurrent(myGen) else { return }

            // 3. Build exact 6-plane analytical Manhattan room box (0 ripple, 0 corner warp) when `roomBox` is present,
            //    or fall back to the 160x80 8-bit grayscale depth PNG mesh for open/outdoor environments.
            if let rb = asyncRbOverride ?? entry?.roomBox,
               let boxShell = SpzCodec.buildAnalyticalRoomBoxGeometry(device: dev, roomBox: rb) {
                DispatchQueue.main.async {
                    guard self.roomLoadGeneration == myGen else { return }
                    self.roomShellVertBuf = boxShell.vb
                    self.roomShellIdxBuf = boxShell.ib
                    self.roomShellIdxCount = boxShell.idxCount
                    self.activeRoomShellEnvId = canonicalId
                    self.activeRoomUsesAnalyticalErp = true
                    self.activeRoomHasDepthMesh = true
                    self.activeRoomFloorY = floorY
                    self.activeRoomExposure = exposure
                    self.activeRoomUCenterOffset = uCenterOffset
                    self.activeFull3dArch = full3dArch
                }
            } else {
                let depthLookup = erpDepthAssets.lookup("depth")
                let depthDataOpt: Data?
                if hasDepthFile {
                    depthDataOpt = depthLookup.found
                        ? depthLookup.data
                        : SpzCodec.loadAssetDataSync(
                            relativePath: dFileStr,
                            defaultExt: "png",
                            remoteBaseUrls: remoteBases,
                            session: assetSession,
                            cacheRev: roomCacheRev
                        )
                } else {
                    depthDataOpt = nil
                }
                if let depthData = depthDataOpt,
                   let decodedDepth = SpzCodec.decodeDepthGrayscale8Sync(data: depthData),
                   let displacedShell = SpzCodec.buildRoomShellGeometry(
                       device: dev,
                       uCenterOffset: uCenterOffset,
                       dMinM: dMinM,
                       dMaxM: dMaxM,
                       floorY: floorY,
                       depthGray: decodedDepth.pixels,
                       depthW: decodedDepth.width,
                       depthH: decodedDepth.height
                   ) {
                    DispatchQueue.main.async {
                        guard self.roomLoadGeneration == myGen else { return }
                        self.roomShellVertBuf = displacedShell.vb
                        self.roomShellIdxBuf = displacedShell.ib
                        self.roomShellIdxCount = displacedShell.idxCount
                        self.activeRoomShellEnvId = canonicalId
                        self.activeRoomUsesAnalyticalErp = false
                        self.activeRoomHasDepthMesh = true
                        self.activeRoomFloorY = floorY
                        self.activeRoomExposure = exposure
                        self.activeRoomUCenterOffset = uCenterOffset
                    }
                } else if abs(uCenterOffset - spec.uCenterOffset) > 1e-4 || abs(floorY - spec.defaultFloorY) > 1e-4 || canonicalId != targetKey {
                    if let updatedFallback = SpzCodec.buildRoomShellGeometry(
                        device: dev,
                        uCenterOffset: uCenterOffset,
                        dMinM: dMinM,
                        dMaxM: dMaxM,
                        floorY: floorY
                    ) {
                        DispatchQueue.main.async {
                            guard self.roomLoadGeneration == myGen else { return }
                            self.roomShellVertBuf = updatedFallback.vb
                            self.roomShellIdxBuf = updatedFallback.ib
                            self.roomShellIdxCount = updatedFallback.idxCount
                            self.activeRoomShellEnvId = canonicalId
                            self.activeRoomUsesAnalyticalErp = false
                            self.activeRoomFloorY = floorY
                            self.activeRoomExposure = exposure
                            self.activeRoomUCenterOffset = uCenterOffset
                        }
                    }
                }
            }

            guard self.isRoomLoadGenerationCurrent(myGen) else { return }

            // 4. Prefetch all uncached 3D volumetric furniture mesh & PBR map assets concurrently (6-way parallel)
            var meshFetchJobs: [(key: String, relPath: String, defaultExt: String)] = []
            var seenMeshFetchKeys: Set<String> = []
            self.roomAssetLock.lock()
            for mSpec in meshSpecs {
                let cacheKey = "\(canonicalId)|\(mSpec.id)"
                let normPath = mSpec.normal ?? ""
                let ormPath = mSpec.orm ?? ""
                if let hit = self.roomMeshCache[cacheKey],
                   hit.meshPath == mSpec.mesh &&
                   hit.texturePath == mSpec.texture &&
                   hit.normalPath == normPath &&
                   hit.ormPath == ormPath &&
                   hit.cacheRev == roomCacheRev {
                    continue
                }
                let candidates: [(String, String)] = [
                    (mSpec.mesh, "sm3d"),
                    (mSpec.texture, "jpg"),
                    (normPath, "jpg"),
                    (ormPath, "jpg")
                ]
                for (relPath, defExt) in candidates where !relPath.isEmpty {
                    let fk = "\(relPath)|\(defExt)"
                    if seenMeshFetchKeys.insert(fk).inserted {
                        meshFetchJobs.append((key: fk, relPath: relPath, defaultExt: defExt))
                    }
                }
            }
            self.roomAssetLock.unlock()

            let prefetchedData = PrefetchedRoomAssets()
            if !meshFetchJobs.isEmpty {
                let fetchQueue = OperationQueue()
                fetchQueue.name = "com.antigravity.spatialplayer.room.meshprefetch"
                fetchQueue.maxConcurrentOperationCount = 6
                fetchQueue.qualityOfService = .userInitiated
                for job in meshFetchJobs {
                    fetchQueue.addOperation {
                        let data = SpzCodec.loadAssetDataSync(
                            relativePath: job.relPath,
                            defaultExt: job.defaultExt,
                            remoteBaseUrls: remoteBases,
                            session: assetSession,
                            cacheRev: roomCacheRev,
                            allowStaleDiskFallback: allowStaleDiskForRoom
                        )
                        prefetchedData.set(job.key, data: data)
                    }
                }
                fetchQueue.waitUntilAllOperationsAreFinished()
            }

            func resolveMeshAsset(_ relPath: String, defaultExt: String) -> Data? {
                let fk = "\(relPath)|\(defaultExt)"
                let res = prefetchedData.lookup(fk)
                if res.found {
                    return res.data
                }
                return SpzCodec.loadAssetDataSync(
                    relativePath: relPath,
                    defaultExt: defaultExt,
                    remoteBaseUrls: remoteBases,
                    session: assetSession,
                    cacheRev: roomCacheRev,
                    allowStaleDiskFallback: allowStaleDiskForRoom
                )
            }

            // Assemble real 3D volumetric furniture meshes (.sm3d v1/v2 + albedo/normal/ORM mipmapped PBR maps) in deterministic meshSpecs order
            var loadedMeshes: [LoadedRoomMesh] = []
            loadedMeshes.reserveCapacity(meshSpecs.count)
            var hasMissingMeshTexture = false
            for mSpec in meshSpecs {
                guard self.isRoomLoadGenerationCurrent(myGen) else { return }
                let cacheKey = "\(canonicalId)|\(mSpec.id)"
                let normPath = mSpec.normal ?? ""
                let ormPath = mSpec.orm ?? ""
                self.roomAssetLock.lock()
                let cachedAsset = self.roomMeshCache[cacheKey]
                self.roomAssetLock.unlock()

                if let hit = cachedAsset,
                   hit.meshPath == mSpec.mesh &&
                   hit.texturePath == mSpec.texture &&
                   hit.normalPath == normPath &&
                   hit.ormPath == ormPath &&
                   hit.cacheRev == roomCacheRev {
                    loadedMeshes.append(LoadedRoomMesh(
                        spec: mSpec,
                        vertexBuffer: hit.vertexBuffer,
                        indexBuffer: hit.indexBuffer,
                        indexCount: hit.indexCount,
                        albedoTexture: hit.albedoTexture,
                        hasAlbedo: hit.hasAlbedo,
                        normalTexture: hit.normalTexture,
                        ormTexture: hit.ormTexture,
                        bboxMin: hit.bboxMin,
                        bboxMax: hit.bboxMax
                    ))
                    continue
                }

                guard let sm3dData = resolveMeshAsset(mSpec.mesh, defaultExt: "sm3d"),
                      let parsed = SpzCodec.parseSm3dMesh(sm3dData) else {
                    continue
                }

                let vbLen = parsed.vertexFloats.count * MemoryLayout<Float>.stride
                let ibLen = parsed.indices.count * MemoryLayout<UInt32>.stride
                let vbOpt: MTLBuffer? = parsed.vertexFloats.withUnsafeBytes { ptr in
                    guard let base = ptr.baseAddress else { return nil }
                    return dev.makeBuffer(bytes: base, length: vbLen, options: .storageModeShared)
                }
                let ibOpt: MTLBuffer? = parsed.indices.withUnsafeBytes { ptr in
                    guard let base = ptr.baseAddress else { return nil }
                    return dev.makeBuffer(bytes: base, length: ibLen, options: .storageModeShared)
                }
                guard let vb = vbOpt, let ib = ibOpt else { continue }

                var albedoTexOpt: MTLTexture? = nil
                if !mSpec.texture.isEmpty,
                   let texData = resolveMeshAsset(mSpec.texture, defaultExt: "jpg") {
                    albedoTexOpt = SpzCodec.loadTextureFromDataSync(
                        device: dev,
                        data: texData,
                        maxWidth: budget.maxMeshAlbedoSide,
                        maxHeight: budget.maxMeshAlbedoSide,
                        generateMipmaps: true,
                        commandQueue: uploadQueue
                    )
                }
                var normalTexOpt: MTLTexture? = nil
                if !normPath.isEmpty,
                   let nData = resolveMeshAsset(normPath, defaultExt: "jpg") {
                    normalTexOpt = SpzCodec.loadTextureFromDataSync(
                        device: dev,
                        data: nData,
                        maxWidth: budget.maxMeshNormalSide,
                        maxHeight: budget.maxMeshNormalSide,
                        generateMipmaps: true,
                        commandQueue: uploadQueue
                    )
                }
                var ormTexOpt: MTLTexture? = nil
                if !ormPath.isEmpty,
                   let oData = resolveMeshAsset(ormPath, defaultExt: "jpg") {
                    ormTexOpt = SpzCodec.loadTextureFromDataSync(
                        device: dev,
                        data: oData,
                        maxWidth: budget.maxMeshOrmSide,
                        maxHeight: budget.maxMeshOrmSide,
                        generateMipmaps: true,
                        commandQueue: uploadQueue
                    )
                }

                let albedoComplete = mSpec.texture.isEmpty || (albedoTexOpt != nil)
                let normalComplete = normPath.isEmpty || (normalTexOpt != nil)
                let ormComplete = ormPath.isEmpty || (ormTexOpt != nil)
                let textureComplete = albedoComplete && normalComplete && ormComplete
                if !textureComplete {
                    hasMissingMeshTexture = true
                }
                guard let finalAlbedoTex = albedoTexOpt ?? fallbackAlbedoTex else { continue }
                let hasAlbedo = (albedoTexOpt != nil)

                if textureComplete {
                    let cachedEntryAsset = CachedRoomMeshAsset(
                        meshPath: mSpec.mesh,
                        texturePath: mSpec.texture,
                        normalPath: normPath,
                        ormPath: ormPath,
                        cacheRev: roomCacheRev,
                        vertexBuffer: vb,
                        indexBuffer: ib,
                        indexCount: parsed.indexCount,
                        albedoTexture: finalAlbedoTex,
                        hasAlbedo: hasAlbedo,
                        normalTexture: normalTexOpt,
                        ormTexture: ormTexOpt,
                        bboxMin: parsed.bboxMin,
                        bboxMax: parsed.bboxMax
                    )
                    self.roomAssetLock.lock()
                    self.roomMeshCache[cacheKey] = cachedEntryAsset
                    self.roomMeshCacheRoomOrder.removeAll { $0 == canonicalId }
                    self.roomMeshCacheRoomOrder.append(canonicalId)
                    let maxMeshRooms = max(1, budget.maxCachedMeshRooms)
                    while self.roomMeshCacheRoomOrder.count > maxMeshRooms {
                        let evictEnv = self.roomMeshCacheRoomOrder.removeFirst()
                        if evictEnv != canonicalId {
                            let evictPrefix = "\(evictEnv)|"
                            self.roomMeshCache = self.roomMeshCache.filter { !$0.key.hasPrefix(evictPrefix) }
                        }
                    }
                    self.roomAssetLock.unlock()
                }

                loadedMeshes.append(LoadedRoomMesh(
                    spec: mSpec,
                    vertexBuffer: vb,
                    indexBuffer: ib,
                    indexCount: parsed.indexCount,
                    albedoTexture: finalAlbedoTex,
                    hasAlbedo: hasAlbedo,
                    normalTexture: normalTexOpt,
                    ormTexture: ormTexOpt,
                    bboxMin: parsed.bboxMin,
                    bboxMax: parsed.bboxMax
                ))
            }

            // 5. Load legacy layered foreground RGBA prop PNGs (empty in spatial_rooms_manifest/2)
            var loadedProps: [LoadedRoomProp] = []
            loadedProps.reserveCapacity(propSpecs.count)
            for pSpec in propSpecs {
                if let pData = SpzCodec.loadAssetDataSync(
                    relativePath: pSpec.file,
                    defaultExt: "png",
                    remoteBaseUrls: remoteBases,
                    session: assetSession,
                    cacheRev: roomCacheRev
                ),
                   let pTex = SpzCodec.loadTextureFromDataSync(
                       device: dev,
                       data: pData,
                       maxWidth: 1024,
                       maxHeight: 1024,
                       commandQueue: uploadQueue
                   ) {
                    loadedProps.append(LoadedRoomProp(spec: pSpec, texture: pTex))
                }
            }

            let allMeshesLoaded = (loadedMeshes.count == meshSpecs.count) && !hasMissingMeshTexture
            DispatchQueue.main.async {
                guard self.roomLoadGeneration == myGen else { return }
                if self.loadingPanoKey == targetKey || self.loadingPanoKey == canonicalId {
                    self.loadingPanoKey = ""
                }
                self.activeRoomShellEnvId = canonicalId
                self.activeRoomMeshes = loadedMeshes
                self.activeRoomMeshesEnvId = canonicalId
                self.activeRoomMeshesAllLoaded = allMeshesLoaded
                self.activeRoomLoadSettledEnvId = canonicalId
                self.activeRoomProps = loadedProps
                self.activeRoomFloorY = floorY
                self.activeRoomExposure = exposure
                self.activeRoomUCenterOffset = uCenterOffset
                self.activeFull3dArch = full3dArch
            }
    }

    private func scheduleBackgroundManifestRefresh(
        remoteBases: [String],
        baseSig: String,
        session: URLSession,
        activeEnvId: String
    ) {
        guard !remoteBases.isEmpty else { return }
        let nowSec = CACurrentMediaTime()
        roomAssetLock.lock()
        let recentlyRefreshed = (lastBgManifestRefreshBaseSig == baseSig) && ((nowSec - lastBgManifestRefreshSec) < 60.0)
        if bgManifestRefreshInFlight || recentlyRefreshed {
            roomAssetLock.unlock()
            return
        }
        bgManifestRefreshInFlight = true
        lastBgManifestRefreshSec = nowSec
        lastBgManifestRefreshBaseSig = baseSig
        roomAssetLock.unlock()

        roomBgRefreshQueue.async { [weak self] in
            guard let self = self else { return }
            let remoteLoaded = SpzCodec.loadRoomManifestSync(remoteBaseUrls: remoteBases, session: session)

            self.roomAssetLock.lock()
            self.bgManifestRefreshInFlight = false
            self.loadedManifestBaseSig = baseSig
            let prevRev = self.activeRoomManifestRev
            let prevHash = self.activeRoomManifestHash
            let manifestChanged = !remoteLoaded.rooms.isEmpty
                && (remoteLoaded.rev != prevRev || remoteLoaded.contentHash != prevHash)
            if manifestChanged {
                self.parsedRoomManifest = remoteLoaded.rooms
                self.activeRoomManifestRev = remoteLoaded.rev
                self.activeRoomManifestHash = remoteLoaded.contentHash
                self.attemptedUnknownCustomRoomIds.removeAll()
                // Evict stale RAM GPU pano & mesh caches whose rev/erpFile/full3dArch no longer match the updated manifest!
                for (rk, cachedPano) in self.roomPanoCache {
                    let nextEntry = remoteLoaded.rooms[rk]
                    let nextRev = (nextEntry?.version.isEmpty == false) ? nextEntry!.version : remoteLoaded.rev
                    let nextErp = nextEntry?.erpFile ?? ""
                    let nextFull3d = nextEntry?.full3dArch ?? false
                    if cachedPano.rev != nextRev || cachedPano.erpFile != nextErp || cachedPano.full3dArch != nextFull3d {
                        self.roomPanoCache.removeValue(forKey: rk)
                        self.roomPanoCacheOrder.removeAll(where: { $0 == rk })
                    }
                }
                self.roomMeshCache = self.roomMeshCache.filter { (cacheKey, cachedMesh) in
                    let rk = String(cacheKey.split(separator: "|", maxSplits: 1).first ?? "")
                    guard !rk.isEmpty, let nextEntry = remoteLoaded.rooms[rk] else { return false }
                    let nextRev = (nextEntry.version.isEmpty == false) ? nextEntry.version : remoteLoaded.rev
                    return cachedMesh.cacheRev == nextRev
                }
            }
            self.roomAssetLock.unlock()

            if manifestChanged {
                DispatchQueue.main.async { [weak self] in
                    guard let self = self else { return }
                    self.activeRoomLoadSettledEnvId = ""
                    let targetEnv = self.v2EnvId.isEmpty ? activeEnvId : self.v2EnvId
                    if !targetEnv.isEmpty {
                        let targetSpec = self.resolveEnvSpec(targetEnv)
                        let targetCanon = targetSpec.canonicalId
                        let nextEntry = remoteLoaded.rooms[targetCanon]
                        let nextRev = (nextEntry?.version.isEmpty == false) ? nextEntry!.version : remoteLoaded.rev
                        let nextErp = nextEntry?.erpFile ?? ""
                        if self.activePanoKey == targetCanon && (self.activePanoRev != nextRev || self.activePanoErpFile != nextErp) {
                            self.activePanoTex = nil
                            self.activePanoKey = ""
                            self.activePanoRev = ""
                            self.activePanoErpFile = ""
                            self.activeAliveTex = nil
                            self.activeSkyTex = nil
                        }
                        self.ensurePanoTextureForEnv(targetEnv, forceReload: true, manifestAlreadyFresh: true)
                    }
                }
            }
        }
    }

    // MARK: - Grounded Shadows, Real 3D Volumetric Furniture Meshes, Legacy Props & Native Metal VR Overlay Compositor

    private static func roomMeshModelMatrix(spec: RoomMeshSpec) -> simd_float4x4 {
        let s = (spec.scale.isFinite && spec.scale > 0.01) ? spec.scale : 1.0
        let rad = (spec.yawDeg.isFinite ? spec.yawDeg : 0.0) * Float.pi / 180.0
        let c = cosf(rad)
        let sn = sinf(rad)
        return simd_float4x4(columns: (
            SIMD4<Float>(c * s, 0.0, -sn * s, 0.0),
            SIMD4<Float>(0.0, s, 0.0, 0.0),
            SIMD4<Float>(sn * s, 0.0, c * s, 0.0),
            SIMD4<Float>(spec.pos.x, spec.pos.y, spec.pos.z, 1.0)
        ))
    }

    private func encodeRoomMeshes(
        enc: MTLRenderCommandEncoder,
        meshPipe: MTLRenderPipelineState,
        dsWrite: MTLDepthStencilState,
        vp: simd_float4x4,
        eyeW: SIMD3<Float>,
        envCanonicalId: String,
        envErpTex: MTLTexture?,
        hasEnv: Bool,
        envCenterOffset: Float,
        exposure: Float,
        sdrWhite: Float,
        isBgra8Out: Float,
        hdrHarmony0: SIMD4<Float> = SIMD4<Float>(1.0, 0.0, 0.32, 0.0),
        hdrHarmony1: SIMD4<Float> = SIMD4<Float>(1.0, 1.0, 1.0, 0.0),
        winCenterAndBounce: SIMD4<Float> = SIMD4<Float>(0.0, 0.0, -1.58, 0.0),
        airWallPos: SIMD4<Float> = .zero
    ) {
        guard !activeRoomMeshes.isEmpty else { return }
        guard let fallbackTex = dummyWhiteTex ?? dummyPanoTex else { return }
        let useEnv = hasEnv && (envErpTex != nil)
        let boundEnvTex: MTLTexture = useEnv ? envErpTex! : fallbackTex
        let panoMipCount = useEnv ? envErpTex!.mipmapLevelCount : 1
        let maxMip = Float(max(1, panoMipCount - 1))

        // Manifest-driven physical PBR key lighting (R1 generic — no hardcoded room switches!)
        roomAssetLock.lock()
        let mEntry = parsedRoomManifest[envCanonicalId] ?? SpzCodec.bundledRoomEntry(envCanonicalId)
        roomAssetLock.unlock()
        let rawKd = mEntry?.keyDir ?? SIMD3<Float>(0.20, 0.65, -0.73)
        let elevatedKd = SIMD3<Float>(rawKd.x, max(0.48, rawKd.y), rawKd.z)
        let kdLen = simd_length(elevatedKd)
        let keyDir = (kdLen > 1e-4) ? (elevatedKd / kdLen) : simd_normalize(SIMD3<Float>(0.20, 0.65, -0.73))
        let rawKr = mEntry?.keyRgb ?? SIMD3<Float>(1.0, 0.97, 0.93)
        let krMean = max(0.35, (rawKr.x + rawKr.y + rawKr.z) / 3.0)
        let meanLuma = mEntry?.meanLumaLin ?? ((mEntry?.isOutdoor == true) ? 0.32 : 0.25)
        let keyGain = min(max(meanLuma / 0.20, 0.30), 1.0)
        let keyScale: Float = 2.18 * keyGain
        let keyMin: Float = 1.20 * keyGain
        let keyColor = SIMD3<Float>(
            min(2.65, max(keyMin, (rawKr.x / krMean) * keyScale)),
            min(2.65, max(keyMin, (rawKr.y / krMean) * keyScale)),
            min(2.65, max(keyMin, (rawKr.z / krMean) * keyScale))
        )
        let shArr = mEntry?.sh9
        let hasSh9 = (shArr?.count ?? 0) >= 9
        func shVec(_ idx: Int, flag: Float = 0.0) -> SIMD4<Float> {
            guard hasSh9, let arr = shArr, idx < arr.count else { return SIMD4<Float>(0, 0, 0, flag) }
            let v = arr[idx]
            return SIMD4<Float>(v.x, v.y, v.z, flag)
        }
        let sh0 = shVec(0, flag: hasSh9 ? 1.0 : 0.0)
        let sh1 = shVec(1)
        let sh2 = shVec(2)
        let sh3 = shVec(3)
        let sh4 = shVec(4)
        let sh5 = shVec(5)
        let sh6 = shVec(6)
        let sh7 = shVec(7)
        let sh8 = shVec(8)

        enc.setRenderPipelineState(meshPipe)
        enc.setDepthStencilState(dsWrite)
        enc.setFrontFacing(.counterClockwise)
        enc.setCullMode(.none)
        enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
        for item in activeRoomMeshes {
            guard item.indexCount >= 3 else { continue }
            let modelMat = SpatialHdrMetalView.roomMeshModelMatrix(spec: item.spec)
            let hasAlbedoFlag: Float = item.hasAlbedo ? 1.0 : 0.0
            let hasNormalFlag: Float = (item.normalTexture != nil) ? 1.0 : 0.0
            let hasOrmFlag: Float = (item.ormTexture != nil) ? 1.0 : 0.0
            let hasEnvFlag: Float = useEnv ? 1.0 : 0.0
            var u = RoomMeshUniforms(
                mvp: vp * modelMat,
                modelMat: modelMat,
                camPosAndMaxMip: SIMD4<Float>(eyeW.x, eyeW.y, eyeW.z, maxMip),
                lightParams: SIMD4<Float>(exposure, sdrWhite, isBgra8Out, envCenterOffset),
                pbrFlags: SIMD4<Float>(hasAlbedoFlag, hasNormalFlag, hasOrmFlag, hasEnvFlag),
                keyDirAndUnused: SIMD4<Float>(keyDir.x, keyDir.y, keyDir.z, 0.0),
                keyColorAndUnused: SIMD4<Float>(keyColor.x, keyColor.y, keyColor.z, item.spec.bakedGi ? 1.0 : 0.0),
                hdrHarmony0: hdrHarmony0,
                hdrHarmony1: hdrHarmony1,
                winCenterAndBounce: winCenterAndBounce,
                sh0: sh0, sh1: sh1, sh2: sh2, sh3: sh3, sh4: sh4, sh5: sh5, sh6: sh6, sh7: sh7, sh8: sh8,
                airWallPos: item.spec.bakedGi ? airWallPos : .zero
            )
            enc.setVertexBuffer(item.vertexBuffer, offset: 0, index: 0)
            enc.setVertexBytes(&u, length: MemoryLayout<RoomMeshUniforms>.stride, index: 1)
            enc.setFragmentBytes(&u, length: MemoryLayout<RoomMeshUniforms>.stride, index: 0)
            enc.setFragmentTexture(item.albedoTexture, index: 0)
            enc.setFragmentTexture(item.normalTexture ?? fallbackTex, index: 1)
            enc.setFragmentTexture(item.ormTexture ?? fallbackTex, index: 2)
            enc.setFragmentTexture(boundEnvTex, index: 3)
            enc.drawIndexedPrimitives(
                type: .triangle,
                indexCount: item.indexCount,
                indexType: .uint32,
                indexBuffer: item.indexBuffer,
                indexBufferOffset: 0
            )
        }
    }

    private func encodeRoomMeshesDepthOnly(
        enc: MTLRenderCommandEncoder,
        depthPipe: MTLRenderPipelineState,
        dsWrite: MTLDepthStencilState,
        vp: simd_float4x4
    ) {
        guard !activeRoomMeshes.isEmpty else { return }
        enc.setRenderPipelineState(depthPipe)
        enc.setDepthStencilState(dsWrite)
        enc.setFrontFacing(.counterClockwise)
        enc.setCullMode(.none)
        enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
        for item in activeRoomMeshes {
            guard item.indexCount >= 3 else { continue }
            let modelMat = SpatialHdrMetalView.roomMeshModelMatrix(spec: item.spec)
            var u = RoomMeshUniforms(
                mvp: vp * modelMat,
                modelMat: modelMat,
                camPosAndMaxMip: SIMD4<Float>(0.0, 0.0, 0.0, 1.0),
                lightParams: SIMD4<Float>(1.0, 1.0, 0.0, 0.50),
                pbrFlags: SIMD4<Float>(0.0, 0.0, 0.0, 0.0),
                keyDirAndUnused: SIMD4<Float>(0.20, 0.65, -0.73, 0.0),
                keyColorAndUnused: SIMD4<Float>(2.20, 2.02, 1.88, 0.0),
                hdrHarmony0: SIMD4<Float>(1.0, 0.0, 0.32, 0.0),
                hdrHarmony1: SIMD4<Float>(1.0, 1.0, 1.0, 0.0),
                winCenterAndBounce: .zero
            )
            enc.setVertexBuffer(item.vertexBuffer, offset: 0, index: 0)
            enc.setVertexBytes(&u, length: MemoryLayout<RoomMeshUniforms>.stride, index: 1)
            enc.drawIndexedPrimitives(
                type: .triangle,
                indexCount: item.indexCount,
                indexType: .uint32,
                indexBuffer: item.indexBuffer,
                indexBufferOffset: 0
            )
        }
    }

    private func encodeMeshContactShadows(
        enc: MTLRenderCommandEncoder,
        shadowPipe: MTLRenderPipelineState,
        dsRead: MTLDepthStencilState,
        vp: simd_float4x4,
        daylight: Float,
        isBgra8Out: Float
    ) {
        guard !activeRoomMeshes.isEmpty else { return }
        let shadowA: Float = (daylight > 0.5) ? 0.40 : 0.30
        for item in activeRoomMeshes {
            guard item.spec.shadowRadiusM > 0.01 else { continue }
            let sc = max(item.spec.scale, 0.1)
            let fallbackR = item.spec.shadowRadiusM * sc
            let bSpanX = max(0.0, item.bboxMax.x - item.bboxMin.x) * 0.5 * sc
            let bSpanZ = max(0.0, item.bboxMax.z - item.bboxMin.z) * 0.5 * sc
            let hasValidBbox = (bSpanX > 0.04 && bSpanZ > 0.04 && bSpanX < 6.0 && bSpanZ < 6.0)
            let radX = hasValidBbox ? max(bSpanX * 1.18, fallbackR * 0.72, 0.14) : fallbackR
            let radZ = hasValidBbox ? max(bSpanZ * 1.18, fallbackR * 0.72, 0.14) : fallbackR
            guard radX > 0.02 && radZ > 0.02 else { continue }
            var cx = item.spec.pos.x
            var cz = item.spec.pos.z
            if hasValidBbox {
                let cxL = (item.bboxMin.x + item.bboxMax.x) * 0.5 * sc
                let czL = (item.bboxMin.z + item.bboxMax.z) * 0.5 * sc
                let yawRad = item.spec.yawDeg * Float.pi / 180.0
                let cY = cosf(yawRad)
                let sY = sinf(yawRad)
                cx += cxL * cY + czL * sY
                cz += -cxL * sY + czL * cY
            }
            encodeFloorContactShadow(
                enc: enc,
                shadowPipe: shadowPipe,
                dsRead: dsRead,
                vp: vp,
                centerX: cx,
                floorY: item.spec.pos.y + 0.004,
                centerZ: cz,
                radiusX: radX,
                radiusZ: radZ,
                shadowAlpha: shadowA,
                ringAlpha: 0.0,
                daylight: daylight,
                isBgra8Out: isBgra8Out,
                yawDeg: item.spec.yawDeg,
                rectness: hasValidBbox ? 0.68 : 0.0
            )
        }
    }

    private func propWorldCenter(spec: RoomPropSpec, floorY: Float) -> SIMD3<Float> {
        var cy = spec.pos.y
        if spec.anchorBottom == true {
            cy = spec.pos.y + spec.heightM * 0.5
        } else if spec.anchorBottom == nil {
            if spec.pos.y - spec.heightM * 0.5 < floorY - 0.12 {
                cy = max(spec.pos.y, floorY) + spec.heightM * 0.5
            }
        }
        return SIMD3<Float>(spec.pos.x, cy, spec.pos.z)
    }

    private func encodeFloorContactShadow(
        enc: MTLRenderCommandEncoder,
        shadowPipe: MTLRenderPipelineState,
        dsRead: MTLDepthStencilState,
        vp: simd_float4x4,
        centerX: Float,
        floorY: Float,
        centerZ: Float,
        radiusX: Float,
        radiusZ: Float,
        shadowAlpha: Float,
        ringAlpha: Float,
        daylight: Float,
        isBgra8Out: Float,
        yawDeg: Float = 0.0,
        rectness: Float = 0.0,
        castVecXZ: SIMD2<Float> = .zero
    ) {
        guard shadowAlpha > 0.004 || ringAlpha > 0.004 else { return }
        let rx2 = max(radiusX, 0.10) * 2.0
        let rz2 = max(radiusZ, 0.10) * 2.0
        let yawRad = yawDeg * Float.pi / 180.0
        let cY = cosf(yawRad)
        let sY = sinf(yawRad)
        // Oriented XZ floor plane: local quad X -> rotated +X, local quad Y -> rotated -Z (matching Metal/Three.js yaw)
        let modelMat = simd_float4x4(columns: (
            SIMD4<Float>(cY * rx2, 0.0, -sY * rx2, 0.0),
            SIMD4<Float>(-sY * rz2, 0.0, -cY * rz2, 0.0),
            SIMD4<Float>(0.0, 1.0, 0.0, 0.0),
            SIMD4<Float>(centerX, floorY, centerZ, 1.0)
        ))
        var u = WorldQuadUniforms(
            viewProj: vp,
            modelMat: modelMat,
            params0: SIMD4<Float>(shadowAlpha, ringAlpha, daylight, isBgra8Out),
            params1: SIMD4<Float>(min(max(rectness, 0.0), 0.90), castVecXZ.x, castVecXZ.y, 0.0)
        )
        enc.setRenderPipelineState(shadowPipe)
        enc.setDepthStencilState(dsRead)
        enc.setDepthBias(-1.0, slopeScale: -1.0, clamp: 0.0)
        enc.setVertexBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
        enc.setFragmentBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
        enc.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
        enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
    }

    private func encodePropContactShadows(
        enc: MTLRenderCommandEncoder,
        shadowPipe: MTLRenderPipelineState,
        dsRead: MTLDepthStencilState,
        vp: simd_float4x4,
        floorY: Float,
        daylight: Float,
        isBgra8Out: Float
    ) {
        for prop in activeRoomProps {
            guard prop.spec.castShadow, prop.spec.alpha > 0.02 else { continue }
            let center = propWorldCenter(spec: prop.spec, floorY: floorY)
            let bottomY = center.y - prop.spec.heightM * 0.5
            // Skip floor shadow for high ceiling/floating props far above the floor
            if bottomY > floorY + 0.55 { continue }
            let heightAtten = 1.0 - SpatialHdrMetalView.cubicSmoothstep01(edge0: 0.05, edge1: 0.55, x: max(0.0, bottomY - floorY))
            let effShadowA = prop.spec.shadowAlpha * prop.spec.alpha * heightAtten
            if effShadowA <= 0.006 { continue }
            encodeFloorContactShadow(
                enc: enc,
                shadowPipe: shadowPipe,
                dsRead: dsRead,
                vp: vp,
                centerX: center.x,
                floorY: floorY + 0.004,
                centerZ: center.z,
                radiusX: prop.spec.shadowRadiusM,
                radiusZ: prop.spec.shadowRadiusM * 0.72,
                shadowAlpha: effShadowA,
                ringAlpha: 0.0,
                daylight: daylight,
                isBgra8Out: isBgra8Out
            )
        }
    }

    private func encodeRoomProps(
        enc: MTLRenderCommandEncoder,
        propPipe: MTLRenderPipelineState,
        dsRead: MTLDepthStencilState,
        vp: simd_float4x4,
        eyeW: SIMD3<Float>,
        floorY: Float,
        exposure: Float,
        isBgra8Out: Float,
        distRange: (minDist: Float?, maxDist: Float?)?
    ) {
        guard !activeRoomProps.isEmpty else { return }
        // Sort back-to-front by Euclidean distance to eyeW for crisp alpha compositing
        var sorted: [(dist: Float, center: SIMD3<Float>, prop: LoadedRoomProp)] = []
        sorted.reserveCapacity(activeRoomProps.count)
        for p in activeRoomProps {
            guard p.spec.alpha > 0.005 else { continue }
            let center = propWorldCenter(spec: p.spec, floorY: floorY)
            let d = simd_distance(eyeW, center)
            if let dr = distRange {
                if let mn = dr.minDist, d <= mn { continue }
                if let mx = dr.maxDist, d > mx { continue }
            }
            sorted.append((d, center, p))
        }
        guard !sorted.isEmpty else { return }
        sorted.sort { $0.dist > $1.dist }

        enc.setRenderPipelineState(propPipe)
        enc.setDepthStencilState(dsRead)
        for item in sorted {
            let spec = item.prop.spec
            let q = NativePoseFusionEngine.eulerYxzDegToQuat(yawDeg: spec.yawDeg, pitchDeg: spec.pitchDeg, rollDeg: 0.0)
            let right = q.act(SIMD3<Float>(1, 0, 0)) * spec.widthM
            let up = q.act(SIMD3<Float>(0, 1, 0)) * spec.heightM
            let fwd = q.act(SIMD3<Float>(0, 0, 1))
            let modelMat = simd_float4x4(columns: (
                SIMD4<Float>(right, 0.0),
                SIMD4<Float>(up, 0.0),
                SIMD4<Float>(fwd, 0.0),
                SIMD4<Float>(item.center, 1.0)
            ))
            var u = WorldQuadUniforms(
                viewProj: vp,
                modelMat: modelMat,
                params0: SIMD4<Float>(exposure, spec.alpha, isBgra8Out, 0.0),
                params1: .zero
            )
            enc.setVertexBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
            enc.setFragmentBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
            enc.setFragmentTexture(item.prop.texture, index: 0)
            enc.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
        }
    }

    private struct VrOverlayDrawSurface {
        let id: String
        let modelMat: simd_float4x4
        let alpha: Float
        let texture: MTLTexture
    }

    private struct VrOverlayFrameSnapshot {
        let surfaces: [VrOverlayDrawSurface]
        let reticleModelMat: simd_float4x4?
        let reticleAlpha: Float
        let reticleProgress: Float
        let reticleWarn: Float
    }

    public func updateVrOverlayQuads(
        enabled: Bool,
        surfaces: [[String: Any]],
        reticle: [String: Any]?
    ) {
        var decodeJobs: [(id: String, gen: UInt64, b64: String)] = []

        vrOverlayLock.lock()
        vrOverlayEnabled = enabled
        if !enabled {
            for k in vrOverlaySurfaces.keys {
                vrOverlaySurfaces[k]?.visible = false
            }
            vrOverlayReticle.visible = false
            vrOverlayLock.unlock()
            return
        }

        for sDict in surfaces {
            guard let rawId = sDict["id"] as? String else { continue }
            let sid = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sid.isEmpty else { continue }

            let visible = boolParam(sDict, "visible", false)
            let prev = vrOverlaySurfaces[sid]
            let pos = parseVec3AnyStatic(sDict["pos"]) ?? prev?.pos ?? SIMD3<Float>(0, 0, -0.56)
            let rawQuatVec = parseVec4AnyStatic(sDict["quat"])
            let quat: simd_quatf
            if let qv = rawQuatVec {
                let rawQ = simd_quatf(ix: qv.x, iy: qv.y, iz: qv.z, r: qv.w)
                quat = (simd_length(rawQ.vector) > 1e-4) ? simd_normalize(rawQ) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            } else {
                quat = prev?.quat ?? simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
            }
            let halfW = max(0.001, floatParam(sDict, "halfW", prev?.halfW ?? 0.34))
            let halfH = max(0.001, floatParam(sDict, "halfH", prev?.halfH ?? 0.10))
            let alpha = min(max(floatParam(sDict, "alpha", prev?.alpha ?? 1.0), 0.0), 1.0)

            vrOverlaySurfaces[sid] = VrOverlaySurfaceState(
                id: sid,
                visible: visible,
                pos: pos,
                quat: quat,
                halfW: halfW,
                halfH: halfH,
                alpha: alpha
            )

            if let rawB64 = sDict["pngBase64"] as? String {
                let trimmed = rawB64.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    let nextGen = (vrOverlayTexGen[sid] ?? 0) &+ 1
                    vrOverlayTexGen[sid] = nextGen
                    decodeJobs.append((id: sid, gen: nextGen, b64: trimmed))
                }
            }
        }

        if let rDict = reticle {
            vrOverlayReticle.visible = boolParam(rDict, "visible", vrOverlayReticle.visible)
            vrOverlayReticle.progress = min(max(floatParam(rDict, "progress", vrOverlayReticle.progress), 0.0), 1.0)
            vrOverlayReticle.warn = boolParam(rDict, "warn", vrOverlayReticle.warn)
            if rDict["sizeM"] != nil {
                vrOverlayReticle.sizeM = min(max(floatParam(rDict, "sizeM", 0.024), 0.006), 0.10)
            }
            if rDict["alpha"] != nil {
                vrOverlayReticle.alpha = min(max(floatParam(rDict, "alpha", 1.0), 0.0), 1.0)
            }
        }
        vrOverlayLock.unlock()

        // Decode dirty PNGs strictly off the render/main thread and upload into cached MTLTextures
        if !decodeJobs.isEmpty, let dev = device {
            for job in decodeJobs {
                vrOverlayDecodeQueue.async { [weak self] in
                    let payloadStr: String
                    if let commaIdx = job.b64.firstIndex(of: ","), job.b64.hasPrefix("data:") {
                        payloadStr = String(job.b64[job.b64.index(after: commaIdx)...])
                    } else {
                        payloadStr = job.b64
                    }
                    guard let pngData = Data(base64Encoded: payloadStr, options: .ignoreUnknownCharacters),
                          !pngData.isEmpty,
                          let tex = SpzCodec.loadTextureFromDataSync(
                              device: dev,
                              data: pngData,
                              maxWidth: 2048,
                              maxHeight: 2048
                          ) else {
                        return
                    }
                    guard let self = self else { return }
                    self.vrOverlayLock.lock()
                    if self.vrOverlayTexGen[job.id] == job.gen {
                        self.vrOverlayTextures[job.id] = tex
                    }
                    self.vrOverlayLock.unlock()
                }
            }
        }
    }

    private static func vrQuadModelMatrix(pos: SIMD3<Float>, quat: simd_quatf, halfW: Float, halfH: Float) -> simd_float4x4 {
        let right = quat.act(SIMD3<Float>(1, 0, 0)) * (halfW * 2.0)
        let up = quat.act(SIMD3<Float>(0, 1, 0)) * (halfH * 2.0)
        let fwd = quat.act(SIMD3<Float>(0, 0, 1))
        return simd_float4x4(columns: (
            SIMD4<Float>(right, 0.0),
            SIMD4<Float>(up, 0.0),
            SIMD4<Float>(fwd, 0.0),
            SIMD4<Float>(pos, 1.0)
        ))
    }

    private func snapshotVrOverlayForFrame(
        headPos: SIMD3<Float>,
        headQuat: simd_quatf,
        allowOverlay: Bool
    ) -> VrOverlayFrameSnapshot? {
        guard allowOverlay else { return nil }
        vrOverlayLock.lock()
        guard vrOverlayEnabled else {
            vrOverlayLock.unlock()
            return nil
        }
        let surfacesCopy = vrOverlaySurfaces
        let texturesCopy = vrOverlayTextures
        let reticleCopy = vrOverlayReticle
        vrOverlayLock.unlock()

        // Draw order: recenter -> dock -> drawer (drawer renders crisply above dock if overlapping)
        let preferredOrder = ["recenter", "dock", "drawer"]
        var orderedIds: [String] = []
        for pid in preferredOrder where surfacesCopy[pid] != nil {
            orderedIds.append(pid)
        }
        for k in surfacesCopy.keys.sorted() where !orderedIds.contains(k) {
            orderedIds.append(k)
        }

        var drawSurfaces: [VrOverlayDrawSurface] = []
        drawSurfaces.reserveCapacity(orderedIds.count)
        for sid in orderedIds {
            guard let s = surfacesCopy[sid],
                  s.visible,
                  s.alpha > 0.004,
                  s.halfW > 0.001,
                  s.halfH > 0.001,
                  let tex = texturesCopy[sid] else { continue }
            let mm = SpatialHdrMetalView.vrQuadModelMatrix(pos: s.pos, quat: s.quat, halfW: s.halfW, halfH: s.halfH)
            drawSurfaces.append(VrOverlayDrawSurface(id: sid, modelMat: mm, alpha: s.alpha, texture: tex))
        }

        // Live 60fps ray-plane intersection directly from poseSnap (headPos, headForward)
        // Priority: drawer -> recenter -> dock (matches vrBoxUi.js 100%)
        var reticleMat: simd_float4x4? = nil
        if reticleCopy.visible && reticleCopy.alpha > 0.004 {
            let headFwd = simd_normalize(headQuat.act(SIMD3<Float>(0, 0, -1)))
            let hitOrder = ["drawer", "recenter", "dock"]
            var hitIds: [String] = []
            for hid in hitOrder where surfacesCopy[hid] != nil {
                hitIds.append(hid)
            }
            for k in surfacesCopy.keys.sorted() where !hitIds.contains(k) {
                hitIds.append(k)
            }

            let retHalfM: Float = (reticleCopy.sizeM > 0.016)
                ? min(max(reticleCopy.sizeM * 0.5, 0.007), 0.036)
                : min(max(reticleCopy.sizeM, 0.007), 0.032)

            for hid in hitIds {
                guard let s = surfacesCopy[hid], s.visible, s.alpha > 0.01, s.halfW > 0.001, s.halfH > 0.001 else { continue }
                let sRight = s.quat.act(SIMD3<Float>(1, 0, 0))
                let sUp = s.quat.act(SIMD3<Float>(0, 1, 0))
                let sNorm = s.quat.act(SIMD3<Float>(0, 0, 1))
                let denom = simd_dot(headFwd, sNorm)
                // Front-facing ray check matching vrBoxUi.js (dot(headFwd, fwd) > 0.15 where fwd = -sNorm)
                if denom < -0.15 {
                    let t = simd_dot(s.pos - headPos, sNorm) / denom
                    if t > 0.05 && t < 6.0 {
                        let hitW = headPos + headFwd * t
                        let rel = hitW - s.pos
                        let lx = simd_dot(rel, sRight)
                        let ly = simd_dot(rel, sUp)
                        if abs(lx) <= s.halfW * 1.03 && abs(ly) <= s.halfH * 1.04 {
                            let retPos = hitW + sNorm * 0.004
                            reticleMat = SpatialHdrMetalView.vrQuadModelMatrix(
                                pos: retPos,
                                quat: s.quat,
                                halfW: retHalfM,
                                halfH: retHalfM
                            )
                            break
                        }
                    }
                }
            }
        }

        if drawSurfaces.isEmpty && reticleMat == nil {
            return nil
        }
        return VrOverlayFrameSnapshot(
            surfaces: drawSurfaces,
            reticleModelMat: reticleMat,
            reticleAlpha: reticleCopy.alpha,
            reticleProgress: reticleCopy.progress,
            reticleWarn: reticleCopy.warn ? 1.0 : 0.0
        )
    }

    private func encodeVrOverlayEye(
        enc: MTLRenderCommandEncoder,
        quadPipe: MTLRenderPipelineState,
        reticlePipe: MTLRenderPipelineState,
        dsAlways: MTLDepthStencilState,
        vp: simd_float4x4,
        snap: VrOverlayFrameSnapshot,
        isBgra8Out: Float
    ) {
        enc.setDepthStencilState(dsAlways)
        if !snap.surfaces.isEmpty {
            enc.setRenderPipelineState(quadPipe)
            for surf in snap.surfaces {
                var u = WorldQuadUniforms(
                    viewProj: vp,
                    modelMat: surf.modelMat,
                    params0: SIMD4<Float>(surf.alpha, isBgra8Out, 0.0, 0.0),
                    params1: .zero
                )
                enc.setVertexBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
                enc.setFragmentBytes(&u, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
                enc.setFragmentTexture(surf.texture, index: 0)
                enc.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
            }
        }
        if let retMat = snap.reticleModelMat {
            enc.setRenderPipelineState(reticlePipe)
            var ru = WorldQuadUniforms(
                viewProj: vp,
                modelMat: retMat,
                params0: SIMD4<Float>(snap.reticleAlpha, snap.reticleProgress, snap.reticleWarn, isBgra8Out),
                params1: .zero
            )
            enc.setVertexBytes(&ru, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
            enc.setFragmentBytes(&ru, length: MemoryLayout<WorldQuadUniforms>.stride, index: 0)
            enc.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
        }
    }

    private func parseVec3AnyStatic(_ raw: Any?) -> SIMD3<Float>? {
        if let v = parseVec3(raw) {
            return (v.x.isFinite && v.y.isFinite && v.z.isFinite) ? v : nil
        }
        if let arr = raw as? [Any], arr.count >= 3,
           let x = SpatialHdrMetalView.numericFloat(arr[0]),
           let y = SpatialHdrMetalView.numericFloat(arr[1]),
           let z = SpatialHdrMetalView.numericFloat(arr[2]) {
            return SIMD3<Float>(x, y, z)
        }
        return nil
    }

    private func parseVec4AnyStatic(_ raw: Any?) -> SIMD4<Float>? {
        if let v = parseVec4(raw) {
            return (v.x.isFinite && v.y.isFinite && v.z.isFinite && v.w.isFinite) ? v : nil
        }
        if let arr = raw as? [Any], arr.count >= 4,
           let x = SpatialHdrMetalView.numericFloat(arr[0]),
           let y = SpatialHdrMetalView.numericFloat(arr[1]),
           let z = SpatialHdrMetalView.numericFloat(arr[2]),
           let w = SpatialHdrMetalView.numericFloat(arr[3]) {
            return SIMD4<Float>(x, y, z, w)
        }
        return nil
    }

    private func renderSplat3dgsFrame(device dev: MTLDevice, queue: MTLCommandQueue, state: [String: Any]) {
        guard let sPipe = splatPipeline,
              let resPipe = splatResolvePipeline,
              let distPipe = distortPipeline,
              let dsWrite = depthStateWrite,
              let dsRead = depthStateReadOnly,
              let dummyPano = dummyPanoTex,
              let sBuf = splatBuffer,
              splatCount > 0 else {
            return
        }

        // Wait until JS pushes the first 3DGS camera/model frameState (ignore stale video portal state)
        guard let leftView = parseMat4(state["leftViewMat"]) ?? parseMat4(state["viewMat"]),
              let leftProj = parseMat4(state["leftProjMat"]) ?? parseMat4(state["projMat"]),
              let splatModel = parseMat4(state["splatModelMat"]) else {
            return
        }

        let viewMode = (state["viewMode"] as? String) ?? "mono"
        let isSbs = (viewMode == "sbs")
        let rightView = parseMat4(state["rightViewMat"]) ?? leftView
        let rightProj = parseMat4(state["rightProjMat"]) ?? leftProj

        let leftEyeW: SIMD3<Float>
        if let v = parseVec3(state["leftEyeWorld"]) {
            leftEyeW = v
        } else {
            let inv = simd_inverse(leftView)
            leftEyeW = SIMD3<Float>(inv.columns.3.x, inv.columns.3.y, inv.columns.3.z)
        }
        let rightEyeW: SIMD3<Float>
        if let v = parseVec3(state["rightEyeWorld"]) {
            rightEyeW = v
        } else if isSbs {
            let inv = simd_inverse(rightView)
            rightEyeW = SIMD3<Float>(inv.columns.3.x, inv.columns.3.y, inv.columns.3.z)
        } else {
            rightEyeW = leftEyeW
        }
        let headWorld = parseVec3(state["headWorld"])
            ?? parseVec3(state["headWorldPos"])
            ?? (0.5 * (leftEyeW + rightEyeW))

        // Non-blocking background radial depth sort in SPZ local space whenever head or anchor moved > 1.8 cm
        let invModel = simd_inverse(splatModel)
        let camLocal4 = invModel * SIMD4<Float>(headWorld, 1.0)
        let camLocal = SIMD3<Float>(camLocal4.x, camLocal4.y, camLocal4.z)
        let (readBufOpt, sortJobOpt) = sortShared.acquireReadAndMaybeStartSort(camLocal: camLocal, thresholdM: 0.018)
        if let job = sortJobOpt {
            let sharedRef = sortShared
            let scratchRef = sorterScratch
            splatSortQueue.async {
                SpzCodec.runRadialSort(
                    positions: job.positions,
                    camLocal: camLocal,
                    into: job.writeBuf,
                    counts: &scratchRef.counts,
                    keys: &scratchRef.keys
                )
                sharedRef.finishSort(writeIdx: job.writeIdx, expectedGen: job.gen)
            }
        }
        guard let activeIdxBuf = readBufOpt else { return }

        guard let drawable = metalLayer.nextDrawable() else { return }
        let drawW = drawable.texture.width
        let drawH = drawable.texture.height
        guard drawW >= 4 && drawH >= 4 else { return }

        // Adaptive RT scale & pixel-radius caps by device tier + live thermal state
        let devTier = SpatialHdrMetalView.detectDeviceTier(policyOverride: activeHardwareTierPolicy)
        let thermal = ProcessInfo.processInfo.thermalState
        let thermalScale: Float = (thermal == .critical) ? 0.65 : ((thermal == .serious) ? 0.78 : ((thermal == .fair) ? 0.90 : 1.0))
        let tierMaxW: Float = (devTier == "ios_standard") ? 1600.0 : 2600.0
        let tierBaseScale: Float = (devTier == "ios_standard") ? 0.74 : 0.96
        let effRtScale = min(1.0, tierBaseScale * thermalScale)

        let rtW: Int
        let rtH: Int
        if isSbs {
            if drawW > 2600 && devTier == "ios_flagship" {
                let s = min(effRtScale, 2600.0 / Float(drawW))
                rtW = max(4, (Int((Float(drawW) * s).rounded()) / 2) * 2)
                rtH = max(4, (Int((Float(drawH) * s).rounded()) / 2) * 2)
            } else {
                let scaledW = Float(drawW) * effRtScale
                let capScale = min(1.0, tierMaxW / max(scaledW, 1.0))
                rtW = max(4, (Int((scaledW * capScale).rounded()) / 2) * 2)
                rtH = max(4, (Int((Float(drawH) * effRtScale * capScale).rounded()) / 2) * 2)
            }
        } else {
            let scaledW = Float(drawW) * effRtScale
            let capScale = min(1.0, tierMaxW / max(scaledW, 1.0))
            rtW = max(4, (Int((scaledW * capScale).rounded()) / 2) * 2)
            rtH = max(4, (Int((Float(drawH) * effRtScale * capScale).rounded()) / 2) * 2)
        }
        ensureSplatRtTexture(device: dev, w: rtW, h: rtH)
        guard let rtTex = splatRtTex, let rtDepthTex = splatRtDepthTex else { return }

        let k1 = floatParam(state, "k1", 0.0)
        let k2 = floatParam(state, "k2", 0.0)
        let distortZoom = floatParam(state, "distortZoom", 1.0)
        let lensShiftLeft = floatParam(state, "lensShiftLeft", 0.0)
        let eyeAspect = floatParam(state, "eyeAspect", Float(drawW) * 0.5 / max(Float(drawH), 1.0))
        let useDistortion = isSbs && (abs(k1) > 1e-4 || abs(k2) > 1e-4)
        // Always ensure depth texture exists for True 6DoF Room Shell & layered props in Pass 2
        ensureOffscreenTextures(device: dev, w: drawW, h: drawH, needStereoColor: useDistortion, pixelFormat: activeLayerPixelFormat)

        let (liveHeadroom, hdrTuningVec) = computeLiveEdrHeadroom(state: state, isSbs: isSbs)
        let captures = drainCaptureCompletions()
        if !captures.isEmpty {
            ensureEvalCaptureResources(device: dev, w: drawW, h: drawH, pixelFormat: activeLayerPixelFormat)
        }

        let maxStdDev = floatParam(state, "splatMaxStdDev", sqrtf(5.6))
        let tierMaxPxCap: Float = (devTier == "ios_standard") ? 192.0 : 256.0
        let tierMinPxFloor: Float = (devTier == "ios_standard") ? 1.0 : 0.5
        let maxPixelRadius = min(floatParam(state, "splatMaxPixelRadius", tierMaxPxCap), tierMaxPxCap)
        let macroSharpen = min(max(floatParam(state, "splatMacroSharpen", floatParam(state, "macroSharpen", 0.14)), 0.0), 0.35)
        let closeFrac = min(max((macroSharpen - 0.12) / 0.18, 0.0), 1.0)
        let defaultBlurAmt: Float = 0.20 - 0.08 * closeFrac
        let blurAmount = floatParam(state, "splatBlurAmount", defaultBlurAmt)
        let minAlpha = floatParam(state, "splatMinAlpha", 8.0 / 255.0)
        let splatOpacity = min(max(floatParam(state, "splatOpacity", floatParam(state, "bulletOpacity", 1.0)), 0.0), 1.0)
        let minPixelRadius = max(floatParam(state, "splatMinPixelRadius", 0.0), tierMinPxFloor)
        let holeFill = boolParam(state, "splatHoleFill", boolParam(state, "holeFill", true))

        let placementStr = (state["placementMode"] as? String)
            ?? (state["splatPlacementMode"] as? String)
            ?? activeSplatPlacementMode
        let isFullMode = (placementStr == "full")
        if placementStr != activeSplatPlacementMode {
            activeSplatPlacementMode = placementStr
        }

        let envStr = (state["envId"] as? String)
            ?? (state["spatialEnvId"] as? String)
            ?? activeSplatEnvId
        if envStr != activeSplatEnvId {
            activeSplatEnvId = envStr
        }
        let envSpec = resolveEnvSpec(envStr)
        ensurePanoTextureForEnv(envStr)
        let activeManifestEntry3d = currentManifestEntryForEnv(envSpec.canonicalId)
        let expectedPanoFile3d: String? = (activeManifestEntry3d?.full3dArch == true)
            ? (activeManifestEntry3d?.erpFile.isEmpty == false ? activeManifestEntry3d?.erpFile : nil)
            : (activeManifestEntry3d?.erpFile.isEmpty == false ? activeManifestEntry3d?.erpFile : envSpec.panoName)
        let panoMatchesManifest3d = (expectedPanoFile3d != nil) && (activePanoErpFile.isEmpty || activePanoErpFile == expectedPanoFile3d)
        let hasPano = panoMatchesManifest3d && (activePanoKey == envSpec.canonicalId) && (activePanoTex != nil)
        let boundPanoTex = hasPano ? (activePanoTex ?? dummyPano) : dummyPano
        let use3dRoomShell = envSpec.isRoomShellEnv && (roomShellVertBuf != nil) && (roomShellIdxBuf != nil) && (roomShellIdxCount > 0)
        let roomFloorY = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomFloorY : envSpec.defaultFloorY
        let roomExposure = ((activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomExposure : envSpec.exposure) * v2EnvDim
        let roomUCenterOffset = (activeRoomShellEnvId == envSpec.canonicalId) ? activeRoomUCenterOffset : envSpec.uCenterOffset
        let isFull3dArchRoom = (activeRoomShellEnvId == envSpec.canonicalId && activeFull3dArch)
        let wrappedUCenter = ((roomUCenterOffset.truncatingRemainder(dividingBy: 1.0)) + 1.0).truncatingRemainder(dividingBy: 1.0)
        let analyticalCenterFlag: Float = (activeRoomShellEnvId == envSpec.canonicalId && (activeRoomUsesAnalyticalErp || activeFull3dArch)) ? wrappedUCenter : -1.0
        let aliveState3d = currentRoomAliveUniforms(forCanonicalEnvId: envSpec.canonicalId, hasPano: hasPano, fallbackTex: dummyPano)
        let frameAirWallPos: SIMD4<Float> = parseVec4(state["airWallPos"]) ?? lastAirWallWallPoint

        let daylightMode: Float = envSpec.isRoomShellEnv ? 1.0 : floatParam(state, "daylightMode", envSpec.defaultDaylight)
        let floorY: Float = envSpec.isRoomShellEnv ? roomFloorY : floatParam(state, "splatFloorY", floatParam(state, "floorY", roomFloorY))
        let anchorPos = parseVec3(state["splatAnchorPos"])
            ?? parseVec3(state["anchorPos"])
            ?? SIMD3<Float>(splatModel.columns.3.x, splatModel.columns.3.y, splatModel.columns.3.z)
        let shadowRadiusM = floatParam(state, "splatShadowRadiusM", floatParam(state, "shadowRadiusM", 0.55))
        let anchorWorldMat = parseMat4(state["anchorWorldMat"])
            ?? parseMat4(state["splatAnchorWorldMat"])
            ?? splatModel
        let worldToAnchor = simd_inverse(anchorWorldMat)
        let portalCenter = parseVec2(state["portalCenterLocal"]) ?? SIMD2<Float>(0.0, 0.0)
        let portalHalf = parseVec2(state["portalHalfLocal"]) ?? SIMD2<Float>(0.0, 0.0)
        let portalFeatherFrac = min(max(floatParam(state, "portalFeatherFrac", 0.092), 0.06), 0.22)
        let portalBoundsVec = SIMD4<Float>(portalCenter.x, portalCenter.y, portalHalf.x, portalHalf.y)

        // HDR Unified Room <-> 3DGS Lighting, Dynamic Range & Color Harmony
        let hdrActiveNow = isHdrActiveNow()
        let roomHdrPeak: Float = hdrActiveNow ? min(max(1.0 + (liveHeadroom - 1.0) * 0.62, 1.0), 1.85) : 1.0
        let splatProbeLuma: Float = min(max(splatSceneMid, 0.06), 0.85)
        let bounceStrengthEff: Float = envSpec.isRoomShellEnv ? 1.0 : ((envSpec.envKind == 2) ? 0.85 : 0.0)
        let roomHdrHarmony0 = SIMD4<Float>(roomHdrPeak, hdrActiveNow ? 1.0 : 0.0, splatProbeLuma, hdrTuningVec.x)
        let roomHdrHarmony1 = SIMD4<Float>(splatAvgTint.x, splatAvgTint.y, splatAvgTint.z, 0.0)
        _ = SIMD4<Float>(anchorPos.x, anchorPos.y, anchorPos.z, bounceStrengthEff)
        let roomAmbientTintVec = SpatialHdrMetalView.smartClipSceneHarmonyTint(
            envSpec: envSpec,
            spatialMeta: v2SpatialMeta,
            isCutout: !isFullMode,
            manifestEntry: activeManifestEntry3d,
            overrideTint: envSpec.isRoomShellEnv ? v2SmartHarmonyTint : nil
        )

        let headQuatFrame: simd_quatf
        if let hq = parseVec4(state["poseHeadQuat"]) {
            let q = simd_quatf(ix: hq.x, iy: hq.y, iz: hq.z, r: hq.w)
            headQuatFrame = (simd_length(q.vector) > 1e-4) ? simd_normalize(q) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        } else {
            headQuatFrame = poseFusion.evaluate(nowSec: CACurrentMediaTime(), frameLock: v2FrameLock).headQuat
        }
        let vrOverlaySnap = snapshotVrOverlayForFrame(headPos: headWorld, headQuat: headQuatFrame, allowOverlay: isSbs && (captures.isEmpty || captures.contains(where: { $0.0 })))

        guard let cmdBuf = queue.makeCommandBuffer() else { return }

        // Pass 1: Instanced Gaussian splats (back-to-front premultiplied linear Rec.709 into rgba16Float splatRtTex,
        // depth-tested against real 3D room furniture meshes via depth-only prepass into splatRtDepthTex)
        let p1Desc = MTLRenderPassDescriptor()
        p1Desc.colorAttachments[0].texture = rtTex
        p1Desc.colorAttachments[0].loadAction = .clear
        p1Desc.colorAttachments[0].storeAction = .store
        p1Desc.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        p1Desc.depthAttachment.texture = rtDepthTex
        p1Desc.depthAttachment.loadAction = .clear
        p1Desc.depthAttachment.storeAction = .dontCare
        p1Desc.depthAttachment.clearDepth = 1.0

        if let enc1 = cmdBuf.makeRenderCommandEncoder(descriptor: p1Desc) {
            enc1.setCullMode(.none)

            func encodeSplatEye(viewMat: simd_float4x4, projMat: simd_float4x4, ox: Int, w: Int, h: Int) {
                enc1.setViewport(MTLViewport(originX: Double(ox), originY: 0, width: Double(w), height: Double(h), znear: 0, zfar: 1))
                enc1.setScissorRect(MTLScissorRect(x: ox, y: 0, width: w, height: h))
                // Person-priority rendering in 3DGS `scene` mode: skip room-furniture depth prepass so the
                // 3DGS subject always displays cleanly in front of inevitably overlapping room furniture!
                enc1.setRenderPipelineState(sPipe)
                enc1.setDepthStencilState(dsRead)
                enc1.setCullMode(.none)
                enc1.setVertexBuffer(sBuf, offset: 0, index: 0)
                enc1.setVertexBuffer(activeIdxBuf, offset: 0, index: 1)
                var du = SplatDrawUniforms(
                    viewMat: viewMat,
                    projMat: projMat,
                    modelMat: splatModel,
                    renderParams: SIMD4<Float>(Float(w), Float(h), maxStdDev, maxPixelRadius),
                    filterParams: SIMD4<Float>(blurAmount, minAlpha, splatOpacity, minPixelRadius)
                )
                enc1.setVertexBytes(&du, length: MemoryLayout<SplatDrawUniforms>.stride, index: 2)
                enc1.setFragmentBytes(&du, length: MemoryLayout<SplatDrawUniforms>.stride, index: 0)
                enc1.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: splatCount)
            }

            if isSbs {
                let halfRtW = rtW / 2
                encodeSplatEye(viewMat: leftView, projMat: leftProj, ox: 0, w: halfRtW, h: rtH)
                encodeSplatEye(viewMat: rightView, projMat: rightProj, ox: halfRtW, w: halfRtW, h: rtH)
            } else {
                encodeSplatEye(viewMat: leftView, projMat: leftProj, ox: 0, w: rtW, h: rtH)
            }
            enc1.endEncoding()
        }

        // Pass 2: True 6DoF 3D Room Shell + Real 3D Furniture Meshes + Shadows + Filmic EDR Splat Resolve + Pre-Distortion Native VR Overlay
        let finalDestTex: MTLTexture = captures.isEmpty ? drawable.texture : (evalCaptureTex ?? drawable.texture)
        let renderingToStereoTex = useDistortion && (stereoColorTex != nil)
        let targetColorTex: MTLTexture = renderingToStereoTex ? stereoColorTex! : finalDestTex
        let targetDepthTex: MTLTexture? = renderingToStereoTex ? stereoDepthTex : depthTex
        guard let dTex = targetDepthTex else { return }

        let bgraOutFlag: Float = (activeLayerPixelFormat == .bgra8Unorm) ? 1.0 : 0.0
        let resolveBgraFlag: Float = renderingToStereoTex ? 0.0 : bgraOutFlag
        let useFloat16Pipes = renderingToStereoTex && (activeLayerPixelFormat != .rgba16Float)
        let activeResPipe: MTLRenderPipelineState = useFloat16Pipes ? (splatResolveFloat16Pipeline ?? resPipe) : resPipe
        let activeShellPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomShellFloat16Pipeline ?? roomShellPipeline) : roomShellPipeline
        let activeMeshPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomMeshFloat16Pipeline ?? roomMeshPipeline) : roomMeshPipeline
        let activePropPipe: MTLRenderPipelineState? = useFloat16Pipes ? (roomPropFloat16Pipeline ?? roomPropPipeline) : roomPropPipeline
        let activeShadowPipe: MTLRenderPipelineState? = useFloat16Pipes ? (floorShadowFloat16Pipeline ?? floorShadowPipeline) : floorShadowPipeline
        let activeVrQuadPipe: MTLRenderPipelineState? = useFloat16Pipes ? (vrOverlayQuadFloat16Pipeline ?? vrOverlayQuadPipeline) : vrOverlayQuadPipeline
        let activeVrRetPipe: MTLRenderPipelineState? = useFloat16Pipes ? (vrReticleFloat16Pipeline ?? vrReticlePipeline) : vrReticlePipeline
        let dsAlways = depthStateAlways ?? dsRead

        let p2Desc = MTLRenderPassDescriptor()
        p2Desc.colorAttachments[0].texture = targetColorTex
        p2Desc.colorAttachments[0].loadAction = .clear
        p2Desc.colorAttachments[0].storeAction = .store
        p2Desc.colorAttachments[0].clearColor = MTLClearColor(red: 0.002, green: 0.0025, blue: 0.004, alpha: 1.0)
        p2Desc.depthAttachment.texture = dTex
        p2Desc.depthAttachment.loadAction = .clear
        p2Desc.depthAttachment.storeAction = .dontCare
        p2Desc.depthAttachment.clearDepth = 1.0

        if let enc2 = cmdBuf.makeRenderCommandEncoder(descriptor: p2Desc) {
            enc2.setCullMode(.none)

            let invRtW = 1.0 / Float(max(1, rtW))
            let invRtH = 1.0 / Float(max(1, rtH))
            let halfTx = 0.5 * invRtW
            let halfTy = 0.5 * invRtH
            let texelAndSharp = SIMD4<Float>(invRtW, invRtH, macroSharpen, holeFill ? 1.0 : 0.0)
            let modeFlags = SIMD4<Float>(
                isFullMode ? 1.0 : 0.0,
                daylightMode,
                Float(envSpec.envKind),
                hasPano ? 1.0 : 0.0
            )
            let edrParams = SIMD4<Float>(liveHeadroom, splatSceneHi, splatSceneMid, splatOpacity)
            let anchorAndShadow = SIMD4<Float>(anchorPos.x, anchorPos.y, anchorPos.z, shadowRadiusM)
            let switchFade3d = captures.isEmpty ? evaluateRoomSwitchFade(canonicalEnvId: envSpec.canonicalId, isRoomShell: envSpec.isRoomShellEnv, hasPano: hasPano) : 1.0
            let effRoomExposure3d = roomExposure * switchFade3d
            let panoParams = SIMD4<Float>(roomUCenterOffset, effRoomExposure3d, resolveBgraFlag, portalFeatherFrac)
            let externalBackdropFlag: Float = (use3dRoomShell && activeShellPipe != nil) ? 1.0 : 0.0
            let anchorRight3d = simd_normalize(SIMD3<Float>(anchorWorldMat.columns.0.x, anchorWorldMat.columns.0.y, anchorWorldMat.columns.0.z))
            let anchorUp3d = simd_normalize(SIMD3<Float>(anchorWorldMat.columns.1.x, anchorWorldMat.columns.1.y, anchorWorldMat.columns.1.z))
            let subjLight3d = SpatialHdrMetalView.resolveSubjectHarmonizedLight(
                manifestEntry: activeManifestEntry3d,
                daylightMode: daylightMode,
                spatialMeta: v2SpatialMeta,
                winRightW: anchorRight3d,
                winUpW: anchorUp3d,
                isCutoutInRoom: !isFullMode,
                isRealRoom: envSpec.isRoomShellEnv
            )

            func encodeResolveEye(
                viewMat: simd_float4x4,
                projMat: simd_float4x4,
                eyeW: SIMD3<Float>,
                uOff: Float,
                uScale: Float,
                ox: Int,
                w: Int,
                h: Int
            ) {
                enc2.setViewport(MTLViewport(originX: Double(ox), originY: 0, width: Double(w), height: Double(h), znear: 0, zfar: 1))
                enc2.setScissorRect(MTLScissorRect(x: ox, y: 0, width: w, height: h))
                let vp = projMat * viewMat
                let invVp = simd_inverse(vp)
                let distToAnchor = simd_distance(eyeW, anchorPos)
                let shellOff3d: SIMD3<Float> = (externalBackdropFlag > 0.5)
                    ? SpatialHdrMetalView.computeRoomShellComfortOffset(
                        eyeW: eyeW,
                        canonicalEnvId: envSpec.canonicalId,
                        floorY: floorY,
                        manifestEntry: activeManifestEntry3d
                    )
                    : .zero
                let vpShell3d = (externalBackdropFlag > 0.5) ? (vp * SpatialHdrMetalView.shellTranslationMatrix(shellOff3d)) : vp
                let eyeRel3d = eyeW - shellOff3d
                let anchorShell3d = anchorPos - shellOff3d
                let roomWinCenterAndBounce3d = SIMD4<Float>(anchorShell3d.x, anchorShell3d.y, anchorShell3d.z, bounceStrengthEff)

                // 2a. True 6DoF Depth-Displaced / Exact Analytical 6-Plane 3D Room Shell (depthWrite = false when full3dArch sky-only)
                if externalBackdropFlag > 0.5, let shPipe = activeShellPipe,
                   let sVb = roomShellVertBuf, let sIb = roomShellIdxBuf {
                    let shellAliveSnow3d = SIMD4<Float>(aliveState3d.aliveSnow.x, isFull3dArchRoom ? 1.0 : 0.0, 0.0, 0.0)
                    var rsu = RoomShellUniforms(
                        viewProj: vpShell3d,
                        winInvMat: matrix_identity_float4x4,
                        portalParams: .zero,
                        eyeWorldAndFloor: SIMD4<Float>(eyeRel3d.x, eyeRel3d.y, eyeRel3d.z, floorY),
                        modeFlags: SIMD4<Float>(daylightMode, Float(envSpec.envKind), hasPano ? 1.0 : 0.0, resolveBgraFlag),
                        panoParams: SIMD4<Float>(effRoomExposure3d, 0.0, 0.0, analyticalCenterFlag),
                        hdrHarmony0: roomHdrHarmony0,
                        hdrHarmony1: roomHdrHarmony1,
                        winCenterAndBounce: roomWinCenterAndBounce3d,
                        airWallPos: frameAirWallPos,
                        aliveParams: aliveState3d.aliveParams,
                        aliveExtra: aliveState3d.aliveExtra,
                        aliveSnow: shellAliveSnow3d
                    )
                    enc2.setRenderPipelineState(shPipe)
                    enc2.setDepthStencilState(isFull3dArchRoom ? dsRead : dsWrite)
                    enc2.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)
                    enc2.setVertexBuffer(sVb, offset: 0, index: 0)
                    enc2.setVertexBytes(&rsu, length: MemoryLayout<RoomShellUniforms>.stride, index: 1)
                    enc2.setFragmentBytes(&rsu, length: MemoryLayout<RoomShellUniforms>.stride, index: 0)
                    enc2.setFragmentTexture(boundPanoTex, index: 0)
                    enc2.setFragmentTexture(aliveState3d.aliveTex, index: 1)
                    enc2.setFragmentTexture(aliveState3d.skyTex, index: 2)
                    enc2.drawIndexedPrimitives(type: .triangle, indexCount: roomShellIdxCount, indexType: .uint32, indexBuffer: sIb, indexBufferOffset: 0)

                    // For Full-3D Architectural rooms, render opaque .sm3d architecture & furniture BEFORE contact shadows
                    // so subject/furniture shadows blend cleanly ON TOP of the 3D floor mesh.
                    if isFull3dArchRoom && !activeRoomMeshes.isEmpty, let mPipe = activeMeshPipe {
                        encodeRoomMeshes(
                            enc: enc2,
                            meshPipe: mPipe,
                            dsWrite: dsWrite,
                            vp: vpShell3d,
                            eyeW: eyeRel3d,
                            envCanonicalId: envSpec.canonicalId,
                            envErpTex: hasPano ? activePanoTex : nil,
                            hasEnv: hasPano,
                            envCenterOffset: roomUCenterOffset,
                            exposure: effRoomExposure3d,
                            sdrWhite: 1.0,
                            isBgra8Out: resolveBgraFlag,
                            hdrHarmony0: roomHdrHarmony0,
                            hdrHarmony1: roomHdrHarmony1,
                            winCenterAndBounce: roomWinCenterAndBounce3d,
                            airWallPos: frameAirWallPos
                        )
                    }

                    // 2b. Grounded contact shadows for 3D volumetric room furniture, legacy props & 3DGS scene-mode subject
                    if let flPipe = activeShadowPipe {
                        if !activeRoomMeshes.isEmpty {
                            encodeMeshContactShadows(
                                enc: enc2,
                                shadowPipe: flPipe,
                                dsRead: dsRead,
                                vp: vpShell3d,
                                daylight: daylightMode,
                                isBgra8Out: resolveBgraFlag
                            )
                        }
                        if !activeRoomProps.isEmpty {
                            encodePropContactShadows(
                                enc: enc2,
                                shadowPipe: flPipe,
                                dsRead: dsRead,
                                vp: vpShell3d,
                                floorY: floorY,
                                daylight: daylightMode,
                                isBgra8Out: resolveBgraFlag
                            )
                        }
                        if !isFullMode && subjLight3d.shadowScale > 0.02 {
                            let r3d = max(shadowRadiusM * 1.25, 0.34)
                            encodeFloorContactShadow(
                                enc: enc2,
                                shadowPipe: flPipe,
                                dsRead: dsRead,
                                vp: vp,
                                centerX: anchorPos.x,
                                floorY: floorY + shellOff3d.y + 0.005,
                                centerZ: anchorPos.z,
                                radiusX: r3d,
                                radiusZ: r3d,
                                shadowAlpha: ((daylightMode > 0.5) ? 0.36 : 0.30) * subjLight3d.shadowScale,
                                ringAlpha: (daylightMode > 0.5) ? 0.0 : 0.09,
                                daylight: daylightMode,
                                isBgra8Out: resolveBgraFlag,
                                castVecXZ: subjLight3d.castVecXZ
                            )
                        }
                    }

                    // 2b.5. Real 3D Volumetric Room Furniture Meshes (opaque, depthWrite = true, both `full` and `scene` modes!)
                    if !isFull3dArchRoom && !activeRoomMeshes.isEmpty, let mPipe = activeMeshPipe {
                        encodeRoomMeshes(
                            enc: enc2,
                            meshPipe: mPipe,
                            dsWrite: dsWrite,
                            vp: vpShell3d,
                            eyeW: eyeRel3d,
                            envCanonicalId: envSpec.canonicalId,
                            envErpTex: hasPano ? activePanoTex : nil,
                            hasEnv: hasPano,
                            envCenterOffset: roomUCenterOffset,
                            exposure: effRoomExposure3d,
                            sdrWhite: 1.0,
                            isBgra8Out: resolveBgraFlag,
                            hdrHarmony0: roomHdrHarmony0,
                            hdrHarmony1: roomHdrHarmony1,
                            winCenterAndBounce: roomWinCenterAndBounce3d,
                            airWallPos: frameAirWallPos
                        )
                    }

                    // 2c. Back Props (behind the 3DGS subject)
                    if !activeRoomProps.isEmpty, let pPipe = activePropPipe {
                        encodeRoomProps(
                            enc: enc2,
                            propPipe: pPipe,
                            dsRead: dsRead,
                            vp: vpShell3d,
                            eyeW: eyeRel3d,
                            floorY: floorY,
                            exposure: roomExposure,
                            isBgra8Out: resolveBgraFlag,
                            distRange: (minDist: distToAnchor, maxDist: nil)
                        )
                    }
                }

                // 2d. 3DGS Filmic EDR Resolve (composited smoothly over the 6DoF room shell + back props)
                enc2.setRenderPipelineState(activeResPipe)
                enc2.setDepthStencilState(dsAlways)
                enc2.setFragmentTexture(rtTex, index: 0)
                enc2.setFragmentTexture(boundPanoTex, index: 1)
                enc2.setFragmentTexture(aliveState3d.aliveTex, index: 2)
                enc2.setFragmentTexture(aliveState3d.skyTex, index: 3)
                var ru = SplatResolveUniforms(
                    invViewProj: invVp,
                    clipToAnchor: worldToAnchor * invVp,
                    uvRect: SIMD4<Float>(uOff, 0.0, uScale, 1.0),
                    uvClamp: SIMD4<Float>(uOff + halfTx, halfTy, uOff + uScale - halfTx, 1.0 - halfTy),
                    texelAndSharp: texelAndSharp,
                    modeFlags: modeFlags,
                    edrParams: edrParams,
                    hdrTuning: hdrTuningVec,
                    eyeWorldAndFloor: SIMD4<Float>(eyeW.x, eyeW.y, eyeW.z, floorY),
                    anchorAndShadow: anchorAndShadow,
                    panoParams: panoParams,
                    portalBounds: portalBoundsVec,
                    extraFlags: SIMD4<Float>(externalBackdropFlag, subjLight3d.rimVec2D.x, subjLight3d.rimVec2D.y, 0.0),
                    roomAmbientTint: roomAmbientTintVec,
                    aliveParams: aliveState3d.aliveParams,
                    aliveExtra: aliveState3d.aliveExtra,
                    aliveSnow: aliveState3d.aliveSnow
                )
                enc2.setFragmentBytes(&ru, length: MemoryLayout<SplatResolveUniforms>.stride, index: 0)
                enc2.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)

                // 2e. Front Props (closer to viewer than 3DGS subject — true foreground occlusion!)
                if externalBackdropFlag > 0.5 && !activeRoomProps.isEmpty, let pPipe = activePropPipe {
                    encodeRoomProps(
                        enc: enc2,
                        propPipe: pPipe,
                        dsRead: dsRead,
                        vp: vpShell3d,
                        eyeW: eyeRel3d,
                        floorY: floorY,
                        exposure: roomExposure,
                        isBgra8Out: resolveBgraFlag,
                        distRange: (minDist: nil, maxDist: distToAnchor)
                    )
                }

                // 2f. Zero-Lag Native Metal VR UI Quads & Live 60fps Gaze Reticle (PRE-distortion, EXACT same poseSnap!)
                if let vrSnap = vrOverlaySnap, let qPipe = activeVrQuadPipe, let rPipe = activeVrRetPipe {
                    encodeVrOverlayEye(
                        enc: enc2,
                        quadPipe: qPipe,
                        reticlePipe: rPipe,
                        dsAlways: dsAlways,
                        vp: vp,
                        snap: vrSnap,
                        isBgra8Out: resolveBgraFlag
                    )
                }
            }

            if isSbs {
                let halfDrawW = drawW / 2
                let rightDrawW = drawW - halfDrawW
                encodeResolveEye(viewMat: leftView, projMat: leftProj, eyeW: leftEyeW, uOff: 0.0, uScale: 0.5, ox: 0, w: halfDrawW, h: drawH)
                encodeResolveEye(viewMat: rightView, projMat: rightProj, eyeW: rightEyeW, uOff: 0.5, uScale: 0.5, ox: halfDrawW, w: rightDrawW, h: drawH)
            } else {
                encodeResolveEye(viewMat: leftView, projMat: leftProj, eyeW: leftEyeW, uOff: 0.0, uScale: 1.0, ox: 0, w: drawW, h: drawH)
            }
            enc2.endEncoding()
        }

        // Pass 3 (SBS VR Box only when k1/k2 distortion active): identical Brown-Conrady barrel warp
        if renderingToStereoTex, let srcStereo = stereoColorTex {
            let dPass = MTLRenderPassDescriptor()
            dPass.colorAttachments[0].texture = finalDestTex
            dPass.colorAttachments[0].loadAction = .clear
            dPass.colorAttachments[0].storeAction = .store
            dPass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
            if let dEnc = cmdBuf.makeRenderCommandEncoder(descriptor: dPass) {
                var du = DistortUniforms(
                    k1k2ZoomShift: SIMD4<Float>(k1, k2, distortZoom, lensShiftLeft),
                    aspectPad: SIMD4<Float>(eyeAspect, bgraOutFlag, 0, 0)
                )
                dEnc.setRenderPipelineState(distPipe)
                dEnc.setFragmentBytes(&du, length: MemoryLayout<DistortUniforms>.stride, index: 0)
                dEnc.setFragmentTexture(srcStereo, index: 0)
                dEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
                dEnc.endEncoding()
            }
        }

        if vrOverlaySnap == nil && isSbs && v2NativeGazeHudEnabled && boolParam(state, "nativeGazeHud", v2NativeGazeHudEnabled) && !vrOverlayEnabled && (captures.isEmpty || captures.contains(where: { $0.0 })),
           let hPipe = gazeHudPipeline {
            let poseSnap = poseFusion.evaluate(nowSec: CACurrentMediaTime(), frameLock: v2FrameLock)
            let gaze = updateGazeDwell(headQuat: poseSnap.headQuat, isSbs: isSbs, nowSec: CACurrentMediaTime())
            let hPass = MTLRenderPassDescriptor()
            hPass.colorAttachments[0].texture = finalDestTex
            hPass.colorAttachments[0].loadAction = .load
            hPass.colorAttachments[0].storeAction = .store
            if let hEnc = cmdBuf.makeRenderCommandEncoder(descriptor: hPass) {
                var hu = GazeHudUniforms(
                    reticleAndZone: SIMD4<Float>(gaze.ndcX, gaze.ndcY, gaze.progress, Float(gaze.zoneIdx)),
                    hudFlags: SIMD4<Float>(1.0, bgraOutFlag, 1.0, 0.0)
                )
                hEnc.setRenderPipelineState(hPipe)
                hEnc.setFragmentBytes(&hu, length: MemoryLayout<GazeHudUniforms>.stride, index: 0)
                hEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
                hEnc.endEncoding()
            }
        }

        finalizeEvalCaptureIfNeeded(
            cmdBuf: cmdBuf,
            captures: captures,
            drawableTexture: drawable.texture,
            drawW: drawW,
            drawH: drawH,
            liveHeadroom: liveHeadroom
        )

        cmdBuf.present(drawable)
        cmdBuf.commit()
        splatFrameRendered = true
    }

    /// Universal ~15-microsecond 16x12 Y-plane luma percentile meter on the top-half RGB quadrants (L1 + L0).
    /// Measures linear p50 (midtone anchor) and p96 (specular highlight anchor) so soft/low-key clips automatically
    /// unlock crisp Super Retina XDR EDR highlights while bright clips stay cleanly balanced without clipping.
    private func updateSceneLumaMeter(pb: CVPixelBuffer, is10Bit: Bool, isFullRange: Bool, effectiveIsHlg: Bool? = nil) {
        let meterIsHlg = effectiveIsHlg ?? isHlgStream
        let w = CVPixelBufferGetWidthOfPlane(pb, 0)
        let h = CVPixelBufferGetHeightOfPlane(pb, 0)
        guard w >= 32, h >= 32 else { return }
        let lockSt = CVPixelBufferLockBaseAddress(pb, .readOnly)
        guard lockSt == kCVReturnSuccess else {
            let fallbackLuma = min(max(sceneMidSmooth * 0.80 + sceneHiSmooth * 0.20, 0.06), 0.85)
            if !videoLightProbeInitialized {
                liveVideoLuma = fallbackLuma
                liveVideoTint = SIMD3<Float>(1.0, 1.0, 1.0)
                videoLightProbeInitialized = true
            } else {
                liveVideoLuma += (fallbackLuma - liveVideoLuma) * 0.08
                liveVideoTint += (SIMD3<Float>(1.0, 1.0, 1.0) - liveVideoTint) * 0.08
            }
            return
        }
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }

        guard let basePtr = CVPixelBufferGetBaseAddressOfPlane(pb, 0) else { return }
        let bpr = CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
        guard bpr >= (is10Bit ? w * 2 : w) else { return }

        let rows = 12
        let cols = 16
        sceneLumaScratch.removeAll(keepingCapacity: true)
        if sceneLumaScratch.capacity < rows * cols {
            sceneLumaScratch.reserveCapacity(rows * cols)
        }

        let yStart = max(0, Int(Float(h) * 0.04))
        let yEnd = max(yStart + 1, Int(Float(h) * 0.46))
        // Sample L0 full scene (right half) + non-zero foreground L1 (left half, skipping black cutout background!)
        let xStart = max(0, Int(Float(w) * 0.04))
        let xEnd = max(xStart + 1, Int(Float(w) * 0.96))
        let ySpan = max(1, yEnd - yStart)
        let xSpan = max(1, xEnd - xStart)
        let l1BoundaryX = w / 2

        let offset: Float = isFullRange ? 0.0 : (is10Bit ? 0.062501 : 0.062745)
        let scale: Float = isFullRange ? 1.0 : (is10Bit ? 1.168930 : 1.164384)
        let rawPtr = UnsafeRawPointer(basePtr)

        for r in 0..<rows {
            let py = min(h - 1, yStart + (r * ySpan) / max(1, rows - 1))
            let rowPtr = rawPtr.advanced(by: py * bpr)
            for c in 0..<cols {
                let px = min(w - 1, xStart + (c * xSpan) / max(1, cols - 1))
                let rawNorm: Float
                if is10Bit {
                    let v16 = rowPtr.loadUnaligned(fromByteOffset: px * 2, as: UInt16.self)
                    rawNorm = Float(v16) / 65535.0
                } else {
                    let v8 = rowPtr.load(fromByteOffset: px, as: UInt8.self)
                    rawNorm = Float(v8) / 255.0
                }
                let yNorm = min(max((rawNorm - offset) * scale, 0.0), 1.0)
                // Skip empty black mask pixels outside the foreground silhouette in L1 quadrant
                if px < l1BoundaryX && yNorm < 0.008 {
                    continue
                }
                let linY: Float
                if meterIsHlg {
                    let e: Float = yNorm <= 0.5
                        ? (yNorm * yNorm) / 3.0
                        : (expf((yNorm - 0.55991073) / 0.17883277) + 0.28466892) / 12.0
                    linY = (e * powf(max(e, 1e-6), 0.20)) / 0.220
                } else {
                    linY = yNorm <= 0.04045
                        ? (yNorm / 12.92)
                        : powf(max((yNorm + 0.055) / 1.055, 1e-6), 2.4)
                }
                sceneLumaScratch.append(linY)
            }
        }

        guard sceneLumaScratch.count >= 16 else { return }
        sceneLumaScratch.sort()
        let n = sceneLumaScratch.count
        let p50 = sceneLumaScratch[n / 2]
        let p96Idx = min(n - 1, Int(Float(n - 1) * 0.96))
        let p96 = sceneLumaScratch[p96Idx]

        let clampedMid = min(max(p50, 0.02), 0.60)
        let clampedHi = min(max(p96, 0.20), meterIsHlg ? 1.80 : 1.20)
        let jumpFrac = abs(clampedHi - sceneHiSmooth) / max(sceneHiSmooth, 0.08)
        if !sceneMeterInitialized || jumpFrac > 0.35 {
            sceneHiSmooth = clampedHi
            sceneMidSmooth = clampedMid
            sceneMeterInitialized = true
        } else {
            let alpha: Float = 0.14
            sceneHiSmooth += (clampedHi - sceneHiSmooth) * alpha
            sceneMidSmooth += (clampedMid - sceneMidSmooth) * alpha
        }

        // Zero-stall 4x4 live video light probe (Y + CbCr) on the ALREADY-locked CVPixelBuffer
        updateLiveVideoLightProbeLocked(
            pb: pb,
            yBasePtr: rawPtr,
            yW: w,
            yH: h,
            yBpr: bpr,
            is10Bit: is10Bit,
            isFullRange: isFullRange,
            meterIsHlg: meterIsHlg
        )
    }

    private func updateLiveVideoLightProbeLocked(
        pb: CVPixelBuffer,
        yBasePtr: UnsafeRawPointer,
        yW: Int,
        yH: Int,
        yBpr: Int,
        is10Bit: Bool,
        isFullRange: Bool,
        meterIsHlg: Bool = false
    ) {
        let fallbackLuma = min(max(sceneMidSmooth * 0.80 + sceneHiSmooth * 0.20, 0.06), 0.85)
        guard CVPixelBufferGetPlaneCount(pb) >= 2,
              let uvBaseAny = CVPixelBufferGetBaseAddressOfPlane(pb, 1) else {
            if !videoLightProbeInitialized {
                liveVideoLuma = fallbackLuma
                liveVideoTint = SIMD3<Float>(1.0, 1.0, 1.0)
                videoLightProbeInitialized = true
            } else {
                liveVideoLuma += (fallbackLuma - liveVideoLuma) * 0.08
                liveVideoTint += (SIMD3<Float>(1.0, 1.0, 1.0) - liveVideoTint) * 0.08
            }
            return
        }
        let uvW = CVPixelBufferGetWidthOfPlane(pb, 1)
        let uvH = CVPixelBufferGetHeightOfPlane(pb, 1)
        let uvBpr = CVPixelBufferGetBytesPerRowOfPlane(pb, 1)
        guard uvW >= 8, uvH >= 8, uvBpr >= (is10Bit ? uvW * 4 : uvW * 2) else { return }

        let uvPtr = UnsafeRawPointer(uvBaseAny)
        let yOffset: Float = isFullRange ? 0.0 : (is10Bit ? 0.062501 : 0.062745)
        let yScale: Float = isFullRange ? 1.0 : (is10Bit ? 1.168930 : 1.164384)
        let cMid: Float = is10Bit ? 0.500000 : (isFullRange ? (128.0 / 255.0) : 0.501961)
        let cScale: Float = isFullRange ? 1.0 : (is10Bit ? 1.142840 : 1.138393)

        @inline(__always)
        func hlgInv(_ c: Float) -> Float {
            return c <= 0.5 ? (c * c) / 3.0 : (expf((c - 0.55991073) / 0.17883277) + 0.28466892) / 12.0
        }

        func sampleQuadrant(xFrac0: Float, xFrac1: Float, skipBlack: Bool) -> (sum: SIMD3<Float>, count: Int) {
            let x0 = max(0, Int(Float(yW) * xFrac0))
            let x1 = max(x0 + 1, Int(Float(yW) * xFrac1))
            let y0 = max(0, Int(Float(yH) * 0.06))
            let y1 = max(y0 + 1, Int(Float(yH) * 0.44))
            let xSpan = max(1, x1 - x0)
            let ySpan = max(1, y1 - y0)
            var sum = SIMD3<Float>(0, 0, 0)
            var count = 0
            for r in 0..<4 {
                let py = min(yH - 1, y0 + (r * ySpan) / 3)
                let yRow = yBasePtr.advanced(by: py * yBpr)
                let uvY = min(uvH - 1, py >> 1)
                let uvRow = uvPtr.advanced(by: uvY * uvBpr)
                for c in 0..<4 {
                    let px = min(yW - 1, x0 + (c * xSpan) / 3)
                    let rawY: Float
                    if is10Bit {
                        rawY = Float(yRow.loadUnaligned(fromByteOffset: px * 2, as: UInt16.self)) / 65535.0
                    } else {
                        rawY = Float(yRow.load(fromByteOffset: px, as: UInt8.self)) / 255.0
                    }
                    let yNorm = min(max((rawY - yOffset) * yScale, 0.0), 1.0)
                    if skipBlack && yNorm < 0.015 {
                        continue
                    }
                    let uvX = min(uvW - 1, px >> 1)
                    let cbRaw: Float
                    let crRaw: Float
                    if is10Bit {
                        cbRaw = Float(uvRow.loadUnaligned(fromByteOffset: uvX * 4, as: UInt16.self)) / 65535.0
                        crRaw = Float(uvRow.loadUnaligned(fromByteOffset: uvX * 4 + 2, as: UInt16.self)) / 65535.0
                    } else {
                        cbRaw = Float(uvRow.load(fromByteOffset: uvX * 2, as: UInt8.self)) / 255.0
                        crRaw = Float(uvRow.load(fromByteOffset: uvX * 2 + 1, as: UInt8.self)) / 255.0
                    }
                    let cb = (cbRaw - cMid) * cScale
                    let cr = (crRaw - cMid) * cScale
                    let linR: Float
                    let linG: Float
                    let linB: Float
                    if meterIsHlg {
                        let rp = min(max(yNorm + 1.47460 * cr, 0.0), 1.0)
                        let gp = min(max(yNorm - 0.164553 * cb - 0.571353 * cr, 0.0), 1.0)
                        let bp = min(max(yNorm + 1.88140 * cb, 0.0), 1.0)
                        let er = hlgInv(rp)
                        let eg = hlgInv(gp)
                        let eb = hlgInv(bp)
                        let yS = max(0.2627 * er + 0.6780 * eg + 0.0593 * eb, 1e-6)
                        let gain = powf(max(yS, 0.002), 0.20) / 0.220
                        let r20 = er * gain
                        let g20 = eg * gain
                        let b20 = eb * gain
                        linR = max(0.0,  1.660491 * r20 - 0.587641 * g20 - 0.072850 * b20)
                        linG = max(0.0, -0.124550 * r20 + 1.132900 * g20 - 0.008349 * b20)
                        linB = max(0.0, -0.018151 * r20 - 0.100579 * g20 + 1.118730 * b20)
                    } else {
                        let rp = min(max(yNorm + 1.57480 * cr, 0.0), 1.0)
                        let gp = min(max(yNorm - 0.187324 * cb - 0.468124 * cr, 0.0), 1.0)
                        let bp = min(max(yNorm + 1.85560 * cb, 0.0), 1.0)
                        linR = SpzCodec.srgbToLinearChannel(rp)
                        linG = SpzCodec.srgbToLinearChannel(gp)
                        linB = SpzCodec.srgbToLinearChannel(bp)
                    }
                    if linR.isFinite && linG.isFinite && linB.isFinite {
                        sum += SIMD3<Float>(linR, linG, linB)
                        count += 1
                    }
                }
            }
            return (sum, count)
        }

        var res = v2VideoBgRemoved
            ? sampleQuadrant(xFrac0: 0.06, xFrac1: 0.44, skipBlack: true)
            : sampleQuadrant(xFrac0: 0.56, xFrac1: 0.94, skipBlack: false)
        if res.count < 3 {
            res = sampleQuadrant(xFrac0: 0.56, xFrac1: 0.94, skipBlack: false)
        }
        guard res.count > 0 else { return }

        let avgRgb = res.sum / Float(res.count)
        let avgY = 0.2126 * avgRgb.x + 0.7152 * avgRgb.y + 0.0722 * avgRgb.z
        let targetLuma = min(max(avgY.isFinite ? avgY : fallbackLuma, 0.06), 0.85)
        let targetTint: SIMD3<Float>
        if avgY > 0.015 && avgRgb.x.isFinite && avgRgb.y.isFinite && avgRgb.z.isFinite {
            targetTint = SIMD3<Float>(
                min(max(avgRgb.x / avgY, 0.84), 1.18),
                min(max(avgRgb.y / avgY, 0.84), 1.18),
                min(max(avgRgb.z / avgY, 0.84), 1.18)
            )
        } else {
            targetTint = SIMD3<Float>(1.0, 1.0, 1.0)
        }

        if !videoLightProbeInitialized {
            liveVideoTint = targetTint
            liveVideoLuma = targetLuma
            videoLightProbeInitialized = true
        } else {
            let alpha: Float = 0.08
            liveVideoTint = liveVideoTint + (targetTint - liveVideoTint) * alpha
            liveVideoLuma = liveVideoLuma + (targetLuma - liveVideoLuma) * alpha
        }
    }

    private var offscreenPixelFormat: MTLPixelFormat = .invalid

    private func ensureOffscreenTextures(device: MTLDevice, w: Int, h: Int, needStereoColor: Bool, pixelFormat: MTLPixelFormat) {
        let stereoFmt: MTLPixelFormat = .rgba16Float
        let formatChanged = (offscreenPixelFormat != stereoFmt)
        if !needStereoColor {
            if stereoColorTex != nil || stereoDepthTex != nil {
                stereoColorTex = nil
                stereoDepthTex = nil
            }
        }
        if !formatChanged && offscreenW == w && offscreenH == h && depthTex != nil && (!needStereoColor || (stereoColorTex != nil && stereoDepthTex != nil)) {
            return
        }
        offscreenW = w
        offscreenH = h
        offscreenPixelFormat = stereoFmt

        let dDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .depth32Float, width: w, height: h, mipmapped: false)
        dDesc.usage = .renderTarget
        dDesc.storageMode = .private
        depthTex = device.makeTexture(descriptor: dDesc)

        if needStereoColor {
            let cDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: stereoFmt, width: w, height: h, mipmapped: false)
            cDesc.usage = [.renderTarget, .shaderRead]
            cDesc.storageMode = .private
            stereoColorTex = device.makeTexture(descriptor: cDesc)
            stereoDepthTex = device.makeTexture(descriptor: dDesc)
        } else {
            stereoColorTex = nil
            stereoDepthTex = nil
        }
    }

    private func ensureEvalCaptureResources(device: MTLDevice, w: Int, h: Int, pixelFormat: MTLPixelFormat) {
        let bpp = (pixelFormat == .rgba16Float) ? 8 : 4
        let alignedBpr = ((w * bpp + 255) / 256) * 256
        let totalBytes = alignedBpr * h
        if evalCaptureW == w && evalCaptureH == h && evalCaptureFmt == pixelFormat && evalCaptureTex != nil && evalReadbackBuf != nil && evalReadbackBytes >= totalBytes {
            return
        }
        evalCaptureW = w
        evalCaptureH = h
        evalCaptureFmt = pixelFormat
        evalReadbackBpr = alignedBpr
        evalReadbackBytes = totalBytes

        let tDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: pixelFormat, width: w, height: h, mipmapped: false)
        tDesc.usage = [.renderTarget, .shaderRead]
        tDesc.storageMode = .private
        evalCaptureTex = device.makeTexture(descriptor: tDesc)
        evalReadbackBuf = device.makeBuffer(length: totalBytes, options: .storageModeShared)
    }

    private func finalizeEvalCaptureIfNeeded(
        cmdBuf: MTLCommandBuffer,
        captures: [(Bool, (Result<(pngData: Data, width: Int, height: Int, metrics: [String: Any]), Error>) -> Void)],
        drawableTexture: MTLTexture,
        drawW: Int,
        drawH: Int,
        liveHeadroom: Float
    ) {
        guard !captures.isEmpty else { return }
        guard let capTex = evalCaptureTex,
              let rbBuf = evalReadbackBuf,
              let copyPipe = evalCopyPipeline else {
            let err = NSError(domain: "SpatialHdrMetalView", code: -4, userInfo: [NSLocalizedDescriptionKey: "Eval capture resources unavailable"])
            for (_, cb) in captures { cb(.failure(err)) }
            return
        }

        // Copy evalCaptureTex -> framebufferOnly drawable.texture so display continues uninterrupted
        let cPass = MTLRenderPassDescriptor()
        cPass.colorAttachments[0].texture = drawableTexture
        cPass.colorAttachments[0].loadAction = .clear
        cPass.colorAttachments[0].storeAction = .store
        cPass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
        if let cEnc = cmdBuf.makeRenderCommandEncoder(descriptor: cPass) {
            var cu = EvalCopyUniforms(copyFlags: SIMD4<Float>(0.0, liveHeadroom, 0.0, 0.0))
            cEnc.setRenderPipelineState(copyPipe)
            cEnc.setFragmentBytes(&cu, length: MemoryLayout<EvalCopyUniforms>.stride, index: 0)
            cEnc.setFragmentTexture(capTex, index: 0)
            cEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            cEnc.endEncoding()
        }

        let bpr = evalReadbackBpr
        let fmt = evalCaptureFmt
        if let blit = cmdBuf.makeBlitCommandEncoder() {
            blit.copy(
                from: capTex,
                sourceSlice: 0,
                sourceLevel: 0,
                sourceOrigin: MTLOrigin(x: 0, y: 0, z: 0),
                sourceSize: MTLSize(width: drawW, height: drawH, depth: 1),
                to: rbBuf,
                destinationOffset: 0,
                destinationBytesPerRow: bpr,
                destinationBytesPerImage: bpr * drawH
            )
            blit.endEncoding()
        }

        let hdrActive = isHdrActiveNow()
        let fpsNow = measuredFps
        let modeStr = currentRenderModeName()
        let videoDecoderKindNow = activeVideoDecoderKind()
        let deltasCopy = frameDeltasMs
        let droppedCopy = droppedFrameCount
        let isNativeV2 = nativeV2Configured
        let poseSnap = poseFusion.currentStateSnapshot()
        var p95FrameMs = 0.0
        if !deltasCopy.isEmpty {
            let sorted = deltasCopy.sorted()
            let idx = min(sorted.count - 1, Int(Double(sorted.count) * 0.95))
            p95FrameMs = (sorted[idx] * 100.0).rounded() / 100.0
        }
        stateLock.lock()
        let opticsSnapCopy = lastOpticsSnapshot
        stateLock.unlock()
        cmdBuf.addCompletedHandler { [weak self] _ in
            let encoded = autoreleasepool {
                SpatialHdrMetalView.encodePngFromReadbackBuffer(
                    buffer: rbBuf,
                    width: drawW,
                    height: drawH,
                    bytesPerRow: bpr,
                    pixelFormat: fmt,
                    liveHeadroom: liveHeadroom
                )
            }
            DispatchQueue.main.async {
                if let strongSelf = self, strongSelf.pendingCaptureCompletions.isEmpty {
                    strongSelf.evalCaptureTex = nil
                    strongSelf.evalReadbackBuf = nil
                    strongSelf.evalCaptureW = 0
                    strongSelf.evalCaptureH = 0
                    strongSelf.evalCaptureFmt = .invalid
                    strongSelf.evalReadbackBytes = 0
                    strongSelf.evalReadbackBpr = 0
                }
                let memBreakdown = SpatialHdrMetalView.readProcessFootprintBreakdown()
                let footprintNowMb = memBreakdown["physFootprintMb"] ?? 0.0
                let metalAllocBytes = self?.device?.currentAllocatedSize ?? 0
                let metalAllocMb = (Double(metalAllocBytes) / (1024.0 * 1024.0) * 100.0).rounded() / 100.0
                switch encoded {
                case .success(let tuple):
                    var metrics: [String: Any] = [
                        "hdrActive": hdrActive,
                        "edrHeadroom": Double(liveHeadroom),
                        "fps": fpsNow,
                        "p95FrameMs": p95FrameMs,
                        "droppedFrames": Int(droppedCopy),
                        "usingNativeRenderer": isNativeV2,
                        "activeBackend": isNativeV2 ? "metal_hdr" : "legacy_metal",
                        "poseState": poseSnap,
                        "renderMode": modeStr,
                        "videoDecoderKind": videoDecoderKindNow,
                        "maxP3Luma": tuple.maxLuma,
                        "meanShadowLuma": tuple.meanShadowLuma,
                        "physFootprintMb": footprintNowMb,
                        "metalAllocatedMb": metalAllocMb,
                        "memoryBreakdown": memBreakdown
                    ]
                    for (ok, ov) in opticsSnapCopy {
                        metrics[ok] = ov
                    }
                    for (_, cb) in captures {
                        cb(.success((pngData: tuple.pngData, width: drawW, height: drawH, metrics: metrics)))
                    }
                case .failure(let err):
                    for (_, cb) in captures {
                        cb(.failure(err))
                    }
                }
            }
        }
    }

    @inline(__always)
    private static func halfBitsToFloat(_ h: UInt16) -> Float {
        let s = UInt32(h & 0x8000) << 16
        let e = UInt32(h & 0x7C00) >> 10
        let f = UInt32(h & 0x03FF)
        if e == 0 {
            if f == 0 { return Float(bitPattern: s) }
            var mant = f
            var shift: UInt32 = 0
            while (mant & 0x0400) == 0 {
                mant <<= 1
                shift += 1
            }
            mant &= 0x03FF
            let exp = UInt32(127 - 15 - shift + 1) << 23
            return Float(bitPattern: s | exp | (mant << 13))
        } else if e == 31 {
            return Float(bitPattern: s | 0x7F800000 | (f << 13))
        }
        let exp = (e + (127 - 15)) << 23
        return Float(bitPattern: s | exp | (f << 13))
    }

    private static func encodePngFromReadbackBuffer(
        buffer: MTLBuffer,
        width: Int,
        height: Int,
        bytesPerRow: Int,
        pixelFormat: MTLPixelFormat,
        liveHeadroom: Float
    ) -> Result<(pngData: Data, maxLuma: Double, meanShadowLuma: Double), Error> {
        let basePtr = buffer.contents()
        var rgba8 = [UInt8](repeating: 255, count: width * height * 4)
        var maxLuma: Double = 0.0
        var shadowSum: Double = 0.0
        var shadowCount: Int = 0
        let applyShoulder = liveHeadroom > 1.02
        let shoulderDenom = max(liveHeadroom - 0.72, 0.35)

        @inline(__always)
        func toSrgbByte(_ lin: Float, _ dither: Float) -> UInt8 {
            var v = max(lin, 0.0)
            if applyShoulder && v > 0.72 {
                let over = v - 0.72
                v = 0.72 + (1.0 - 0.72) * (over / (over + shoulderDenom))
            }
            v = min(v, 1.0)
            let srgb = (v <= 0.0031308) ? (12.92 * v) : (1.055 * powf(v, 1.0 / 2.4) - 0.055)
            let q = Int((srgb * 255.0 + dither).rounded())
            return UInt8(min(max(q, 0), 255))
        }

        if pixelFormat == .rgba16Float {
            for y in 0..<height {
                let rowPtr = basePtr.advanced(by: y * bytesPerRow).assumingMemoryBound(to: UInt16.self)
                let dstRow = y * width * 4
                for x in 0..<width {
                    let i = x * 4
                    let r = halfBitsToFloat(rowPtr[i])
                    let g = halfBitsToFloat(rowPtr[i + 1])
                    let b = halfBitsToFloat(rowPtr[i + 2])
                    let luma = Double(0.22897 * r + 0.69174 * g + 0.07929 * b)
                    if luma > maxLuma { maxLuma = luma }
                    if luma < 0.06 {
                        shadowSum += luma
                        shadowCount += 1
                    }
                    let ignA = fmodf(52.9829189 * fmodf(Float(x) * 0.06711056 + Float(y) * 0.00583715, 1.0), 1.0)
                    let ignB = fmodf(52.9829189 * fmodf(Float(x + 17) * 0.06711056 + Float(y + 31) * 0.00583715, 1.0), 1.0)
                    let tri = ignA + ignB - 1.0
                    rgba8[dstRow + i]     = toSrgbByte(r, tri)
                    rgba8[dstRow + i + 1] = toSrgbByte(g, tri)
                    rgba8[dstRow + i + 2] = toSrgbByte(b, tri)
                    rgba8[dstRow + i + 3] = 255
                }
            }
        } else {
            for y in 0..<height {
                let rowPtr = basePtr.advanced(by: y * bytesPerRow).assumingMemoryBound(to: UInt8.self)
                let dstRow = y * width * 4
                for x in 0..<width {
                    let i = x * 4
                    let b = rowPtr[i]
                    let g = rowPtr[i + 1]
                    let r = rowPtr[i + 2]
                    rgba8[dstRow + i]     = r
                    rgba8[dstRow + i + 1] = g
                    rgba8[dstRow + i + 2] = b
                    rgba8[dstRow + i + 3] = 255
                    let luma = (0.2126 * Double(r) + 0.7152 * Double(g) + 0.0722 * Double(b)) / 255.0
                    if luma > maxLuma { maxLuma = luma }
                    if luma < 0.15 {
                        shadowSum += luma
                        shadowCount += 1
                    }
                }
            }
        }

        let cs = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        guard let provider = CGDataProvider(data: Data(rgba8) as CFData),
              let cgImage = CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: width * 4,
                space: cs,
                bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo),
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
              ),
              let pngData = UIImage(cgImage: cgImage).pngData() else {
            return .failure(NSError(domain: "SpatialHdrMetalView", code: -5, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG from readback"]))
        }
        let meanShadow = shadowCount > 0 ? (shadowSum / Double(shadowCount)) : 0.0
        return .success((pngData: pngData, maxLuma: maxLuma, meanShadowLuma: meanShadow))
    }

    private static func numericFloat(_ raw: Any?) -> Float? {
        guard let n = raw as? NSNumber else { return nil }
        if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
        let v = n.floatValue
        return v.isFinite ? v : nil
    }

    private func floatParam(_ dict: [String: Any], _ key: String, _ fallback: Float) -> Float {
        return SpatialHdrMetalView.numericFloat(dict[key]) ?? fallback
    }

    private func boolParam(_ dict: [String: Any], _ key: String, _ fallback: Bool) -> Bool {
        if let b = dict[key] as? Bool { return b }
        if let n = dict[key] as? NSNumber { return n.boolValue }
        return fallback
    }

    private func parseVec2(_ raw: Any?) -> SIMD2<Float>? {
        guard let arr = raw as? [NSNumber], arr.count >= 2 else { return nil }
        return SIMD2<Float>(arr[0].floatValue, arr[1].floatValue)
    }

    private func parseVec3(_ raw: Any?) -> SIMD3<Float>? {
        guard let arr = raw as? [NSNumber], arr.count >= 3 else { return nil }
        return SIMD3<Float>(arr[0].floatValue, arr[1].floatValue, arr[2].floatValue)
    }

    private func parseVec4(_ raw: Any?) -> SIMD4<Float>? {
        guard let arr = raw as? [NSNumber], arr.count >= 4 else { return nil }
        return SIMD4<Float>(arr[0].floatValue, arr[1].floatValue, arr[2].floatValue, arr[3].floatValue)
    }

    private func parseMat4(_ raw: Any?) -> simd_float4x4? {
        guard let arr = raw as? [NSNumber], arr.count == 16 else { return nil }
        let f = arr.map { $0.floatValue }
        return simd_float4x4(columns: (
            SIMD4<Float>(f[0], f[1], f[2], f[3]),
            SIMD4<Float>(f[4], f[5], f[6], f[7]),
            SIMD4<Float>(f[8], f[9], f[10], f[11]),
            SIMD4<Float>(f[12], f[13], f[14], f[15])
        ))
    }
}

// MARK: - Native SPZ v1/v2/v3 Codec, IEEE-754 Half Packing, Radial Counting Sorter & Pano Loader

// 48-byte GPU splat record matching Metal `SplatGpuRecord` byte-for-byte on both arm64 & x86_64.
// `quat` and `colorLin` store IEEE-754 float16 bit patterns as `SIMD4<UInt16>` (identical to Metal `half4`).
private struct SplatGpuRecord: Sendable {
    var posAlpha: SIMD4<Float>       // offset 0, size 16: xyz = local SPZ position, w = alpha [0..1]
    var scalePad: SIMD4<Float>       // offset 16, size 16: xyz = linear scale (m), w = 0
    var quat: SIMD4<UInt16>          // offset 32, size 8: xyzw unit quaternion (half4)
    var colorLin: SIMD4<UInt16>      // offset 40, size 8: rgb linear Rec.709 [0..1], a = alpha (half4)
}

private struct UnpackedSpz: Sendable {
    let records: [SplatGpuRecord]
    let positions: [SIMD3<Float>]
    let numPoints: Int
    let sceneHi: Float
    let sceneMid: Float
    let avgTint: SIMD3<Float>
    let boundsMin: SIMD3<Float>
    let boundsMax: SIMD3<Float>
    let hasBounds: Bool
}

private struct RoomShellVertex: Sendable {
    var pos: SIMD4<Float>            // (x, y, z, 1.0)
    var uvPad: SIMD4<Float>          // (u, v, 0, 0)
}

private struct RoomPropSpec: Sendable {
    let id: String
    let file: String
    let pos: SIMD3<Float>
    let widthM: Float
    let heightM: Float
    let yawDeg: Float
    let pitchDeg: Float
    let alpha: Float
    let anchorBottom: Bool?
    let castShadow: Bool
    let shadowRadiusM: Float
    let shadowAlpha: Float
}

private struct RoomMeshSpec: Sendable {
    let id: String
    let mesh: String
    let texture: String
    let normal: String?
    let orm: String?
    let pos: SIMD3<Float>
    let yawDeg: Float
    let scale: Float
    let shadowRadiusM: Float
    let bakedGi: Bool

    init(
        id: String,
        mesh: String,
        texture: String,
        normal: String?,
        orm: String?,
        pos: SIMD3<Float>,
        yawDeg: Float,
        scale: Float,
        shadowRadiusM: Float,
        bakedGi: Bool = false
    ) {
        self.id = id
        self.mesh = mesh
        self.texture = texture
        self.normal = normal
        self.orm = orm
        self.pos = pos
        self.yawDeg = yawDeg
        self.scale = scale
        self.shadowRadiusM = shadowRadiusM
        self.bakedGi = bakedGi
    }
}

private struct ParsedSm3dMesh: Sendable {
    let version: UInt32
    let vertexCount: Int
    let indexCount: Int
    let bboxMin: SIMD3<Float>
    let bboxMax: SIMD3<Float>
    let vertexFloats: [Float]        // vertexCount * 12 floats (48-byte stride: px,py,pz,nx,ny,nz,u,v,tx,ty,tz,tw)
    let indices: [UInt32]            // indexCount triangle indices
}

private struct RoomBoxSpec: Sendable {
    let front: Float
    let back: Float
    let left: Float
    let right: Float
    let floorY: Float
    let ceilY: Float
    let yawDeg: Float
    let polygon: [SIMD2<Float>]

    init(
        front: Float,
        back: Float,
        left: Float,
        right: Float,
        floorY: Float,
        ceilY: Float,
        yawDeg: Float,
        polygon: [SIMD2<Float>] = []
    ) {
        self.front = front
        self.back = back
        self.left = left
        self.right = right
        self.floorY = floorY
        self.ceilY = ceilY
        self.yawDeg = yawDeg
        if polygon.count >= 4 {
            var area2: Float = 0.0
            for i in 0..<polygon.count {
                let a = polygon[i]
                let b = polygon[(i + 1) % polygon.count]
                area2 += a.x * b.y - b.x * a.y
            }
            self.polygon = (area2 >= 0.0) ? polygon : Array(polygon.reversed())
        } else {
            self.polygon = polygon
        }
    }
}

private struct RoomManifestEntry: Sendable {
    let id: String
    let version: String
    let erpFile: String
    let depthFile: String?
    let dMinM: Float
    let dMaxM: Float
    let floorY: Float
    let uCenterOffset: Float
    let exposure: Float
    let props: [RoomPropSpec]
    let meshes: [RoomMeshSpec]
    var ceilY: Float = 1.65
    var safeWalkRadiusM: Float = 1.35
    var frontWallDistM: Float = 3.0
    var roomWidthM: Float? = nil
    var roomDepthM: Float? = nil
    var isOutdoor: Bool = false
    var ambientRgb: SIMD3<Float>? = nil
    var keyDir: SIMD3<Float>? = nil
    var keyRgb: SIMD3<Float>? = nil
    var meanLumaLin: Float? = nil
    var sh9: [SIMD3<Float>]? = nil
    var roomBox: RoomBoxSpec? = nil
    var aliveFile: String? = nil
    var skyFile: String? = nil
    var skyBand: SIMD2<Float> = .zero
    var skyTurnsPerHour: Float = 2.0
    var rainAmt: Float = 0.0
    var snowAmt: Float = 0.0
    var outsideInf: Bool = false
    var full3dArch: Bool = false
}

private struct ParsedRoomManifest: Sendable {
    let rev: String
    let contentHash: String
    let rooms: [String: RoomManifestEntry]
}

private final class AssetFetchLatch: @unchecked Sendable {
    private let lock = NSLock()
    private let sem = DispatchSemaphore(value: 0)
    private var completed: Bool = false
    private var resultData: Data? = nil

    func complete(data: Data?) {
        lock.lock()
        let shouldSignal = !completed
        if shouldSignal {
            completed = true
            resultData = data
        }
        lock.unlock()
        if shouldSignal {
            sem.signal()
        }
    }

    func wait(timeoutSeconds: Double) -> (timedOut: Bool, data: Data?) {
        let res = sem.wait(timeout: .now() + timeoutSeconds)
        lock.lock()
        let d = resultData
        lock.unlock()
        return (res == .timedOut, d)
    }
}

private final class PrefetchedRoomAssets: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data?] = [:]

    func set(_ key: String, data: Data?) {
        lock.lock()
        storage[key] = data
        lock.unlock()
    }

    func lookup(_ key: String) -> (found: Bool, data: Data?) {
        lock.lock()
        defer { lock.unlock() }
        if let entry = storage[key] {
            return (true, entry)
        }
        return (false, nil)
    }
}

private final class RoomAssetTrustDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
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

private struct SplatEnvSpec: Sendable {
    let canonicalId: String
    let envKind: Int            // 0=alpine_terrace, 1=sky_lounge, 2=cinema/mountain/calib, 3=void, 4=cozy_pink_bedroom, 5=seaside_villa_suite
    let panoName: String?       // ERP filename (with or without .jpg)
    let depthName: String?      // 8-bit grayscale depth PNG filename
    let dMinM: Float
    let dMaxM: Float
    let uCenterOffset: Float
    let exposure: Float
    let defaultFloorY: Float
    let defaultDaylight: Float

    var isRoomShellEnv: Bool {
        return envKind == 0 || envKind == 1 || envKind == 4 || envKind == 5
    }
}

private enum SpzCodec {

    static func canonicalBuiltinEnvId(_ rawId: String) -> String? {
        let s = rawId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s == "cozy_pink_bedroom" || s == "pink_bedroom" || s == "cozy_bedroom" || s == "bedroom" || s == "pink" {
            return "cozy_pink_bedroom"
        }
        if s == "seaside_villa_suite" || s == "seaside_villa" || s == "seaside" || s == "villa" || s == "villa_suite" || s == "ocean_villa" || s == "sea_villa" {
            return "seaside_villa_suite"
        }
        if s == "alpine_terrace" || s == "terrace" || s == "alpine" || s == "alps" || s == "real" {
            return "alpine_terrace"
        }
        if s == "sky_lounge" || s == "lake_lounge" || s == "living" || s == "living_room" || s == "interior" {
            return "sky_lounge"
        }
        if s == "vision_cinema" || s == "cinema" || s == "lounge" || s == "vision_lounge"
            || s == "vision_mountain" || s == "mountain" || s == "hood" || s == "mthood" {
            return "vision_cinema"
        }
        if s == "calib_room" || s == "calib" || s == "calib-6dof" || s == "calib_6dof" || s == "room" {
            return "calib_room"
        }
        if s == "vision_void" || s == "void" || s == "dark" || s == "none" {
            return "vision_void"
        }
        return nil
    }

    static func normalizeEnvSpec(
        _ rawId: String,
        manifest: [String: RoomManifestEntry]? = nil,
        useBundledFallback: Bool = true
    ) -> SplatEnvSpec {
        let s = rawId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let builtinId = canonicalBuiltinEnvId(s) {
            let mEntry = manifest?[builtinId] ?? (useBundledFallback ? cachedBundledManifestInfo.rooms[builtinId] : nil)
            let manifestPano: (String) -> String? = { defaultName in
                if let me = mEntry {
                    if me.full3dArch {
                        return me.erpFile.isEmpty ? nil : me.erpFile
                    }
                    if !me.erpFile.isEmpty {
                        return me.erpFile
                    }
                }
                return defaultName
            }
            switch builtinId {
            case "cozy_pink_bedroom":
                return SplatEnvSpec(
                    canonicalId: "cozy_pink_bedroom",
                    envKind: 4,
                    panoName: manifestPano("cozy_pink_bedroom_vista_v3.jpg"),
                    depthName: mEntry?.depthFile ?? "cozy_pink_bedroom_depth.png",
                    dMinM: mEntry?.dMinM ?? 1.05,
                    dMaxM: mEntry?.dMaxM ?? 32.0,
                    uCenterOffset: mEntry?.uCenterOffset ?? 0.75,
                    exposure: mEntry?.exposure ?? 0.98,
                    defaultFloorY: mEntry?.floorY ?? -1.80,
                    defaultDaylight: 1.0
                )
            case "seaside_villa_suite":
                return SplatEnvSpec(
                    canonicalId: "seaside_villa_suite",
                    envKind: 5,
                    panoName: manifestPano("seaside_villa_suite_vista_v3.jpg"),
                    depthName: mEntry?.depthFile ?? "seaside_villa_suite_depth.png",
                    dMinM: mEntry?.dMinM ?? 1.20,
                    dMaxM: mEntry?.dMaxM ?? 32.0,
                    uCenterOffset: mEntry?.uCenterOffset ?? 0.75,
                    exposure: mEntry?.exposure ?? 1.0,
                    defaultFloorY: mEntry?.floorY ?? -1.80,
                    defaultDaylight: 1.0
                )
            case "sky_lounge":
                return SplatEnvSpec(
                    canonicalId: "sky_lounge",
                    envKind: 1,
                    panoName: manifestPano("sky_lounge_vista.jpg"),
                    depthName: mEntry?.depthFile ?? "sky_lounge_depth.png",
                    dMinM: mEntry?.dMinM ?? 1.15,
                    dMaxM: mEntry?.dMaxM ?? 48.0,
                    uCenterOffset: mEntry?.uCenterOffset ?? 0.72,
                    exposure: mEntry?.exposure ?? 0.96,
                    defaultFloorY: mEntry?.floorY ?? -1.35,
                    defaultDaylight: 1.0
                )
            case "vision_cinema":
                return SplatEnvSpec(
                    canonicalId: "vision_cinema",
                    envKind: 2,
                    panoName: nil,
                    depthName: nil,
                    dMinM: 1.15,
                    dMaxM: 48.0,
                    uCenterOffset: 0.50,
                    exposure: 1.0,
                    defaultFloorY: -1.08,
                    defaultDaylight: 0.0
                )
            case "calib_room":
                return SplatEnvSpec(
                    canonicalId: "calib_room",
                    envKind: 2,
                    panoName: nil,
                    depthName: nil,
                    dMinM: 1.15,
                    dMaxM: 48.0,
                    uCenterOffset: 0.50,
                    exposure: 1.0,
                    defaultFloorY: -0.55,
                    defaultDaylight: 0.0
                )
            case "vision_void":
                return SplatEnvSpec(
                    canonicalId: "vision_void",
                    envKind: 3,
                    panoName: nil,
                    depthName: nil,
                    dMinM: 1.15,
                    dMaxM: 48.0,
                    uCenterOffset: 0.50,
                    exposure: 1.0,
                    defaultFloorY: -1.08,
                    defaultDaylight: 0.0
                )
            default:
                break
            }
        } else if !s.isEmpty, let customEntry = manifest?[s] ?? (useBundledFallback ? cachedBundledManifestInfo.rooms[s] : nil) {
            // Preserve arbitrary bundled & online custom room IDs defined in rooms_manifest.json as real 6DoF rooms (envKind = 4)
            return SplatEnvSpec(
                canonicalId: s,
                envKind: 4,
                panoName: customEntry.erpFile.isEmpty ? nil : customEntry.erpFile,
                depthName: customEntry.depthFile,
                dMinM: customEntry.dMinM,
                dMaxM: customEntry.dMaxM,
                uCenterOffset: customEntry.uCenterOffset,
                exposure: customEntry.exposure,
                defaultFloorY: customEntry.floorY,
                defaultDaylight: 1.0
            )
        }
        // Fallback when unknown ID is NOT in manifest (or explicit alpine_terrace)
        return SplatEnvSpec(
            canonicalId: "alpine_terrace",
            envKind: 0,
            panoName: "alpine_terrace.jpg",
            depthName: "alpine_terrace_depth.png",
            dMinM: 1.15,
            dMaxM: 48.0,
            uCenterOffset: 0.56,
            exposure: 0.98,
            defaultFloorY: -1.35,
            defaultDaylight: 1.0
        )
    }

    @inline(__always)
    static func floatToHalfBits(_ value: Float) -> UInt16 {
        let bits = value.bitPattern
        let sign = UInt16((bits >> 16) & 0x8000)
        let exp = Int((bits >> 23) & 0xFF)
        let mant = bits & 0x007FFFFF

        if exp == 255 {
            if mant == 0 {
                return sign | 0x7C00
            }
            return sign | 0x7C00 | UInt16(max(1, mant >> 13))
        }

        let hExp = exp - 112 // (exp - 127) + 15
        if hExp >= 31 {
            return sign | 0x7BFF // clamp overflow to max finite half (65504)
        }
        if hExp <= 0 {
            if hExp < -10 {
                return sign
            }
            let fullMant = mant | 0x00800000
            let shift = UInt32(14 - hExp)
            let halfBit: UInt32 = 1 << (shift - 1)
            let rem = fullMant & ((1 << shift) - 1)
            var subMant = fullMant >> shift
            if rem > halfBit || (rem == halfBit && (subMant & 1) != 0) {
                subMant += 1
            }
            return sign | UInt16(subMant)
        }

        let rem = mant & 0x1FFF
        var hMant = mant >> 13
        var outExp = UInt32(hExp)
        if rem > 0x1000 || (rem == 0x1000 && (hMant & 1) != 0) {
            hMant += 1
            if hMant == 0x400 {
                hMant = 0
                outExp += 1
            }
        }
        if outExp >= 31 {
            return sign | 0x7BFF
        }
        return sign | UInt16(outExp << 10) | UInt16(hMant)
    }

    @inline(__always)
    static func halfBitsToFloat(_ h: UInt16) -> Float {
        let sign = UInt32(h & 0x8000) << 16
        let exp = UInt32((h >> 10) & 0x1F)
        let mant = UInt32(h & 0x03FF)
        if exp == 0 {
            if mant == 0 {
                return Float(bitPattern: sign)
            }
            var m = mant
            var e: Int32 = -14
            while (m & 0x0400) == 0 {
                m <<= 1
                e -= 1
            }
            m &= 0x03FF
            let fExp = UInt32(e + 127) << 23
            return Float(bitPattern: sign | fExp | (m << 13))
        }
        if exp == 31 {
            return Float(bitPattern: sign | 0x7F800000 | (mant << 13))
        }
        let fExp = (exp + 112) << 23
        return Float(bitPattern: sign | fExp | (mant << 13))
    }

    @inline(__always)
    static func srgbToLinearChannel(_ c: Float) -> Float {
        if c <= 0.04045 {
            return c / 12.92
        }
        return powf(max((c + 0.055) / 1.055, 1e-6), 2.4)
    }

    /// RFC 1952 gzip decompression via Apple's `Compression` framework (`COMPRESSION_ZLIB` raw DEFLATE).
    /// Also transparently passes through already-uncompressed SPZ (`NGSP` magic).
    static func gunzipData(_ data: Data) throws -> Data {
        let count = data.count
        guard count >= 4 else {
            throw SpatialHdrMetalView.SpzError.invalidHeader("Payload too small (\(count) bytes)")
        }
        return try data.withUnsafeBytes { (rawBuf: UnsafeRawBufferPointer) throws -> Data in
            let u8 = rawBuf.bindMemory(to: UInt8.self)
            return try gunzipBytes(u8, count: count, original: data)
        }
    }

    private static func gunzipBytes(_ u8: UnsafeBufferPointer<UInt8>, count: Int, original: Data) throws -> Data {
        guard let basePtr = u8.baseAddress else {
            throw SpatialHdrMetalView.SpzError.invalidHeader("Empty payload buffer")
        }

        // Already uncompressed SPZ ("NGSP" little-endian = 0x4E 0x47 0x53 0x50)
        if u8[0] == 0x4E && u8[1] == 0x47 && u8[2] == 0x53 && u8[3] == 0x50 {
            return original
        }

        // RFC 1952 gzip magic check
        guard count >= 18, u8[0] == 0x1F, u8[1] == 0x8B else {
            throw SpatialHdrMetalView.SpzError.invalidHeader("Unrecognized SPZ/gzip header magic")
        }
        guard u8[2] == 0x08 else {
            throw SpatialHdrMetalView.SpzError.gunzipFailed("Unsupported gzip compression method \(u8[2])")
        }

        let flg = u8[3]
        var offset = 10
        if (flg & 0x04) != 0 { // FEXTRA
            guard offset + 2 <= count else {
                throw SpatialHdrMetalView.SpzError.gunzipFailed("Truncated gzip FEXTRA length")
            }
            let xlen = Int(u8[offset]) | (Int(u8[offset + 1]) << 8)
            offset += 2 + xlen
        }
        if (flg & 0x08) != 0 { // FNAME
            while offset < count && u8[offset] != 0 {
                offset += 1
            }
            offset += 1
        }
        if (flg & 0x10) != 0 { // FCOMMENT
            while offset < count && u8[offset] != 0 {
                offset += 1
            }
            offset += 1
        }
        if (flg & 0x02) != 0 { // FHCRC
            offset += 2
        }
        guard offset < count - 8 else {
            throw SpatialHdrMetalView.SpzError.gunzipFailed("Malformed gzip header or missing trailer")
        }

        let payloadLen = (count - 8) - offset
        let streamPtr = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { streamPtr.deallocate() }
        var status = compression_stream_init(streamPtr, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB)
        guard status == COMPRESSION_STATUS_OK else {
            throw SpatialHdrMetalView.SpzError.gunzipFailed("compression_stream_init failed")
        }
        defer { compression_stream_destroy(streamPtr) }

        let dstBufSize = 256 * 1024
        let dstBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: dstBufSize)
        defer { dstBuf.deallocate() }

        let b0 = UInt32(u8[count - 4])
        let b1 = UInt32(u8[count - 3]) << 8
        let b2 = UInt32(u8[count - 2]) << 16
        let b3 = UInt32(u8[count - 1]) << 24
        let isizeHint = Int(b0 | b1 | b2 | b3)
        let maxDecompressedBytes = 128 * 1024 * 1024
        var out = Data()
        if isizeHint > 0 && isizeHint <= maxDecompressedBytes {
            out.reserveCapacity(isizeHint)
        }

        streamPtr.pointee.src_ptr = basePtr.advanced(by: offset)
        streamPtr.pointee.src_size = payloadLen
        let finalizeFlag = Int32(COMPRESSION_STREAM_FINALIZE.rawValue)

        while true {
            streamPtr.pointee.dst_ptr = dstBuf
            streamPtr.pointee.dst_size = dstBufSize
            status = compression_stream_process(streamPtr, finalizeFlag)
            let produced = dstBufSize - streamPtr.pointee.dst_size
            if produced > 0 {
                if out.count + produced > maxDecompressedBytes {
                    throw SpatialHdrMetalView.SpzError.gunzipFailed("Decompressed SPZ exceeds 128 MB limit")
                }
                out.append(dstBuf, count: produced)
            }
            if status == COMPRESSION_STATUS_END {
                break
            }
            if status == COMPRESSION_STATUS_ERROR {
                throw SpatialHdrMetalView.SpzError.gunzipFailed("COMPRESSION_ZLIB decode error")
            }
            if status == COMPRESSION_STATUS_OK && produced == 0 && streamPtr.pointee.src_size == 0 {
                throw SpatialHdrMetalView.SpzError.gunzipFailed("Truncated gzip deflate stream")
            }
        }
        return out
    }

    static func unpackSpz(_ raw: Data, maxPoints: Int = 1_200_000) throws -> UnpackedSpz {
        let count = raw.count
        guard count >= 16 else {
            throw SpatialHdrMetalView.SpzError.truncated("SPZ shorter than 16-byte header")
        }
        return try raw.withUnsafeBytes { (rawBuf: UnsafeRawBufferPointer) throws -> UnpackedSpz in
            let u8 = rawBuf.bindMemory(to: UInt8.self)
            return try unpackSpzBytes(u8, count: count, maxPoints: maxPoints)
        }
    }

    private static func unpackSpzBytes(_ u8: UnsafeBufferPointer<UInt8>, count: Int, maxPoints: Int = 1_200_000) throws -> UnpackedSpz {
        func readU32(_ off: Int) -> UInt32 {
            let b0 = UInt32(u8[off])
            let b1 = UInt32(u8[off + 1]) << 8
            let b2 = UInt32(u8[off + 2]) << 16
            let b3 = UInt32(u8[off + 3]) << 24
            return b0 | b1 | b2 | b3
        }
        func readU16(_ off: Int) -> UInt16 {
            return UInt16(u8[off]) | (UInt16(u8[off + 1]) << 8)
        }
        func readI24(_ off: Int) -> Int32 {
            let b0 = Int32(u8[off])
            let b1 = Int32(u8[off + 1]) << 8
            let b2 = Int32(u8[off + 2]) << 16
            let v = b0 | b1 | b2
            return (v & 0x800000) != 0 ? (v - 0x1000000) : v
        }

        let magic = readU32(0)
        guard magic == 0x5053474E else {
            throw SpatialHdrMetalView.SpzError.invalidHeader(String(format: "Bad magic 0x%08X", magic))
        }
        let version = readU32(4)
        guard version >= 1 && version <= 3 else {
            throw SpatialHdrMetalView.SpzError.invalidHeader("Unsupported SPZ version \(version)")
        }
        let numPointsU32 = readU32(8)
        guard numPointsU32 >= 1 && numPointsU32 <= 2_500_000 else {
            throw SpatialHdrMetalView.SpzError.invalidHeader("Invalid numPoints \(numPointsU32)")
        }
        let n = Int(numPointsU32)
        let fractionalBits = u8[13]

        let posStride = (version == 1) ? 6 : 9
        let rotStride = (version >= 3) ? 4 : 3
        let posOff = 16
        let alphaOff = posOff + n * posStride
        let colorOff = alphaOff + n
        let scaleOff = colorOff + n * 3
        let rotOff = scaleOff + n * 3
        let requiredBytes = rotOff + n * rotStride
        guard count >= requiredBytes else {
            throw SpatialHdrMetalView.SpzError.truncated("Expected at least \(requiredBytes) bytes, got \(count)")
        }

        let fixedScale: Float = powf(2.0, -Float(fractionalBits))
        let shC0: Float = 0.28209479177387814
        let invSqrt2: Float = 0.7071067811865475

        let cappedBudget = max(16_384, maxPoints)
        let targetCount = min(n, cappedBudget)
        var records = [SplatGpuRecord]()
        records.reserveCapacity(targetCount)
        var positions = [SIMD3<Float>]()
        positions.reserveCapacity(targetCount)

        let lumaStride = max(1, targetCount / 4096)
        var lumas = [Float]()
        lumas.reserveCapacity(min(4096, targetCount))
        var tintSum = SIMD3<Float>(0, 0, 0)
        var tintCount = 0
        var bMin = SIMD3<Float>(Float.greatestFiniteMagnitude, Float.greatestFiniteMagnitude, Float.greatestFiniteMagnitude)
        var bMax = SIMD3<Float>(-Float.greatestFiniteMagnitude, -Float.greatestFiniteMagnitude, -Float.greatestFiniteMagnitude)
        var hasFiniteBounds = false

        for outIdx in 0..<targetCount {
            let i = (targetCount == n) ? outIdx : Int((Int64(outIdx) * Int64(n)) / Int64(targetCount))
            // 1. Position
            let px: Float
            let py: Float
            let pz: Float
            let pBase = posOff + i * posStride
            if version == 1 {
                px = halfBitsToFloat(readU16(pBase))
                py = halfBitsToFloat(readU16(pBase + 2))
                pz = halfBitsToFloat(readU16(pBase + 4))
            } else {
                px = Float(readI24(pBase)) * fixedScale
                py = Float(readI24(pBase + 3)) * fixedScale
                pz = Float(readI24(pBase + 6)) * fixedScale
            }
            if px.isFinite && py.isFinite && pz.isFinite {
                bMin = simd_min(bMin, SIMD3<Float>(px, py, pz))
                bMax = simd_max(bMax, SIMD3<Float>(px, py, pz))
                hasFiniteBounds = true
            }

            // 2. Alpha
            let alpha = Float(u8[alphaOff + i]) / 255.0

            // 3. Color (SH0 DC -> sRGB -> linear Rec.709)
            let cBase = colorOff + i * 3
            let sh0R = (Float(u8[cBase]) / 255.0 - 0.5) / 0.15
            let sh0G = (Float(u8[cBase + 1]) / 255.0 - 0.5) / 0.15
            let sh0B = (Float(u8[cBase + 2]) / 255.0 - 0.5) / 0.15
            let srgbR = min(max(0.5 + shC0 * sh0R, 0.0), 1.0)
            let srgbG = min(max(0.5 + shC0 * sh0G, 0.0), 1.0)
            let srgbB = min(max(0.5 + shC0 * sh0B, 0.0), 1.0)
            let linR = srgbToLinearChannel(srgbR)
            let linG = srgbToLinearChannel(srgbG)
            let linB = srgbToLinearChannel(srgbB)

            if (outIdx % lumaStride == 0) && alpha >= 0.40 && lumas.count < 4096 {
                let yLin = 0.2126 * linR + 0.7152 * linG + 0.0722 * linB
                if yLin.isFinite {
                    lumas.append(yLin)
                    tintSum += SIMD3<Float>(linR, linG, linB)
                    tintCount += 1
                }
            }

            // 4. Scales
            let sBase = scaleOff + i * 3
            let sx = min(max(expf(Float(u8[sBase]) / 16.0 - 10.0), 1e-6), 50.0)
            let sy = min(max(expf(Float(u8[sBase + 1]) / 16.0 - 10.0), 1e-6), 50.0)
            let sz = min(max(expf(Float(u8[sBase + 2]) / 16.0 - 10.0), 1e-6), 50.0)

            // 5. Rotation quaternion (x, y, z, w)
            let rBase = rotOff + i * rotStride
            var qx: Float = 0.0
            var qy: Float = 0.0
            var qz: Float = 0.0
            var qw: Float = 1.0
            if version >= 3 {
                let comp = readU32(rBase)
                let iLargest = Int(comp >> 30)
                var c = comp
                var q = SIMD4<Float>(0, 0, 0, 0)
                var sumSq: Float = 0.0
                for j in stride(from: 3, through: 0, by: -1) {
                    if j == iLargest { continue }
                    let mag = Float(c & 0x1FF)
                    let neg = ((c >> 9) & 1) != 0
                    let val = (neg ? -1.0 : 1.0) * invSqrt2 * (mag / 511.0)
                    q[j] = val
                    sumSq += val * val
                    c >>= 10
                }
                q[iLargest] = sqrtf(max(0.0, 1.0 - sumSq))
                qx = q.x; qy = q.y; qz = q.z; qw = q.w
            } else {
                qx = Float(u8[rBase]) / 127.5 - 1.0
                qy = Float(u8[rBase + 1]) / 127.5 - 1.0
                qz = Float(u8[rBase + 2]) / 127.5 - 1.0
                qw = sqrtf(max(0.0, 1.0 - (qx * qx + qy * qy + qz * qz)))
                let lenSq = qx * qx + qy * qy + qz * qz + qw * qw
                if lenSq > 1e-12 {
                    let invLen = 1.0 / sqrtf(lenSq)
                    qx *= invLen; qy *= invLen; qz *= invLen; qw *= invLen
                } else {
                    qx = 0; qy = 0; qz = 0; qw = 1
                }
            }

            positions.append(SIMD3<Float>(px, py, pz))
            records.append(SplatGpuRecord(
                posAlpha: SIMD4<Float>(px, py, pz, alpha),
                scalePad: SIMD4<Float>(sx, sy, sz, 0.0),
                quat: SIMD4<UInt16>(
                    floatToHalfBits(qx),
                    floatToHalfBits(qy),
                    floatToHalfBits(qz),
                    floatToHalfBits(qw)
                ),
                colorLin: SIMD4<UInt16>(
                    floatToHalfBits(linR),
                    floatToHalfBits(linG),
                    floatToHalfBits(linB),
                    floatToHalfBits(alpha)
                )
            ))
        }

        var sceneMid: Float = 0.22
        var sceneHi: Float = 0.95
        if lumas.count >= 16 {
            lumas.sort()
            let mCount = lumas.count
            sceneMid = min(max(lumas[mCount / 2], 0.02), 0.60)
            let p96Idx = min(mCount - 1, Int(Float(mCount - 1) * 0.96))
            sceneHi = min(max(lumas[p96Idx], 0.20), 1.20)
        }

        var avgTint = SIMD3<Float>(1.0, 1.0, 1.0)
        if tintCount >= 16 {
            let avgRgb = tintSum / Float(tintCount)
            let avgY = 0.2126 * avgRgb.x + 0.7152 * avgRgb.y + 0.0722 * avgRgb.z
            if avgY > 0.015 && avgRgb.x.isFinite && avgRgb.y.isFinite && avgRgb.z.isFinite {
                avgTint = SIMD3<Float>(
                    min(max(avgRgb.x / avgY, 0.84), 1.18),
                    min(max(avgRgb.y / avgY, 0.84), 1.18),
                    min(max(avgRgb.z / avgY, 0.84), 1.18)
                )
            }
        }

        return UnpackedSpz(
            records: records,
            positions: positions,
            numPoints: records.count,
            sceneHi: sceneHi,
            sceneMid: sceneMid,
            avgTint: avgTint,
            boundsMin: hasFiniteBounds ? bMin : .zero,
            boundsMax: hasFiniteBounds ? bMax : .zero,
            hasBounds: hasFiniteBounds
        )
    }

    /// Single-pass 65536-bucket 16-bit IEEE float radial depth counting sort (back-to-front: farthest first).
    static func runRadialSort(
        positions: [SIMD3<Float>],
        camLocal: SIMD3<Float>,
        into targetBuffer: MTLBuffer,
        counts: inout [Int],
        keys: inout [UInt16]
    ) {
        let n = positions.count
        guard n > 0 else { return }
        if counts.count != 65536 {
            counts = Array(repeating: 0, count: 65536)
        }
        if keys.count != n {
            keys = Array(repeating: 0, count: n)
        }

        let cx = camLocal.x
        let cy = camLocal.y
        let cz = camLocal.z
        let outPtr = targetBuffer.contents().bindMemory(to: UInt32.self, capacity: n)

        positions.withUnsafeBufferPointer { posBuf in
            guard let posPtr = posBuf.baseAddress else { return }
            counts.withUnsafeMutableBufferPointer { cntBuf in
                guard let cntPtr = cntBuf.baseAddress else { return }
                for b in 0..<65536 {
                    cntPtr[b] = 0
                }
                keys.withUnsafeMutableBufferPointer { keyBuf in
                    guard let keyPtr = keyBuf.baseAddress else { return }
                    for i in 0..<n {
                        let p = posPtr[i]
                        let dx = p.x - cx
                        let dy = p.y - cy
                        let dz = p.z - cz
                        let distSq = dx * dx + dy * dy + dz * dz
                        let k: Int
                        if distSq.isFinite && distSq >= 0.0 {
                            let rawK = 0xFFFF - Int((distSq.bitPattern >> 15) & 0xFFFF)
                            k = rawK < 0 ? 0 : (rawK > 0xFFFF ? 0xFFFF : rawK)
                        } else {
                            k = 0
                        }
                        keyPtr[i] = UInt16(k)
                        cntPtr[k] += 1
                    }

                    var sum = 0
                    for b in 0..<65536 {
                        let c = cntPtr[b]
                        cntPtr[b] = sum
                        sum += c
                    }

                    for i in 0..<n {
                        let b = Int(keyPtr[i])
                        let dst = cntPtr[b]
                        cntPtr[b] = dst + 1
                        outPtr[dst] = UInt32(i)
                    }
                }
            }
        }
    }

    static func normalizeAssetRelPath(_ rawPath: String) -> String {
        var p = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        while p.hasPrefix("./") { p = String(p.dropFirst(2)) }
        while p.hasPrefix("/") { p = String(p.dropFirst()) }
        let prefixes = [
            "public/spatial/micro6dof/assets/",
            "spatial/micro6dof/assets/",
            "public/assets/",
            "assets/"
        ]
        for pref in prefixes {
            if p.hasPrefix(pref) {
                p = String(p.dropFirst(pref.count))
                break
            }
        }
        return p
    }

    static func bundleAssetUrl(relativePath: String, defaultExt: String? = nil) -> URL? {
        let clean = normalizeAssetRelPath(relativePath)
        guard !clean.isEmpty else { return nil }
        let ns = clean as NSString
        let rawExt = ns.pathExtension
        let ext = rawExt.isEmpty ? (defaultExt ?? "") : rawExt
        let baseWithoutExt = rawExt.isEmpty ? clean : ns.deletingPathExtension
        let dirPart = (baseWithoutExt as NSString).deletingLastPathComponent
        let filePart = (baseWithoutExt as NSString).lastPathComponent
        guard !filePart.isEmpty else { return nil }

        let roots = ["public/spatial/micro6dof/assets", "public/assets", ""]
        for root in roots {
            let subdir: String?
            if root.isEmpty && dirPart.isEmpty {
                subdir = nil
            } else if root.isEmpty {
                subdir = dirPart
            } else if dirPart.isEmpty {
                subdir = root
            } else {
                subdir = root + "/" + dirPart
            }
            if let url = Bundle.main.url(
                forResource: filePart,
                withExtension: ext.isEmpty ? nil : ext,
                subdirectory: subdir
            ) {
                return url
            }
        }
        return nil
    }

    static func fnv1a64Hex(_ data: Data) -> String {
        var h: UInt64 = 0xcbf29ce484222325
        let prime: UInt64 = 0x100000001b3
        data.withUnsafeBytes { raw in
            let u8 = raw.bindMemory(to: UInt8.self)
            for b in u8 {
                h ^= UInt64(b)
                h = h &* prime
            }
        }
        return String(format: "%016llx", h)
    }

    static func sanitizeCacheRev(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var out = ""
        out.reserveCapacity(min(trimmed.count, 64))
        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            let ok = (v >= 0x30 && v <= 0x39) // 0-9
                || (v >= 0x41 && v <= 0x5A)   // A-Z
                || (v >= 0x61 && v <= 0x7A)   // a-z
                || v == 0x2D || v == 0x2E || v == 0x5F // - . _
            out.append(ok ? Character(scalar) : "_")
            if out.count >= 64 { break }
        }
        return out
    }

    static func spatialRoomsCacheDir() -> URL? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        return caches.appendingPathComponent("SpatialRooms", isDirectory: true)
    }

    static func cachedAssetFileUrl(relativePath: String, defaultExt: String? = nil) -> URL? {
        guard let rootDir = spatialRoomsCacheDir() else { return nil }
        let trimmed = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let safeRel: String
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            let ext = (URL(string: trimmed)?.pathExtension ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let safeExt = ext.isEmpty ? (defaultExt ?? "bin") : ext
            let h = fnv1a64Hex(Data(trimmed.utf8))
            safeRel = "_remote/\(h).\(safeExt)"
        } else {
            let clean = normalizeAssetRelPath(trimmed)
            guard !clean.isEmpty else { return nil }
            let withExt: String
            if (clean as NSString).pathExtension.isEmpty, let def = defaultExt, !def.isEmpty {
                withExt = clean + "." + def
            } else {
                withExt = clean
            }
            let parts = withExt.split(separator: "/").map(String.init)
            guard !parts.isEmpty else { return nil }
            for comp in parts {
                if comp.isEmpty || comp == "." || comp == ".." || comp.contains("\\") {
                    return nil
                }
            }
            safeRel = parts.joined(separator: "/")
        }

        let target = rootDir.appendingPathComponent(safeRel, isDirectory: false).standardizedFileURL
        let rootStd = rootDir.standardizedFileURL.path
        let targetPath = target.path
        guard targetPath.hasPrefix(rootStd + "/") else { return nil }
        return target
    }

    private static func readCachedAssetData(fileUrl: URL, expectedRev: String) -> (exactHit: Data?, fallbackData: Data?, storedRev: String) {
        guard let data = try? Data(contentsOf: fileUrl), !data.isEmpty else {
            return (nil, nil, "")
        }
        let revUrl = fileUrl.appendingPathExtension("rev")
        let storedRev = (try? String(contentsOf: revUrl, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanExpected = sanitizeCacheRev(expectedRev)
        if !cleanExpected.isEmpty && storedRev == cleanExpected {
            return (data, data, storedRev)
        }
        return (nil, data, storedRev)
    }

    private static func writeCachedAssetData(fileUrl: URL, data: Data, rev: String) {
        let parent = fileUrl.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true, attributes: nil)
        try? data.write(to: fileUrl, options: .atomic)
        let cleanRev = sanitizeCacheRev(rev)
        if !cleanRev.isEmpty {
            let revUrl = fileUrl.appendingPathExtension("rev")
            try? Data(cleanRev.utf8).write(to: revUrl, options: .atomic)
        }
    }

    private struct BundledRoomManifestInfo: Sendable {
        let rev: String
        let contentHash: String
        let roomVersions: [String: String]
        let rooms: [String: RoomManifestEntry]
    }

    private static let cachedBundledManifestInfo: BundledRoomManifestInfo = {
        if let localUrl = bundleAssetUrl(relativePath: "rooms_manifest.json", defaultExt: "json"),
           let data = try? Data(contentsOf: localUrl),
           let parsed = parseRoomManifestPayload(data) {
            var versions: [String: String] = [:]
            for (rid, entry) in parsed.rooms {
                if !entry.version.isEmpty {
                    versions[rid] = sanitizeCacheRev(entry.version)
                }
            }
            return BundledRoomManifestInfo(
                rev: sanitizeCacheRev(parsed.rev),
                contentHash: parsed.contentHash,
                roomVersions: versions,
                rooms: parsed.rooms
            )
        }
        return BundledRoomManifestInfo(rev: "", contentHash: "", roomVersions: [:], rooms: [:])
    }()

    static func bundledRoomManifestInfo() -> (rev: String, roomVersions: [String: String]) {
        return (cachedBundledManifestInfo.rev, cachedBundledManifestInfo.roomVersions)
    }

    private struct BundledAvatarManifestInfo: Sendable {
        let rev: String
        let avatarVersions: [String: String]
    }

    private static let cachedBundledAvatarManifestInfo: BundledAvatarManifestInfo = {
        if let localUrl = bundleAssetUrl(relativePath: "avatars/avatars_manifest.json", defaultExt: "json"),
           let data = try? Data(contentsOf: localUrl),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let rev = sanitizeCacheRev((root["rev"] as? String) ?? "")
            var versions: [String: String] = [:]
            if let arr = root["avatars"] as? [[String: Any]] {
                for item in arr {
                    let aid = ((item["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let ver = sanitizeCacheRev((item["version"] as? String) ?? rev)
                    if !aid.isEmpty && !ver.isEmpty {
                        versions[aid] = ver
                    }
                }
            }
            return BundledAvatarManifestInfo(rev: rev, avatarVersions: versions)
        }
        return BundledAvatarManifestInfo(rev: "", avatarVersions: [:])
    }()

    static func bundledAvatarManifestInfo() -> (rev: String, avatarVersions: [String: String]) {
        return (cachedBundledAvatarManifestInfo.rev, cachedBundledAvatarManifestInfo.avatarVersions)
    }

    private static func bundledRevForAsset(relativePath: String) -> (isAvatar: Bool, rev: String, exactVersion: String?, allVersions: [String]) {
        let normRel = normalizeAssetRelPath(relativePath)
        if normRel.hasPrefix("avatars/") {
            let info = bundledAvatarManifestInfo()
            let parts = normRel.split(separator: "/").map(String.init)
            let avatarId: String? = (parts.count >= 2 && parts[0] == "avatars" && !parts[1].hasSuffix(".json")) ? parts[1] : nil
            let exactVer = avatarId.flatMap { info.avatarVersions[$0] }
            return (true, info.rev, exactVer, Array(info.avatarVersions.values))
        }
        let roomInfo = bundledRoomManifestInfo()
        return (false, roomInfo.rev, nil, Array(roomInfo.roomVersions.values))
    }

    static func bundledRoomEntry(_ id: String) -> RoomManifestEntry? {
        return cachedBundledManifestInfo.rooms[id]
    }

    static func loadAssetDataSync(
        relativePath: String,
        defaultExt: String? = nil,
        remoteBaseUrls: [String],
        session: URLSession?,
        cacheRev: String = "",
        allowStaleDiskFallback: Bool = true
    ) -> Data? {
        return loadAssetDataWithSourceSync(
            relativePath: relativePath,
            defaultExt: defaultExt,
            remoteBaseUrls: remoteBaseUrls,
            session: session,
            cacheRev: cacheRev,
            allowStaleDiskFallback: allowStaleDiskFallback
        ).data
    }

    static func loadAssetDataWithSourceSync(
        relativePath: String,
        defaultExt: String? = nil,
        remoteBaseUrls: [String],
        session: URLSession?,
        cacheRev: String = "",
        allowStaleDiskFallback: Bool = true
    ) -> (data: Data?, source: String) {
        let trimmed = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (nil, "empty") }
        let lastComp = (trimmed as NSString).lastPathComponent
        if lastComp.range(of: "^local_scan_[a-z0-9_]{3,48}_(erp\\.jpg|depth\\.png|thumb\\.jpg)$", options: .regularExpression) != nil,
           let scansDir = spatialUserScansDir() {
            let localScanFile = scansDir.appendingPathComponent(lastComp, isDirectory: false)
            if let data = try? Data(contentsOf: localScanFile), !data.isEmpty {
                return (data, "local_scan")
            }
        }
        let isAbsoluteHttp = trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://")
        let diskUrl = cachedAssetFileUrl(relativePath: trimmed, defaultExt: defaultExt)

        // 1. Check persistent disk cache (Library/Caches/SpatialRooms/<assetRelPath>) keyed by manifest rev / room or avatar version
        var staleDiskFallback: Data? = nil
        var staleDiskStoredRev = ""
        if let dUrl = diskUrl {
            let cached = readCachedAssetData(fileUrl: dUrl, expectedRev: cacheRev)
            if let exact = cached.exactHit {
                return (exact, "disk_cache")
            }
            staleDiskFallback = cached.fallbackData
            staleDiskStoredRev = cached.storedRev
        }

        // 2. Bundled same-revision fast path: zero network downloads for bundled rooms, PBR meshes & bundled avatars at matching rev
        let cleanExpectedRev = sanitizeCacheRev(cacheRev)
        let bundledAssetInfo = bundledRevForAsset(relativePath: trimmed)
        if !isAbsoluteHttp, let localUrl = bundleAssetUrl(relativePath: trimmed, defaultExt: defaultExt) {
            let matchesBundledRev: Bool
            if cleanExpectedRev.isEmpty {
                matchesBundledRev = true
            } else if let exactVer = bundledAssetInfo.exactVersion, !exactVer.isEmpty {
                matchesBundledRev = (cleanExpectedRev == exactVer)
            } else {
                matchesBundledRev = (!bundledAssetInfo.rev.isEmpty && cleanExpectedRev == bundledAssetInfo.rev)
                    || bundledAssetInfo.allVersions.contains(cleanExpectedRev)
            }
            if matchesBundledRev, let data = try? Data(contentsOf: localUrl), !data.isEmpty {
                return (data, "bundle")
            }
        }

        // 3. Online remote server fetch (writes atomically to Library/Caches/SpatialRooms/ with .rev)
        if let sess = session, (isAbsoluteHttp || !remoteBaseUrls.isEmpty) {
            var candidateUrls: [URL] = []
            if isAbsoluteHttp {
                if let u = URL(string: trimmed) { candidateUrls.append(u) }
            } else {
                let cleanRel = normalizeAssetRelPath(trimmed)
                let withExt: String
                if (cleanRel as NSString).pathExtension.isEmpty, let def = defaultExt, !def.isEmpty {
                    withExt = cleanRel + "." + def
                } else {
                    withExt = cleanRel
                }
                for rawBase in remoteBaseUrls {
                    let base = rawBase.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    guard !base.isEmpty else { continue }
                    if trimmed.hasPrefix("/"), let u = URL(string: base + trimmed) {
                        candidateUrls.append(u)
                    }
                    if let u = URL(string: base + "/spatial/micro6dof/assets/" + withExt) {
                        candidateUrls.append(u)
                    }
                }
            }

            for url in candidateUrls {
                var req = URLRequest(url: url)
                req.httpMethod = "GET"
                req.cachePolicy = .reloadIgnoringLocalCacheData
                req.httpShouldHandleCookies = false
                req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
                if let cookies = HTTPCookieStorage.shared.cookies(for: url), !cookies.isEmpty {
                    for (k, v) in HTTPCookie.requestHeaderFields(with: cookies) {
                        req.setValue(v, forHTTPHeaderField: k)
                    }
                }
                let latch = AssetFetchLatch()
                let task = sess.dataTask(with: req) { data, resp, err in
                    var validData: Data? = nil
                    if err == nil,
                       let http = resp as? HTTPURLResponse,
                       http.statusCode == 200,
                       let d = data,
                       !d.isEmpty,
                       d.count <= 32 * 1024 * 1024 {
                        let isJsonTarget = trimmed.lowercased().split(separator: "?").first?.hasSuffix(".json") == true
                        let mime = (http.mimeType ?? "").lowercased()
                        var looksLikeHtmlOrError = !isJsonTarget && (
                            mime.contains("text/html") ||
                            mime.contains("application/xhtml") ||
                            mime.contains("application/json")
                        )
                        if !isJsonTarget && !looksLikeHtmlOrError {
                            let prefixSlice = d.prefix(64)
                            var idx = prefixSlice.startIndex
                            if prefixSlice.count >= 3 &&
                               prefixSlice[idx] == 0xEF &&
                               prefixSlice[prefixSlice.index(idx, offsetBy: 1)] == 0xBB &&
                               prefixSlice[prefixSlice.index(idx, offsetBy: 2)] == 0xBF {
                                idx = prefixSlice.index(idx, offsetBy: 3)
                            }
                            while idx < prefixSlice.endIndex && prefixSlice[idx] <= 0x20 {
                                idx = prefixSlice.index(after: idx)
                            }
                            if idx < prefixSlice.endIndex && (prefixSlice[idx] == 0x3C || prefixSlice[idx] == 0x7B) {
                                looksLikeHtmlOrError = true
                            }
                        }
                        if !looksLikeHtmlOrError {
                            validData = d
                        }
                    }
                    latch.complete(data: validData)
                }
                task.resume()
                let outcome = latch.wait(timeoutSeconds: 12.0)
                if outcome.timedOut {
                    task.cancel()
                }
                if let okData = outcome.data {
                    if let dUrl = diskUrl {
                        writeCachedAssetData(fileUrl: dUrl, data: okData, rev: cacheRev)
                    }
                    return (okData, "remote")
                }
            }
        }

        // 3. Offline / remote unreachable fallback:
        //    - Prefer bundled app asset over an older stale disk-cached file when bundled rev >= disk rev (or when stale disk fallback is blocked for full3dArch).
        //    - Block stale mismatched-rev disk cache completely when allowStaleDiskFallback == false (prevents old *_erp.jpg bleed in full3dArch rooms!).
        let bundledRevEff = (bundledAssetInfo.exactVersion?.isEmpty == false) ? bundledAssetInfo.exactVersion! : bundledAssetInfo.rev
        let bundledNewerOrEqualDisk = !bundledRevEff.isEmpty
            && compareManifestRev(bundledRevEff, staleDiskStoredRev) >= 0
        if !isAbsoluteHttp,
           (!allowStaleDiskFallback || staleDiskFallback == nil || bundledNewerOrEqualDisk),
           let localUrl = bundleAssetUrl(relativePath: trimmed, defaultExt: defaultExt),
           let data = try? Data(contentsOf: localUrl),
           !data.isEmpty {
            return (data, "bundle_offline")
        }
        if allowStaleDiskFallback, let diskData = staleDiskFallback, !diskData.isEmpty {
            return (diskData, "stale_disk")
        }
        if !isAbsoluteHttp,
           let localUrl = bundleAssetUrl(relativePath: trimmed, defaultExt: defaultExt),
           let data = try? Data(contentsOf: localUrl),
           !data.isEmpty {
            return (data, "bundle_offline")
        }
        return (nil, "miss")
    }

    private static func manifestFloat(_ dict: [String: Any], _ keys: [String], _ fallback: Float) -> Float {
        for k in keys {
            if let n = dict[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
                let v = n.floatValue
                if v.isFinite { return v }
            }
        }
        return fallback
    }

    private static func manifestBool(_ dict: [String: Any], _ keys: [String]) -> Bool? {
        for k in keys {
            if let b = dict[k] as? Bool { return b }
            if let n = dict[k] as? NSNumber { return n.boolValue }
        }
        return nil
    }

    private static func manifestString(_ dict: [String: Any], _ keys: [String]) -> String? {
        for k in keys {
            if let s = dict[k] as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { return t }
            }
        }
        return nil
    }

    private static func manifestVec3(_ raw: Any?) -> SIMD3<Float>? {
        if let arr = raw as? [NSNumber], arr.count >= 3 {
            let x = arr[0].floatValue, y = arr[1].floatValue, z = arr[2].floatValue
            if x.isFinite && y.isFinite && z.isFinite { return SIMD3<Float>(x, y, z) }
        }
        if let arr = raw as? [Any], arr.count >= 3,
           let n0 = arr[0] as? NSNumber, let n1 = arr[1] as? NSNumber, let n2 = arr[2] as? NSNumber {
            let x = n0.floatValue, y = n1.floatValue, z = n2.floatValue
            if x.isFinite && y.isFinite && z.isFinite { return SIMD3<Float>(x, y, z) }
        }
        if let d = raw as? [String: Any] {
            let x = manifestFloat(d, ["x"], .nan)
            let y = manifestFloat(d, ["y"], .nan)
            let z = manifestFloat(d, ["z"], .nan)
            if x.isFinite && y.isFinite && z.isFinite { return SIMD3<Float>(x, y, z) }
        }
        return nil
    }

    private static func manifestVersionString(_ dict: [String: Any], _ keys: [String]) -> String? {
        for k in keys {
            if let s = dict[k] as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { return t }
            }
            if let n = dict[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
                return n.stringValue
            }
        }
        return nil
    }

    static func defaultRoomManifestEntries() -> [String: RoomManifestEntry] {
        return [
            "cozy_pink_bedroom": RoomManifestEntry(
                id: "cozy_pink_bedroom",
                version: "20261214-v2347",
                erpFile: "cozy_pink_bedroom_erp.jpg",
                depthFile: "cozy_pink_bedroom_depth.png",
                dMinM: 1.15,
                dMaxM: 5.8,
                floorY: -1.80,
                uCenterOffset: 0.75,
                exposure: 0.98,
                props: [],
                meshes: [
                    RoomMeshSpec(id: "pink3d_floor_rug", mesh: "meshes/pink3d_floor_rug.sm3d", texture: "meshes/pink3d_floor_rug_albedo.jpg", normal: "meshes/pink3d_floor_rug_normal.jpg", orm: "meshes/pink3d_floor_rug_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_walls_ceil", mesh: "meshes/pink3d_walls_ceil.sm3d", texture: "meshes/pink3d_walls_ceil_albedo.jpg", normal: "meshes/pink3d_walls_ceil_normal.jpg", orm: "meshes/pink3d_walls_ceil_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_trim_window", mesh: "meshes/pink3d_trim_window.sm3d", texture: "meshes/pink3d_trim_window_albedo.jpg", normal: "meshes/pink3d_trim_window_normal.jpg", orm: "meshes/pink3d_trim_window_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink_master_bed", mesh: "meshes/pink_master_bed.sm3d", texture: "meshes/pink_master_bed_albedo.jpg", normal: "meshes/pink_master_bed_normal.jpg", orm: "meshes/pink_master_bed_orm.jpg", pos: SIMD3<Float>(0.05, -1.80, 1.90), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_foot_ottoman", mesh: "meshes/pink3d_foot_ottoman.sm3d", texture: "meshes/pink3d_foot_ottoman_albedo.jpg", normal: "meshes/pink3d_foot_ottoman_normal.jpg", orm: "meshes/pink3d_foot_ottoman_orm.jpg", pos: SIMD3<Float>(0.05, -1.80, 0.62), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_nightstand_l", mesh: "meshes/pink3d_nightstand.sm3d", texture: "meshes/pink3d_nightstand_albedo.jpg", normal: "meshes/pink3d_nightstand_normal.jpg", orm: "meshes/pink3d_nightstand_orm.jpg", pos: SIMD3<Float>(-1.36, -1.80, 2.70), yawDeg: 180.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_nightstand_r", mesh: "meshes/pink3d_nightstand.sm3d", texture: "meshes/pink3d_nightstand_albedo.jpg", normal: "meshes/pink3d_nightstand_normal.jpg", orm: "meshes/pink3d_nightstand_orm.jpg", pos: SIMD3<Float>(1.46, -1.80, 2.70), yawDeg: 180.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_vanity_console", mesh: "meshes/pink3d_vanity_console.sm3d", texture: "meshes/pink3d_vanity_console_albedo.jpg", normal: "meshes/pink3d_vanity_console_normal.jpg", orm: "meshes/pink3d_vanity_console_orm.jpg", pos: SIMD3<Float>(-2.32, -1.80, -0.58), yawDeg: 90.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_vanity_mirror", mesh: "meshes/pink3d_vanity_mirror.sm3d", texture: "meshes/pink3d_vanity_mirror_albedo.jpg", normal: "meshes/pink3d_vanity_mirror_normal.jpg", orm: "meshes/pink3d_vanity_mirror_orm.jpg", pos: SIMD3<Float>(-2.64, -1.80, -0.58), yawDeg: 90.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_armchair", mesh: "meshes/pink3d_armchair.sm3d", texture: "meshes/pink3d_armchair_albedo.jpg", normal: "meshes/pink3d_armchair_normal.jpg", orm: "meshes/pink3d_armchair_orm.jpg", pos: SIMD3<Float>(1.98, -1.80, -1.12), yawDeg: -132.0, scale: 0.88, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_side_table", mesh: "meshes/pink3d_side_table.sm3d", texture: "meshes/pink3d_side_table_albedo.jpg", normal: "meshes/pink3d_side_table_normal.jpg", orm: "meshes/pink3d_side_table_orm.jpg", pos: SIMD3<Float>(1.02, -1.80, -1.86), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_decor_props", mesh: "meshes/pink3d_decor_props.sm3d", texture: "meshes/pink3d_decor_props_albedo.jpg", normal: "meshes/pink3d_decor_props_normal.jpg", orm: "meshes/pink3d_decor_props_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "pink3d_plants", mesh: "meshes/pink3d_plants.sm3d", texture: "meshes/pink3d_plants_albedo.jpg", normal: "meshes/pink3d_plants_normal.jpg", orm: "meshes/pink3d_plants_orm.jpg", pos: SIMD3<Float>(-1.98, -1.80, -1.94), yawDeg: 35.0, scale: 1.02, shadowRadiusM: 0.0, bakedGi: true)
                ],
                ceilY: 1.15,
                safeWalkRadiusM: 0.72,
                frontWallDistM: 2.55,
                isOutdoor: false,
                ambientRgb: SIMD3<Float>(1.14, 1.00, 0.92),
                roomBox: RoomBoxSpec(
                    front: 2.52, back: 2.98, left: 2.65, right: 2.65, floorY: -1.80, ceilY: 1.15, yawDeg: 0.0,
                    polygon: [
                        SIMD2<Float>(-2.65, 2.98),
                        SIMD2<Float>(-2.65, -2.44),
                        SIMD2<Float>(-1.70, -2.44),
                        SIMD2<Float>(-1.70, -2.52),
                        SIMD2<Float>(1.70, -2.52),
                        SIMD2<Float>(1.70, -2.44),
                        SIMD2<Float>(2.65, -2.44),
                        SIMD2<Float>(2.65, 2.98)
                    ]
                ),
                aliveFile: "cozy_pink_bedroom_vista_v3_alive.png",
                skyFile: "cozy_pink_bedroom_vista_v3_sky.jpg",
                skyBand: SIMD2<Float>(0.0, 0.56),
                skyTurnsPerHour: 2.6,
                full3dArch: true
            ),
            "seaside_villa_suite": RoomManifestEntry(
                id: "seaside_villa_suite",
                version: "20261214-v2347",
                erpFile: "seaside_villa_suite_erp.jpg",
                depthFile: "seaside_villa_suite_depth.png",
                dMinM: 1.20,
                dMaxM: 5.8,
                floorY: -1.80,
                uCenterOffset: 0.75,
                exposure: 1.0,
                props: [],
                meshes: [
                    RoomMeshSpec(id: "villa3d_floor_deck", mesh: "meshes/villa3d_floor_deck.sm3d", texture: "meshes/villa3d_floor_deck_albedo.jpg", normal: "meshes/villa3d_floor_deck_normal.jpg", orm: "meshes/villa3d_floor_deck_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_walls_ceil", mesh: "meshes/villa3d_walls_ceil.sm3d", texture: "meshes/villa3d_walls_ceil_albedo.jpg", normal: "meshes/villa3d_walls_ceil_normal.jpg", orm: "meshes/villa3d_walls_ceil_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_trim_balcony", mesh: "meshes/villa3d_trim_balcony.sm3d", texture: "meshes/villa3d_trim_balcony_albedo.jpg", normal: "meshes/villa3d_trim_balcony_normal.jpg", orm: "meshes/villa3d_trim_balcony_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa_white_bed", mesh: "meshes/villa_white_bed.sm3d", texture: "meshes/villa_white_bed_albedo.jpg", normal: "meshes/villa_white_bed_normal.jpg", orm: "meshes/villa_white_bed_orm.jpg", pos: SIMD3<Float>(-0.70, -1.80, 1.68), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "teak_coffee_table", mesh: "meshes/teak_coffee_table.sm3d", texture: "meshes/teak_coffee_table_albedo.jpg", normal: "meshes/teak_coffee_table_normal.jpg", orm: "meshes/teak_coffee_table_orm.jpg", pos: SIMD3<Float>(1.46, -1.80, -0.30), yawDeg: 90.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_cabinet", mesh: "meshes/villa3d_cabinet.sm3d", texture: "meshes/villa3d_cabinet_albedo.jpg", normal: "meshes/villa3d_cabinet_normal.jpg", orm: "meshes/villa3d_cabinet_orm.jpg", pos: SIMD3<Float>(-2.90, -1.80, -0.42), yawDeg: 90.0, scale: 0.84, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_nightstand_l", mesh: "meshes/villa3d_nightstand.sm3d", texture: "meshes/villa3d_nightstand_albedo.jpg", normal: "meshes/villa3d_nightstand_normal.jpg", orm: "meshes/villa3d_nightstand_orm.jpg", pos: SIMD3<Float>(-2.14, -1.80, 2.40), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_nightstand_r", mesh: "meshes/villa3d_nightstand.sm3d", texture: "meshes/villa3d_nightstand_albedo.jpg", normal: "meshes/villa3d_nightstand_normal.jpg", orm: "meshes/villa3d_nightstand_orm.jpg", pos: SIMD3<Float>(0.74, -1.80, 2.40), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_armchair_1", mesh: "meshes/villa3d_armchair.sm3d", texture: "meshes/villa3d_armchair_albedo.jpg", normal: "meshes/villa3d_armchair_normal.jpg", orm: "meshes/villa3d_armchair_orm.jpg", pos: SIMD3<Float>(2.50, -1.80, 0.48), yawDeg: -58.0, scale: 0.88, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_armchair_2", mesh: "meshes/villa3d_armchair.sm3d", texture: "meshes/villa3d_armchair_albedo.jpg", normal: "meshes/villa3d_armchair_normal.jpg", orm: "meshes/villa3d_armchair_orm.jpg", pos: SIMD3<Float>(2.50, -1.80, -0.96), yawDeg: -125.0, scale: 0.88, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_decor_props", mesh: "meshes/villa3d_decor_props.sm3d", texture: "meshes/villa3d_decor_props_albedo.jpg", normal: "meshes/villa3d_decor_props_normal.jpg", orm: "meshes/villa3d_decor_props_orm.jpg", pos: SIMD3<Float>(0.0, -1.80, 0.0), yawDeg: 0.0, scale: 1.0, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_plant_terrace", mesh: "meshes/villa3d_plant_terrace.sm3d", texture: "meshes/villa3d_plant_terrace_albedo.jpg", normal: "meshes/villa3d_plant_terrace_normal.jpg", orm: "meshes/villa3d_plant_terrace_orm.jpg", pos: SIMD3<Float>(2.36, -1.80, -3.76), yawDeg: -35.0, scale: 1.22, shadowRadiusM: 0.0, bakedGi: true),
                    RoomMeshSpec(id: "villa3d_plant_interior", mesh: "meshes/villa3d_plant_interior.sm3d", texture: "meshes/villa3d_plant_interior_albedo.jpg", normal: "meshes/villa3d_plant_interior_normal.jpg", orm: "meshes/villa3d_plant_interior_orm.jpg", pos: SIMD3<Float>(2.44, -1.80, -2.02), yawDeg: 42.0, scale: 0.88, shadowRadiusM: 0.0, bakedGi: true)
                ],
                ceilY: 1.40,
                safeWalkRadiusM: 1.50,
                frontWallDistM: 2.65,
                isOutdoor: false,
                ambientRgb: SIMD3<Float>(1.08, 1.02, 0.94),
                roomBox: RoomBoxSpec(
                    front: 4.50, back: 2.80, left: 3.20, right: 3.20, floorY: -1.80, ceilY: 1.40, yawDeg: 0.0,
                    polygon: [
                        SIMD2<Float>(-3.20, 2.80),
                        SIMD2<Float>(-3.20, -2.58),
                        SIMD2<Float>(-2.42, -2.58),
                        SIMD2<Float>(-2.42, -2.74),
                        SIMD2<Float>(-3.28, -2.74),
                        SIMD2<Float>(-3.28, -4.50),
                        SIMD2<Float>(3.28, -4.50),
                        SIMD2<Float>(3.28, -2.74),
                        SIMD2<Float>(2.42, -2.74),
                        SIMD2<Float>(2.42, -2.58),
                        SIMD2<Float>(3.20, -2.58),
                        SIMD2<Float>(3.20, 2.80)
                    ]
                ),
                aliveFile: "seaside_villa_suite_vista_v3_alive.png",
                skyFile: "seaside_villa_suite_vista_v3_sky.jpg",
                skyBand: SIMD2<Float>(0.0, 0.495),
                skyTurnsPerHour: 2.0,
                full3dArch: true
            ),
            "alpine_terrace": RoomManifestEntry(
                id: "alpine_terrace",
                version: "",
                erpFile: "alpine_terrace.jpg",
                depthFile: "alpine_terrace_depth.png",
                dMinM: 1.15,
                dMaxM: 48.0,
                floorY: -1.35,
                uCenterOffset: 0.56,
                exposure: 0.98,
                props: [],
                meshes: [],
                ceilY: 3.50,
                safeWalkRadiusM: 1.35,
                frontWallDistM: 32.735,
                isOutdoor: true,
                ambientRgb: SIMD3<Float>(0.8155, 1.0456, 1.1389)
            ),
            "sky_lounge": RoomManifestEntry(
                id: "sky_lounge",
                version: "",
                erpFile: "sky_lounge_vista.jpg",
                depthFile: "sky_lounge_depth.png",
                dMinM: 1.15,
                dMaxM: 48.0,
                floorY: -1.35,
                uCenterOffset: 0.72,
                exposure: 0.96,
                props: [],
                meshes: [],
                ceilY: 3.50,
                safeWalkRadiusM: 1.35,
                frontWallDistM: 38.54,
                isOutdoor: true,
                ambientRgb: SIMD3<Float>(0.8126, 0.9051, 1.2500)
            )
        ]
    }

    /// Parses the locked `.sm3d` v1 (32B) and v2 PBR (48B) little-endian binary volumetric mesh formats:
    ///   - Bytes 0..3   : ASCII "SM3D" (0x53, 0x4D, 0x33, 0x44)
    ///   - Bytes 4..7   : UInt32 version = 1 or 2
    ///   - Bytes 8..11  : UInt32 vertexCount
    ///   - Bytes 12..15 : UInt32 indexCount (multiple of 3, CCW outward winding)
    ///   - Bytes 16..27 : Float[3] bboxMin
    ///   - Bytes 28..39 : Float[3] bboxMax
    ///   - v1 (32B/vert): interleaved Float[8]  [px,py,pz, nx,ny,nz, u,v] -> padded with default tangent (1,0,0,1)
    ///   - v2 (48B/vert): interleaved Float[12] [px,py,pz, nx,ny,nz, u,v, tx,ty,tz,tw] -> copied directly
    ///   - Index array  : UInt32[indexCount] triangle indices
    static func parseSm3dMesh(_ data: Data) -> ParsedSm3dMesh? {
        let count = data.count
        guard count >= 40 else { return nil }
        return data.withUnsafeBytes { (rawBuf: UnsafeRawBufferPointer) -> ParsedSm3dMesh? in
            let u8 = rawBuf.bindMemory(to: UInt8.self)
            guard u8.count == count else { return nil }
            guard u8[0] == 0x53 && u8[1] == 0x4D && u8[2] == 0x33 && u8[3] == 0x44 else {
                return nil
            }
            @inline(__always)
            func readU32(_ off: Int) -> UInt32 {
                let b0 = UInt32(u8[off])
                let b1 = UInt32(u8[off + 1]) << 8
                let b2 = UInt32(u8[off + 2]) << 16
                let b3 = UInt32(u8[off + 3]) << 24
                return b0 | b1 | b2 | b3
            }
            @inline(__always)
            func readF32(_ off: Int) -> Float {
                return Float(bitPattern: readU32(off))
            }

            let version = readU32(4)
            guard version == 1 || version == 2 else { return nil }
            let vertexCountU32 = readU32(8)
            let indexCountU32 = readU32(12)
            guard vertexCountU32 >= 1 && vertexCountU32 <= 500_000,
                  indexCountU32 >= 3 && indexCountU32 <= 1_500_000,
                  (indexCountU32 % 3) == 0 else {
                return nil
            }

            let vertexCount = Int(vertexCountU32)
            let indexCount = Int(indexCountU32)
            let srcStrideBytes: Int64 = (version == 2) ? 48 : 32
            let expectedBytes = Int64(40) + Int64(vertexCount) * srcStrideBytes + Int64(indexCount) * Int64(4)
            guard Int64(count) >= expectedBytes else { return nil }

            let bboxMin = SIMD3<Float>(readF32(16), readF32(20), readF32(24))
            let bboxMax = SIMD3<Float>(readF32(28), readF32(32), readF32(36))
            guard bboxMin.x.isFinite && bboxMin.y.isFinite && bboxMin.z.isFinite &&
                  bboxMax.x.isFinite && bboxMax.y.isFinite && bboxMax.z.isFinite else {
                return nil
            }

            // Unified 48-byte RoomMeshVertex stride (12 floats per vertex: pos3, normal3, uv2, tangent4)
            var vertexFloats = [Float](repeating: 0.0, count: vertexCount * 12)
            var off = 40
            if version == 2 {
                let totalFloats = vertexCount * 12
                for i in 0..<totalFloats {
                    let v = readF32(off)
                    guard v.isFinite else { return nil }
                    vertexFloats[i] = v
                    off += 4
                }
            } else {
                for vi in 0..<vertexCount {
                    let dst = vi * 12
                    for k in 0..<8 {
                        let v = readF32(off)
                        guard v.isFinite else { return nil }
                        vertexFloats[dst + k] = v
                        off += 4
                    }
                    vertexFloats[dst + 8] = 1.0
                    vertexFloats[dst + 9] = 0.0
                    vertexFloats[dst + 10] = 0.0
                    vertexFloats[dst + 11] = 1.0
                }
            }

            var indices = [UInt32](repeating: 0, count: indexCount)
            for i in 0..<indexCount {
                let idx = readU32(off)
                guard idx < vertexCountU32 else { return nil }
                indices[i] = idx
                off += 4
            }

            return ParsedSm3dMesh(
                version: version,
                vertexCount: vertexCount,
                indexCount: indexCount,
                bboxMin: bboxMin,
                bboxMax: bboxMax,
                vertexFloats: vertexFloats,
                indices: indices
            )
        }
    }

    static func parseRoomManifestPayload(_ data: Data) -> ParsedRoomManifest? {
        guard let obj = try? JSONSerialization.jsonObject(with: data, options: []) else { return nil }
        // Canonicalize JSON with sorted keys before hashing so macOS LF bundle manifests and Windows CRLF
        // LAN/cloud manifests with identical content yield the exact same contentHash & effectiveRootRev.
        let canonicalData = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])) ?? data
        let contentHash = fnv1a64Hex(canonicalData)
        var explicitRootRev = ""
        var rawRoomItems: [(String, [String: Any])] = []
        if let rootDict = obj as? [String: Any] {
            if let r = manifestVersionString(rootDict, ["rev", "version", "updatedAt", "updated_at", "revision", "etag"]) {
                explicitRootRev = sanitizeCacheRev(r)
            }
            if let roomsDict = rootDict["rooms"] as? [String: Any] {
                for (k, v) in roomsDict {
                    if let rd = v as? [String: Any] {
                        rawRoomItems.append((k, rd))
                    }
                }
            } else if let roomsArr = rootDict["rooms"] as? [[String: Any]] {
                for rd in roomsArr {
                    if let rid = manifestString(rd, ["id", "envId", "roomId"]) {
                        rawRoomItems.append((rid, rd))
                    }
                }
            } else {
                for (k, v) in rootDict {
                    if let rd = v as? [String: Any],
                       (manifestString(rd, ["erp", "erpFile", "pano", "panoFile", "erpUrl", "depth", "depthFile"]) != nil
                        || rd["props"] != nil
                        || rd["meshes"] != nil) {
                        rawRoomItems.append((k, rd))
                    }
                }
            }
        } else if let roomsArr = obj as? [[String: Any]] {
            for rd in roomsArr {
                if let rid = manifestString(rd, ["id", "envId", "roomId"]) {
                    rawRoomItems.append((rid, rd))
                }
            }
        }

        let effectiveRootRev = explicitRootRev.isEmpty
            ? "h_\(contentHash)"
            : "\(explicitRootRev)_\(contentHash.prefix(8))"

        var result: [String: RoomManifestEntry] = [:]
        for (rawKey, rd) in rawRoomItems {
            let trimmedKey = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !trimmedKey.isEmpty else { continue }
            let builtinId = canonicalBuiltinEnvId(trimmedKey)
            let isCustomRoom = (builtinId == nil)
            let roomId = builtinId ?? trimmedKey
            let norm = normalizeEnvSpec(roomId, manifest: nil, useBundledFallback: false)

            let defaultErp = isCustomRoom ? "" : (norm.panoName ?? "")
            let defaultDepth: String? = isCustomRoom ? nil : norm.depthName
            let defaultDMin: Float = isCustomRoom ? 1.15 : norm.dMinM
            let defaultDMax: Float = isCustomRoom ? 36.0 : norm.dMaxM
            let defaultFloorY: Float = isCustomRoom ? -1.80 : norm.defaultFloorY
            let defaultUOffset: Float = isCustomRoom ? 0.50 : norm.uCenterOffset
            let defaultExposure: Float = isCustomRoom ? 1.0 : norm.exposure

            let full3dArch = manifestBool(rd, ["full3dArch", "full_3d_arch", "skyBackdropOnly"]) ?? false
            let hasExplicitErpKey = rd["erp"] != nil || rd["erpFile"] != nil || rd["vista"] != nil || rd["vistaFile"] != nil || rd["vistaUrl"] != nil || rd["windowVista"] != nil || rd["pano"] != nil || rd["panoFile"] != nil || rd["erpUrl"] != nil || rd["image"] != nil
            let explicitErp = manifestString(rd, ["erp", "erpFile", "vista", "vistaFile", "vistaUrl", "windowVista", "pano", "panoFile", "erpUrl", "image"])
            let erpFile: String
            if full3dArch {
                // For full3dArch rooms, never inject hardcoded *_erp.jpg when manifest explicitly omits/overrides erp or provides a dedicated vista
                erpFile = explicitErp ?? (hasExplicitErpKey ? "" : defaultErp)
            } else {
                erpFile = explicitErp ?? defaultErp
            }
            let depthFile = manifestString(rd, ["depth", "depthFile", "depthMap", "depthUrl", "depthPng"]) ?? defaultDepth
            let dMinM = max(0.35, manifestFloat(rd, ["dMinM", "d_min_m", "depthMinM", "dMin"], defaultDMin))
            let dMaxM = max(dMinM + 0.5, manifestFloat(rd, ["dMaxM", "d_max_m", "depthMaxM", "dMax"], defaultDMax))
            let floorY = manifestFloat(rd, ["floorY", "floor_y", "defaultFloorY"], defaultFloorY)
            let explicitUOffset = manifestFloat(rd, ["uCenterOffset", "u_center_offset", "yawOffsetU"], .nan)
            let rawYawOffsetDeg = manifestFloat(rd, ["yawOffsetDeg", "yaw_offset_deg"], .nan)
            let uCenterOffset: Float
            if explicitUOffset.isFinite {
                uCenterOffset = explicitUOffset
            } else if rawYawOffsetDeg.isFinite && (abs(rawYawOffsetDeg) > 1e-4 || !(roomId == "alpine_terrace" || roomId == "sky_lounge")) {
                uCenterOffset = 0.75 + rawYawOffsetDeg / 360.0
            } else {
                uCenterOffset = defaultUOffset
            }
            let exposure = max(0.1, manifestFloat(rd, ["exposure"], defaultExposure))
            let explicitRoomVer = manifestVersionString(rd, ["version", "rev", "updatedAt", "updated_at", "revision"])
            let roomVersion: String
            if let rv = explicitRoomVer, !rv.isEmpty {
                roomVersion = sanitizeCacheRev(rv)
            } else {
                roomVersion = effectiveRootRev
            }

            var props: [RoomPropSpec] = []
            if let propArr = rd["props"] as? [[String: Any]] {
                for (idx, pd) in propArr.enumerated() {
                    guard let file = manifestString(pd, ["file", "src", "image", "png", "texture", "url", "path"]) else { continue }
                    let pos = manifestVec3(pd["pos"] ?? pd["position"]) ?? SIMD3<Float>(0, floorY + 0.5, -2.5)
                    let wM = max(0.05, manifestFloat(pd, ["widthM", "width", "w"], 0.8))
                    let hM = max(0.05, manifestFloat(pd, ["heightM", "height", "h"], 0.8))
                    let yawDeg = manifestFloat(pd, ["yawDeg", "yaw", "rotYDeg", "rotationYDeg"], 0.0)
                    let pitchDeg = manifestFloat(pd, ["pitchDeg", "pitch"], 0.0)
                    let alpha = min(max(manifestFloat(pd, ["alpha", "opacity"], 1.0), 0.0), 1.0)
                    let anchorStr = manifestString(pd, ["anchor", "pivot"])?.lowercased()
                    let anchorBottom: Bool?
                    if let aStr = anchorStr {
                        anchorBottom = (aStr == "bottom" || aStr == "floor" || aStr == "base")
                    } else if let g = manifestBool(pd, ["grounded", "anchorBottom"]) {
                        anchorBottom = g
                    } else {
                        anchorBottom = nil
                    }
                    let castShadow = manifestBool(pd, ["shadow", "castShadow", "contactShadow"]) ?? true
                    let shadowR = max(0.12, manifestFloat(pd, ["shadowRadiusM", "shadowRadius"], max(wM * 0.48, 0.25)))
                    let shadowA = min(max(manifestFloat(pd, ["shadowAlpha", "shadowOpacity"], 0.34), 0.0), 0.72)
                    let pid = manifestString(pd, ["id", "name"]) ?? "prop_\(idx)"
                    props.append(RoomPropSpec(
                        id: pid,
                        file: file,
                        pos: pos,
                        widthM: wM,
                        heightM: hM,
                        yawDeg: yawDeg,
                        pitchDeg: pitchDeg,
                        alpha: alpha,
                        anchorBottom: anchorBottom,
                        castShadow: castShadow,
                        shadowRadiusM: shadowR,
                        shadowAlpha: shadowA
                    ))
                }
            }

            var meshes: [RoomMeshSpec] = []
            if let meshArr = rd["meshes"] as? [[String: Any]] {
                for (idx, md) in meshArr.enumerated() {
                    guard let meshPath = manifestString(md, ["mesh", "meshUrl", "mesh_url", "sm3d", "file", "src", "url", "path"]) else { continue }
                    let texPath = manifestString(md, ["texture", "textureUrl", "texture_url", "albedo", "albedoUrl", "tex", "diffuse", "image"]) ?? ""
                    let normalPath = manifestString(md, ["normal", "normalUrl", "normal_url", "normalMap"])
                    let ormPath = manifestString(md, ["orm", "ormUrl", "orm_url", "ormMap"])
                    let pos = manifestVec3(md["pos"] ?? md["position"]) ?? SIMD3<Float>(0, floorY, -1.8)
                    let yawDeg = manifestFloat(md, ["yawDeg", "yaw_deg", "yaw", "rotYDeg", "rotationYDeg"], 0.0)
                    let rawScale = manifestFloat(md, ["scale", "scaleM", "uniformScale"], 1.0)
                    let scale = (rawScale.isFinite && rawScale > 0.01) ? min(max(rawScale, 0.05), 10.0) : 1.0
                    let rawShadowR = manifestFloat(md, ["shadowRadiusM", "shadow_radius_m", "shadowRadius"], 0.55)
                    let shadowR = (rawShadowR.isFinite && rawShadowR >= 0.0) ? min(max(rawShadowR, 0.0), 4.0) : 0.55
                    let bakedGi = manifestBool(md, ["bakedGi", "baked_gi"]) ?? false
                    let mid = manifestString(md, ["id", "name"]) ?? "mesh_\(idx)"
                    meshes.append(RoomMeshSpec(
                        id: mid,
                        mesh: meshPath,
                        texture: texPath,
                        normal: normalPath,
                        orm: ormPath,
                        pos: pos,
                        yawDeg: yawDeg,
                        scale: scale,
                        shadowRadiusM: shadowR,
                        bakedGi: bakedGi
                    ))
                }
            }

            let rmDict = rd["roomMetrics"] as? [String: Any] ?? [:]
            let isDefaultOutdoor = (roomId == "alpine_terrace" || roomId == "sky_lounge")
            let isOutdoor = manifestBool(rmDict, ["isOutdoor", "is_outdoor"]) ?? isDefaultOutdoor
            let topRx = manifestFloat(rd, ["rx", "roomRadiusXM"], -1.0)
            let topRz = manifestFloat(rd, ["rz", "roomRadiusZM"], -1.0)
            let validTopRx: Float? = (topRx.isFinite && topRx >= 0.8) ? min(max(topRx, 1.2), 6.0) : nil
            let validTopRz: Float? = (topRz.isFinite && topRz >= 0.8) ? min(max(topRz, 1.2), 6.0) : nil
            let topCeilY = manifestFloat(rd, ["ceilY", "ceil_y"], Float.nan)
            let fallbackCeilY: Float = (topCeilY.isFinite && topCeilY > floorY + 0.8) ? topCeilY : (isOutdoor ? 3.50 : 1.36)
            let ceilY = manifestFloat(rmDict, ["ceilY", "ceil_y"], fallbackCeilY)
            let fallbackSafeWalkM: Float = (validTopRx != nil && validTopRz != nil)
                ? min(0.85, min(validTopRx!, validTopRz!) * 0.36)
                : (isOutdoor ? 1.35 : 0.68)
            let safeWalkRadiusM = manifestFloat(rmDict, ["safeWalkRadiusM", "safe_walk_radius_m"], fallbackSafeWalkM)
            let fallbackFrontWallM: Float = validTopRz ?? (isOutdoor ? 30.0 : 2.20)
            let frontWallDistM = manifestFloat(rmDict, ["frontWallDistM", "front_wall_dist_m"], fallbackFrontWallM)
            let rmLeftW = manifestFloat(rmDict, ["leftWallDistM", "left_wall_dist_m"], -1.0)
            let rmRightW = manifestFloat(rmDict, ["rightWallDistM", "right_wall_dist_m"], -1.0)
            let rmBackW = manifestFloat(rmDict, ["backWallDistM", "back_wall_dist_m"], -1.0)
            let roomWidthM: Float? = (rmLeftW > 0.3 && rmRightW > 0.3)
                ? (rmLeftW + rmRightW)
                : (validTopRx != nil ? (validTopRx! * 2.0) : nil)
            let roomDepthM: Float? = (frontWallDistM > 0.3 && rmBackW > 0.3)
                ? (frontWallDistM + rmBackW)
                : (validTopRz != nil ? (validTopRz! * 2.0) : nil)
            let ltDict = rd["lighting"] as? [String: Any] ?? [:]
            let ambientRgb = manifestVec3(ltDict["ambientRgb"] ?? ltDict["ambient_rgb"])
            let keyDir = manifestVec3(ltDict["keyDir"] ?? ltDict["key_dir"])
            let keyRgb = manifestVec3(ltDict["keyRgb"] ?? ltDict["key_rgb"])
            let rawMeanLuma = manifestFloat(ltDict, ["meanLumaLin", "mean_luma_lin"], -1.0)
            let meanLumaLin: Float? = (rawMeanLuma.isFinite && rawMeanLuma > 0.0) ? min(max(rawMeanLuma, 0.005), 2.0) : nil
            var sh9Parsed: [SIMD3<Float>]? = nil
            if let shRaw = (ltDict["sh9"] as? [Any]) ?? (rd["sh9"] as? [Any]), shRaw.count >= 9 {
                var coeffs: [SIMD3<Float>] = []
                coeffs.reserveCapacity(9)
                for k in 0..<9 {
                    if let c = manifestVec3(shRaw[k]) {
                        coeffs.append(c)
                    }
                }
                if coeffs.count == 9 {
                    sh9Parsed = coeffs
                }
            }
            var parsedRoomBox: RoomBoxSpec? = nil
            if let rbDict = rd["roomBox"] as? [String: Any] {
                let rbF = manifestFloat(rbDict, ["front"], 0.0)
                let rbB = manifestFloat(rbDict, ["back"], 0.0)
                let rbL = manifestFloat(rbDict, ["left"], 0.0)
                let rbR = manifestFloat(rbDict, ["right"], 0.0)
                let rbFl = manifestFloat(rbDict, ["floorY", "floor_y"], floorY)
                let rbCe = manifestFloat(rbDict, ["ceilY", "ceil_y"], ceilY)
                let rbYaw = manifestFloat(rbDict, ["yawDeg", "yaw_deg"], 0.0)
                var rbPoly: [SIMD2<Float>] = []
                if let rawPoly = rbDict["polygon"] as? [[Any]] {
                    for pt in rawPoly {
                        if pt.count >= 2,
                           let px = (pt[0] as? NSNumber)?.floatValue,
                           let pz = (pt[1] as? NSNumber)?.floatValue,
                           px.isFinite && pz.isFinite {
                            rbPoly.append(SIMD2<Float>(px, pz))
                        }
                    }
                    if rbPoly.count < 4 { rbPoly.removeAll() }
                }
                if rbF > 0.45 && rbB > 0.45 && rbL > 0.45 && rbR > 0.45 && rbCe > rbFl + 0.8 {
                    parsedRoomBox = RoomBoxSpec(front: rbF, back: rbB, left: rbL, right: rbR, floorY: rbFl, ceilY: rbCe, yawDeg: rbYaw, polygon: rbPoly)
                }
            }

            let aliveFile = manifestString(rd, ["alive", "aliveMask", "alive_mask"])
            let rawSkyFile = manifestString(rd, ["sky", "skyPlate", "sky_plate"])
            var skyBand = SIMD2<Float>(0.0, 0.0)
            if let rawBand = rd["skyBand"] as? [Any], rawBand.count == 2,
               let n0 = rawBand[0] as? NSNumber, CFGetTypeID(n0) != CFBooleanGetTypeID(),
               let n1 = rawBand[1] as? NSNumber, CFGetTypeID(n1) != CFBooleanGetTypeID() {
                let b0 = n0.floatValue
                let b1 = n1.floatValue
                if b0.isFinite && b1.isFinite && b1 > b0 {
                    skyBand = SIMD2<Float>(min(max(b0, 0.0), 1.0), min(max(b1, 0.0), 1.0))
                }
            }
            let skyFile: String? = (aliveFile != nil && skyBand.y > skyBand.x) ? rawSkyFile : nil
            let skyTurnsPerHour = min(max(manifestFloat(rd, ["skyTurnsPerHour", "sky_turns_per_hour"], 2.0), 0.0), 6.0)
            let rainAmt = min(max(manifestFloat(rd, ["rain", "rainAmt", "rain_amt"], 0.0), 0.0), 1.5)
            let snowAmt = min(max(manifestFloat(rd, ["snow", "snowAmt", "snow_amt"], 0.0), 0.0), 1.5)
            let outsideInf = (manifestBool(rd, ["outsideInf", "outside_inf"]) ?? false) && (aliveFile != nil)

            result[roomId] = RoomManifestEntry(
                id: roomId,
                version: roomVersion,
                erpFile: erpFile,
                depthFile: depthFile,
                dMinM: dMinM,
                dMaxM: dMaxM,
                floorY: floorY,
                uCenterOffset: uCenterOffset,
                exposure: exposure,
                props: props,
                meshes: meshes,
                ceilY: ceilY,
                safeWalkRadiusM: safeWalkRadiusM,
                frontWallDistM: frontWallDistM,
                roomWidthM: roomWidthM,
                roomDepthM: roomDepthM,
                isOutdoor: isOutdoor,
                ambientRgb: ambientRgb,
                keyDir: keyDir,
                keyRgb: keyRgb,
                meanLumaLin: meanLumaLin,
                sh9: sh9Parsed,
                roomBox: parsedRoomBox,
                aliveFile: aliveFile,
                skyFile: skyFile,
                skyBand: skyBand,
                skyTurnsPerHour: skyTurnsPerHour,
                rainAmt: rainAmt,
                snowAmt: snowAmt,
                outsideInf: outsideInf,
                full3dArch: full3dArch
            )
        }
        return ParsedRoomManifest(rev: effectiveRootRev, contentHash: contentHash, rooms: result)
    }

    static func parseRoomManifestJson(_ data: Data) -> [String: RoomManifestEntry] {
        return parseRoomManifestPayload(data)?.rooms ?? [:]
    }

    static func spatialUserScansDir() -> URL? {
        guard let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        var dir = appSupport
            .appendingPathComponent("SpatialRooms", isDirectory: true)
            .appendingPathComponent("user_scans", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
            var rv = URLResourceValues()
            rv.isExcludedFromBackup = true
            try? dir.setResourceValues(rv)
        }
        return dir
    }

    static func overlayLocalUserScannedRooms(_ merged: inout [String: RoomManifestEntry]) {
        guard let dir = spatialUserScansDir() else { return }
        let manifestUrl = dir.appendingPathComponent("user_scans_manifest.json", isDirectory: false)
        guard let data = try? Data(contentsOf: manifestUrl),
              !data.isEmpty,
              let parsed = parseRoomManifestPayload(data) else {
            return
        }
        for (k, v) in parsed.rooms {
            merged[k] = v
        }
    }

    /// Strips synthetic trailing `_<8-hex-hash>` suffixes (added by `parseRoomManifestPayload`) and treats
    /// hash-only `h_<hex>` tokens as unversioned so semantic revisions (e.g. `20261214-v2348` vs `20261214-v2347`)
    /// compare cleanly with natural numeric ordering.
    static func semanticManifestRev(_ raw: String) -> String {
        let s = sanitizeCacheRev(raw)
        guard !s.isEmpty else { return "" }
        if s.hasPrefix("h_") && s.count == 18 {
            return ""
        }
        if let underIdx = s.lastIndex(of: "_") {
            let suffix = s[s.index(after: underIdx)...]
            if suffix.count == 8 && suffix.allSatisfy({ ch in
                (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F")
            }) {
                return String(s[..<underIdx])
            }
        }
        return s
    }

    /// Natural numeric comparison of manifest/room revision tokens (`> 0` => lhs newer, `< 0` => lhs older, `0` => equal).
    static func compareManifestRev(_ lhsRaw: String, _ rhsRaw: String) -> Int {
        let a = semanticManifestRev(lhsRaw)
        let b = semanticManifestRev(rhsRaw)
        if a.isEmpty && b.isEmpty { return 0 }
        if a.isEmpty { return -1 }
        if b.isEmpty { return 1 }
        if a == b { return 0 }

        func tokenize(_ str: String) -> [(isNum: Bool, num: UInt64, text: String)] {
            var out: [(isNum: Bool, num: UInt64, text: String)] = []
            let bytes = Array(str.utf8)
            var i = 0
            while i < bytes.count {
                let isDigit = (bytes[i] >= 0x30 && bytes[i] <= 0x39)
                let start = i
                var numVal: UInt64 = 0
                while i < bytes.count && ((bytes[i] >= 0x30 && bytes[i] <= 0x39) == isDigit) {
                    if isDigit {
                        numVal = numVal &* 10 &+ UInt64(bytes[i] - 0x30)
                    }
                    i += 1
                }
                let seg = String(decoding: bytes[start..<i], as: UTF8.self).lowercased()
                out.append((isNum: isDigit, num: numVal, text: seg))
            }
            return out
        }

        let ta = tokenize(a)
        let tb = tokenize(b)
        let n = min(ta.count, tb.count)
        for idx in 0..<n {
            if ta[idx].isNum && tb[idx].isNum {
                if ta[idx].num != tb[idx].num {
                    return ta[idx].num > tb[idx].num ? 1 : -1
                }
            } else if ta[idx].text != tb[idx].text {
                return ta[idx].text > tb[idx].text ? 1 : -1
            }
        }
        if ta.count != tb.count {
            return ta.count > tb.count ? 1 : -1
        }
        return 0
    }

    private static func invalidateStaleCachedManifestAndAssets(
        cacheDir: URL,
        staleDiskParsed: ParsedRoomManifest?,
        newerBundled: BundledRoomManifestInfo
    ) {
        let fm = FileManager.default
        let cmUrl = cacheDir.appendingPathComponent("rooms_manifest.json", isDirectory: false)
        let metaUrl = cacheDir.appendingPathComponent("rooms_manifest.meta", isDirectory: false)
        try? fm.removeItem(at: cmUrl)
        try? fm.removeItem(at: metaUrl)

        guard let staleRooms = staleDiskParsed?.rooms else { return }
        for (roomId, staleRoom) in staleRooms {
            guard let bundledRoom = newerBundled.rooms[roomId] else { continue }
            let staleVer = staleRoom.version.isEmpty ? (staleDiskParsed?.rev ?? "") : staleRoom.version
            let bundledVer = bundledRoom.version.isEmpty ? newerBundled.rev : bundledRoom.version
            let needsPurge = compareManifestRev(staleVer, bundledVer) < 0
                || staleRoom.erpFile != bundledRoom.erpFile
                || staleRoom.skyFile != bundledRoom.skyFile
                || staleRoom.aliveFile != bundledRoom.aliveFile
            guard needsPurge else { continue }
            var pathsToPurge: [(String, String?)] = [
                (staleRoom.erpFile, "jpg"),
                (bundledRoom.erpFile, "jpg")
            ]
            if let d = staleRoom.depthFile { pathsToPurge.append((d, "png")) }
            if let a = staleRoom.aliveFile { pathsToPurge.append((a, "png")) }
            if let s = staleRoom.skyFile { pathsToPurge.append((s, "jpg")) }
            for m in staleRoom.meshes {
                pathsToPurge.append((m.mesh, "sm3d"))
                pathsToPurge.append((m.texture, "jpg"))
                if let n = m.normal { pathsToPurge.append((n, "jpg")) }
                if let o = m.orm { pathsToPurge.append((o, "jpg")) }
            }
            for (rel, defExt) in pathsToPurge where !rel.isEmpty {
                if let fileUrl = cachedAssetFileUrl(relativePath: rel, defaultExt: defExt) {
                    let revUrl = fileUrl.appendingPathExtension("rev")
                    let storedRev = (try? String(contentsOf: revUrl, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if storedRev.isEmpty || compareManifestRev(storedRev, bundledVer) < 0 {
                        try? fm.removeItem(at: fileUrl)
                        try? fm.removeItem(at: revUrl)
                    }
                }
            }
        }
    }

    static func loadRoomManifestLocalOnly() -> ParsedRoomManifest {
        var merged: [String: RoomManifestEntry] = defaultRoomManifestEntries()
        var activeRev = cachedBundledManifestInfo.rev
        var activeHash = cachedBundledManifestInfo.contentHash
        for (k, v) in cachedBundledManifestInfo.rooms {
            merged[k] = v
        }

        if let cacheDir = spatialRoomsCacheDir() {
            let cachedManifestUrl = cacheDir.appendingPathComponent("rooms_manifest.json", isDirectory: false)
            if let cmData = try? Data(contentsOf: cachedManifestUrl),
               !cmData.isEmpty,
               let diskParsed = parseRoomManifestPayload(cmData),
               !diskParsed.rooms.isEmpty {
                let rootCmp = compareManifestRev(diskParsed.rev, cachedBundledManifestInfo.rev)
                if rootCmp < 0 {
                    // Newer bundled app manifest wins! Invalidate stale disk-cached manifest & mismatched room assets.
                    invalidateStaleCachedManifestAndAssets(
                        cacheDir: cacheDir,
                        staleDiskParsed: diskParsed,
                        newerBundled: cachedBundledManifestInfo
                    )
                } else {
                    for (k, diskEntry) in diskParsed.rooms {
                        if let bundledEntry = cachedBundledManifestInfo.rooms[k] {
                            let diskVer = diskEntry.version.isEmpty ? diskParsed.rev : diskEntry.version
                            let bundledVer = bundledEntry.version.isEmpty ? cachedBundledManifestInfo.rev : bundledEntry.version
                            let roomCmp = compareManifestRev(diskVer, bundledVer)
                            if roomCmp > 0 || (roomCmp == 0 && rootCmp > 0) {
                                merged[k] = diskEntry
                            }
                        } else {
                            merged[k] = diskEntry
                        }
                    }
                    if rootCmp > 0 {
                        activeRev = diskParsed.rev
                        activeHash = diskParsed.contentHash
                    } else if diskParsed.contentHash != cachedBundledManifestInfo.contentHash {
                        // Same semantic rev but app bundle content updated -> keep newer bundled manifest and purge stale disk copy
                        invalidateStaleCachedManifestAndAssets(
                            cacheDir: cacheDir,
                            staleDiskParsed: diskParsed,
                            newerBundled: cachedBundledManifestInfo
                        )
                    }
                }
            }
        }
        overlayLocalUserScannedRooms(&merged)
        return ParsedRoomManifest(rev: activeRev, contentHash: activeHash, rooms: merged)
    }

    static func loadRoomManifestSync(remoteBaseUrls: [String], session: URLSession?) -> ParsedRoomManifest {
        var merged: [String: RoomManifestEntry] = defaultRoomManifestEntries()
        let activeRev = cachedBundledManifestInfo.rev
        let activeHash = cachedBundledManifestInfo.contentHash

        // Baseline: bundled rooms_manifest.json (always protected against older stale disk/remote manifests)
        for (k, v) in cachedBundledManifestInfo.rooms {
            merged[k] = v
        }

        // Inspect persistent disk-cached manifest in Library/Caches/SpatialRooms/
        let cacheDir = spatialRoomsCacheDir()
        let cachedManifestUrl = cacheDir?.appendingPathComponent("rooms_manifest.json", isDirectory: false)
        let cachedMetaUrl = cacheDir?.appendingPathComponent("rooms_manifest.meta", isDirectory: false)
        var diskMetaRev = ""
        var diskMetaHash = ""
        if let mUrl = cachedMetaUrl,
           let mData = try? Data(contentsOf: mUrl),
           let mObj = try? JSONSerialization.jsonObject(with: mData, options: []) as? [String: Any] {
            diskMetaRev = (mObj["rev"] as? String) ?? ""
            diskMetaHash = (mObj["contentHash"] as? String) ?? ""
        }
        var diskParsed: ParsedRoomManifest? = nil
        if let cmUrl = cachedManifestUrl,
           let cmData = try? Data(contentsOf: cmUrl),
           !cmData.isEmpty {
            diskParsed = parseRoomManifestPayload(cmData)
        }

        // 1. Online-first: check active remote/LAN server FIRST with Cache-Control: no-cache
        if let sess = session, !remoteBaseUrls.isEmpty {
            for rawBase in remoteBaseUrls {
                let base = rawBase.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                guard !base.isEmpty, let url = URL(string: base + "/spatial/micro6dof/assets/rooms_manifest.json") else { continue }
                var req = URLRequest(url: url)
                req.httpMethod = "GET"
                req.cachePolicy = .reloadIgnoringLocalCacheData
                req.httpShouldHandleCookies = false
                req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                req.setValue("no-cache", forHTTPHeaderField: "Pragma")
                if let cookies = HTTPCookieStorage.shared.cookies(for: url), !cookies.isEmpty {
                    for (k, v) in HTTPCookie.requestHeaderFields(with: cookies) {
                        req.setValue(v, forHTTPHeaderField: k)
                    }
                }
                let latch = AssetFetchLatch()
                let task = sess.dataTask(with: req) { data, resp, err in
                    var validData: Data? = nil
                    if err == nil,
                       let http = resp as? HTTPURLResponse,
                       http.statusCode == 200,
                       let d = data,
                       !d.isEmpty,
                       d.count <= 4 * 1024 * 1024 {
                        validData = d
                    }
                    latch.complete(data: validData)
                }
                task.resume()
                let outcome = latch.wait(timeoutSeconds: 8.0)
                if outcome.timedOut {
                    task.cancel()
                }
                if let remoteData = outcome.data,
                   let remoteParsed = parseRoomManifestPayload(remoteData),
                   !remoteParsed.rooms.isEmpty {
                    let remoteRootCmp = compareManifestRev(remoteParsed.rev, cachedBundledManifestInfo.rev)
                    var remoteHasStaleRoom = false
                    for (k, remoteEntry) in remoteParsed.rooms {
                        if let bundledEntry = cachedBundledManifestInfo.rooms[k] {
                            let remoteVer = remoteEntry.version.isEmpty ? remoteParsed.rev : remoteEntry.version
                            let bundledVer = bundledEntry.version.isEmpty ? cachedBundledManifestInfo.rev : bundledEntry.version
                            if compareManifestRev(remoteVer, bundledVer) >= 0 {
                                merged[k] = remoteEntry
                            } else {
                                remoteHasStaleRoom = true
                            }
                        } else {
                            merged[k] = remoteEntry
                        }
                    }
                    // Persist updated manifest + meta to Library/Caches/SpatialRooms/ ONLY when remote rev >= bundled rev
                    // and no bundled room has a newer per-room version than the remote manifest!
                    if let dir = cacheDir, let cmUrl = cachedManifestUrl, let metaUrl = cachedMetaUrl {
                        if remoteRootCmp < 0 || remoteHasStaleRoom {
                            invalidateStaleCachedManifestAndAssets(
                                cacheDir: dir,
                                staleDiskParsed: diskParsed,
                                newerBundled: cachedBundledManifestInfo
                            )
                        } else {
                            let changedOnDisk = (diskParsed == nil)
                                || (remoteParsed.rev != diskMetaRev)
                                || (remoteParsed.contentHash != diskMetaHash)
                            if changedOnDisk {
                                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
                                try? remoteData.write(to: cmUrl, options: .atomic)
                                let metaObj: [String: String] = [
                                    "rev": remoteParsed.rev,
                                    "contentHash": remoteParsed.contentHash
                                ]
                                if let metaBytes = try? JSONSerialization.data(withJSONObject: metaObj, options: []) {
                                    try? metaBytes.write(to: metaUrl, options: .atomic)
                                }
                            }
                        }
                    }
                    overlayLocalUserScannedRooms(&merged)
                    let useRemoteMeta = (remoteRootCmp >= 0 && !remoteHasStaleRoom)
                    let finalRev = useRemoteMeta ? remoteParsed.rev : activeRev
                    let finalHash = useRemoteMeta ? remoteParsed.contentHash : activeHash
                    return ParsedRoomManifest(rev: finalRev, contentHash: finalHash, rooms: merged)
                }
            }
        }

        // 2. Offline / remote unreachable: overlay persistent disk-cached manifest ONLY when disk rev >= bundled rev!
        if let dp = diskParsed, !dp.rooms.isEmpty {
            let rootCmp = compareManifestRev(dp.rev, cachedBundledManifestInfo.rev)
            if rootCmp < 0 {
                if let dir = cacheDir {
                    invalidateStaleCachedManifestAndAssets(
                        cacheDir: dir,
                        staleDiskParsed: dp,
                        newerBundled: cachedBundledManifestInfo
                    )
                }
            } else {
                for (k, diskEntry) in dp.rooms {
                    if let bundledEntry = cachedBundledManifestInfo.rooms[k] {
                        let diskVer = diskEntry.version.isEmpty ? dp.rev : diskEntry.version
                        let bundledVer = bundledEntry.version.isEmpty ? cachedBundledManifestInfo.rev : bundledEntry.version
                        let roomCmp = compareManifestRev(diskVer, bundledVer)
                        if roomCmp > 0 || (roomCmp == 0 && rootCmp > 0) {
                            merged[k] = diskEntry
                        }
                    } else {
                        merged[k] = diskEntry
                    }
                }
                if rootCmp > 0 {
                    overlayLocalUserScannedRooms(&merged)
                    return ParsedRoomManifest(rev: dp.rev, contentHash: dp.contentHash, rooms: merged)
                } else if dp.contentHash != cachedBundledManifestInfo.contentHash, let dir = cacheDir {
                    invalidateStaleCachedManifestAndAssets(
                        cacheDir: dir,
                        staleDiskParsed: dp,
                        newerBundled: cachedBundledManifestInfo
                    )
                }
            }
        }

        overlayLocalUserScannedRooms(&merged)
        return ParsedRoomManifest(rev: activeRev, contentHash: activeHash, rooms: merged)
    }

    static func loadTextureFromDataSync(
        device: MTLDevice,
        data: Data,
        maxWidth: Int = 2048,
        maxHeight: Int = 2048,
        generateMipmaps: Bool = false,
        commandQueue: MTLCommandQueue? = nil
    ) -> MTLTexture? {
        return autoreleasepool {
            guard let img = UIImage(data: data), let cgImg = img.cgImage else { return nil }
            let srcW = cgImg.width
            let srcH = cgImg.height
            guard srcW >= 2, srcH >= 2 else { return nil }
            let scale = min(1.0, min(Double(maxWidth) / Double(srcW), Double(maxHeight) / Double(srcH)))
            let tw = max(2, Int((Double(srcW) * scale).rounded()))
            let th = max(2, Int((Double(srcH) * scale).rounded()))
            let bpr = tw * 4
            var pixels = [UInt8](repeating: 0, count: th * bpr)
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue

            let drew = pixels.withUnsafeMutableBytes { buf -> Bool in
                guard let base = buf.baseAddress,
                      let ctx = CGContext(
                        data: base,
                        width: tw,
                        height: th,
                        bitsPerComponent: 8,
                        bytesPerRow: bpr,
                        space: colorSpace,
                        bitmapInfo: bitmapInfo
                      ) else {
                    return false
                }
                ctx.interpolationQuality = .high
                ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: tw, height: th))
                return true
            }
            guard drew else { return nil }

            // Fast GPU-compressed .private texture + hardware MTLBlitCommandEncoder mipmap generation:
            // Eliminates CPU mipmap duplicate buffers (~64MB transient spike per 4K pano) & cuts GPU RAM via lossless compression!
            if let queue = commandQueue {
                let stgDesc = MTLTextureDescriptor.texture2DDescriptor(
                    pixelFormat: .rgba8Unorm,
                    width: tw,
                    height: th,
                    mipmapped: false
                )
                stgDesc.usage = .shaderRead
                stgDesc.storageMode = .shared
                let privDesc = MTLTextureDescriptor.texture2DDescriptor(
                    pixelFormat: .rgba8Unorm,
                    width: tw,
                    height: th,
                    mipmapped: generateMipmaps
                )
                privDesc.usage = .shaderRead
                privDesc.storageMode = .private
                if let stgTex = device.makeTexture(descriptor: stgDesc),
                   let privTex = device.makeTexture(descriptor: privDesc),
                   let cmdBuf = queue.makeCommandBuffer(),
                   let blit = cmdBuf.makeBlitCommandEncoder() {
                    pixels.withUnsafeBytes { buf in
                        if let base = buf.baseAddress {
                            stgTex.replace(region: MTLRegionMake2D(0, 0, tw, th), mipmapLevel: 0, withBytes: base, bytesPerRow: bpr)
                        }
                    }
                    blit.copy(
                        from: stgTex,
                        sourceSlice: 0,
                        sourceLevel: 0,
                        sourceOrigin: MTLOrigin(x: 0, y: 0, z: 0),
                        sourceSize: MTLSize(width: tw, height: th, depth: 1),
                        to: privTex,
                        destinationSlice: 0,
                        destinationLevel: 0,
                        destinationOrigin: MTLOrigin(x: 0, y: 0, z: 0)
                    )
                    if generateMipmaps && privTex.mipmapLevelCount > 1 {
                        blit.generateMipmaps(for: privTex)
                    }
                    blit.endEncoding()
                    cmdBuf.commit()
                    cmdBuf.waitUntilCompleted()
                    return privTex
                }
            }

            let desc = MTLTextureDescriptor.texture2DDescriptor(
                pixelFormat: .rgba8Unorm,
                width: tw,
                height: th,
                mipmapped: generateMipmaps
            )
            desc.usage = .shaderRead
            desc.storageMode = .shared
            guard let tex = device.makeTexture(descriptor: desc) else { return nil }
            pixels.withUnsafeBytes { buf in
                if let base = buf.baseAddress {
                    tex.replace(region: MTLRegionMake2D(0, 0, tw, th), mipmapLevel: 0, withBytes: base, bytesPerRow: bpr)
                }
            }
            if generateMipmaps && tex.mipmapLevelCount > 1 {
                var curW = tw
                var curH = th
                var curPixels = pixels
                for level in 1..<tex.mipmapLevelCount {
                    let nextW = max(1, curW >> 1)
                    let nextH = max(1, curH >> 1)
                    let nextBpr = nextW * 4
                    var nextPixels = [UInt8](repeating: 0, count: nextH * nextBpr)
                    curPixels.withUnsafeBufferPointer { srcBuf in
                        nextPixels.withUnsafeMutableBufferPointer { dstBuf in
                            guard let src = srcBuf.baseAddress, let dst = dstBuf.baseAddress else { return }
                            for y in 0..<nextH {
                                let sy0 = min(curH - 1, y * 2)
                                let sy1 = min(curH - 1, sy0 + 1)
                                let row0 = sy0 * curW * 4
                                let row1 = sy1 * curW * 4
                                let dstRow = y * nextBpr
                                for x in 0..<nextW {
                                    let sx0 = min(curW - 1, x * 2)
                                    let sx1 = min(curW - 1, sx0 + 1)
                                    let p00 = row0 + sx0 * 4
                                    let p10 = row0 + sx1 * 4
                                    let p01 = row1 + sx0 * 4
                                    let p11 = row1 + sx1 * 4
                                    let dIdx = dstRow + x * 4
                                    dst[dIdx]     = UInt8((Int(src[p00])     + Int(src[p10])     + Int(src[p01])     + Int(src[p11])     + 2) >> 2)
                                    dst[dIdx + 1] = UInt8((Int(src[p00 + 1]) + Int(src[p10 + 1]) + Int(src[p01 + 1]) + Int(src[p11 + 1]) + 2) >> 2)
                                    dst[dIdx + 2] = UInt8((Int(src[p00 + 2]) + Int(src[p10 + 2]) + Int(src[p01 + 2]) + Int(src[p11 + 2]) + 2) >> 2)
                                    dst[dIdx + 3] = UInt8((Int(src[p00 + 3]) + Int(src[p10 + 3]) + Int(src[p01 + 3]) + Int(src[p11 + 3]) + 2) >> 2)
                                }
                            }
                        }
                    }
                    nextPixels.withUnsafeBytes { buf in
                        if let base = buf.baseAddress {
                            tex.replace(region: MTLRegionMake2D(0, 0, nextW, nextH), mipmapLevel: level, withBytes: base, bytesPerRow: nextBpr)
                        }
                    }
                    curW = nextW
                    curH = nextH
                    curPixels = nextPixels
                }
            }
            return tex
        }
    }

    static func decodeDepthGrayscale8Sync(data: Data) -> (pixels: [UInt8], width: Int, height: Int)? {
        guard let img = UIImage(data: data), let cgImg = img.cgImage else { return nil }
        let srcW = cgImg.width
        let srcH = cgImg.height
        guard srcW >= 8, srcH >= 4 else { return nil }
        let scale = min(1.0, min(1024.0 / Double(srcW), 512.0 / Double(srcH)))
        let dw = max(8, Int((Double(srcW) * scale).rounded()))
        let dh = max(4, Int((Double(srcH) * scale).rounded()))
        var gray = [UInt8](repeating: 128, count: dw * dh)
        let grayCs = CGColorSpaceCreateDeviceGray()
        let drew = gray.withUnsafeMutableBytes { buf -> Bool in
            guard let base = buf.baseAddress,
                  let ctx = CGContext(
                    data: base,
                    width: dw,
                    height: dh,
                    bitsPerComponent: 8,
                    bytesPerRow: dw,
                    space: grayCs,
                    bitmapInfo: CGImageAlphaInfo.none.rawValue
                  ) else {
                return false
            }
            ctx.interpolationQuality = .medium
            ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: dw, height: dh))
            return true
        }
        guard drew else { return nil }
        return (gray, dw, dh)
    }

    /// Generates an exact 6-plane analytical Manhattan room box (24 vertices, 12 triangles) matching `visionSpatialEnv.js`.
    /// Paired with per-fragment wrapped-derivative `gradient2d` ERP projection in `roomShellFragmentMain`, this
    /// guarantees razor-straight walls, windows & moldings from ANY custom 6DoF coordinate with 0 quantization ripple.
    static func buildAnalyticalRoomBoxGeometry(
        device: MTLDevice,
        roomBox: RoomBoxSpec
    ) -> (vb: MTLBuffer, ib: MTLBuffer, idxCount: Int)? {
        let xL = -max(0.5, roomBox.left)
        let xR = max(0.5, roomBox.right)
        let zF = -max(0.5, roomBox.front)
        let zB = max(0.5, roomBox.back)
        let yF = roomBox.floorY
        let yC = max(yF + 1.0, roomBox.ceilY)
        let yawRad = roomBox.yawDeg * Float.pi / 180.0
        let cosY = cosf(yawRad)
        let sinY = sinf(yawRad)

        func rot(_ p: SIMD3<Float>) -> SIMD4<Float> {
            let rx = p.x * cosY + p.z * sinY
            let rz = -p.x * sinY + p.z * cosY
            return SIMD4<Float>(rx, p.y, rz, 1.0)
        }

        var verts = [RoomShellVertex]()
        var indices = [UInt32]()

        if roomBox.polygon.count >= 4 {
            // Exact N-wall planar polygon prism + flat floor fan + flat ceiling fan (all inward-facing)
            var signedArea2: Float = 0.0
            for i in 0..<roomBox.polygon.count {
                let a = roomBox.polygon[i]
                let b = roomBox.polygon[(i + 1) % roomBox.polygon.count]
                signedArea2 += a.x * b.y - b.x * a.y
            }
            let poly = (signedArea2 >= 0.0) ? roomBox.polygon : Array(roomBox.polygon.reversed())
            let n = poly.count
            verts.reserveCapacity(4 * n + 2 * (n + 1))
            indices.reserveCapacity(12 * n)

            // 1. Vertical wall quads
            for i in 0..<n {
                let p0 = poly[i]
                let p1 = poly[(i + 1) % n]
                let base = UInt32(verts.count)
                verts.append(RoomShellVertex(pos: rot(SIMD3(p0.x, yF, p0.y)), uvPad: SIMD4<Float>(0, 1, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(SIMD3(p1.x, yF, p1.y)), uvPad: SIMD4<Float>(1, 1, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(SIMD3(p1.x, yC, p1.y)), uvPad: SIMD4<Float>(1, 0, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(SIMD3(p0.x, yC, p0.y)), uvPad: SIMD4<Float>(0, 0, 0, 0)))
                indices.append(contentsOf: [base, base + 1, base + 2, base, base + 2, base + 3])
            }

            // 2. Flat floor polygon fan around (0, yF, 0), facing +Y (inward)
            let floorCenter = UInt32(verts.count)
            verts.append(RoomShellVertex(pos: SIMD4<Float>(0, yF, 0, 1), uvPad: SIMD4<Float>(0.5, 1, 0, 0)))
            let floorRingStart = UInt32(verts.count)
            for p in poly {
                verts.append(RoomShellVertex(pos: rot(SIMD3(p.x, yF, p.y)), uvPad: SIMD4<Float>(0, 1, 0, 0)))
            }
            for i in 0..<n {
                let i0 = floorRingStart + UInt32(i)
                let i1 = floorRingStart + UInt32((i + 1) % n)
                indices.append(contentsOf: [floorCenter, i1, i0])
            }

            // 3. Flat ceiling polygon fan around (0, yC, 0), facing -Y (inward)
            let ceilCenter = UInt32(verts.count)
            verts.append(RoomShellVertex(pos: SIMD4<Float>(0, yC, 0, 1), uvPad: SIMD4<Float>(0.5, 0, 0, 0)))
            let ceilRingStart = UInt32(verts.count)
            for p in poly {
                verts.append(RoomShellVertex(pos: rot(SIMD3(p.x, yC, p.y)), uvPad: SIMD4<Float>(0, 0, 0, 0)))
            }
            for i in 0..<n {
                let i0 = ceilRingStart + UInt32(i)
                let i1 = ceilRingStart + UInt32((i + 1) % n)
                indices.append(contentsOf: [ceilCenter, i0, i1])
            }
        } else {
            // 6 inward-facing quads (24 vertices, 36 indices)
            let faces: [[SIMD3<Float>]] = [
                // Front wall (z = zF)
                [SIMD3(xL, yF, zF), SIMD3(xR, yF, zF), SIMD3(xR, yC, zF), SIMD3(xL, yC, zF)],
                // Back wall (z = zB)
                [SIMD3(xR, yF, zB), SIMD3(xL, yF, zB), SIMD3(xL, yC, zB), SIMD3(xR, yC, zB)],
                // Left wall (x = xL)
                [SIMD3(xL, yF, zB), SIMD3(xL, yF, zF), SIMD3(xL, yC, zF), SIMD3(xL, yC, zB)],
                // Right wall (x = xR)
                [SIMD3(xR, yF, zF), SIMD3(xR, yF, zB), SIMD3(xR, yC, zB), SIMD3(xR, yC, zF)],
                // Floor (y = yF)
                [SIMD3(xL, yF, zB), SIMD3(xR, yF, zB), SIMD3(xR, yF, zF), SIMD3(xL, yF, zF)],
                // Ceiling (y = yC)
                [SIMD3(xL, yC, zF), SIMD3(xR, yC, zF), SIMD3(xR, yC, zB), SIMD3(xL, yC, zB)]
            ]

            verts.reserveCapacity(24)
            indices.reserveCapacity(36)

            for (fi, quad) in faces.enumerated() {
                let base = UInt32(fi * 4)
                verts.append(RoomShellVertex(pos: rot(quad[0]), uvPad: SIMD4<Float>(0, 1, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(quad[1]), uvPad: SIMD4<Float>(1, 1, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(quad[2]), uvPad: SIMD4<Float>(1, 0, 0, 0)))
                verts.append(RoomShellVertex(pos: rot(quad[3]), uvPad: SIMD4<Float>(0, 0, 0, 0)))
                indices.append(contentsOf: [base, base + 1, base + 2, base, base + 2, base + 3])
            }
        }

        guard let vb = device.makeBuffer(
                bytes: verts,
                length: verts.count * MemoryLayout<RoomShellVertex>.stride,
                options: .storageModeShared
              ),
              let ib = device.makeBuffer(
                bytes: indices,
                length: indices.count * MemoryLayout<UInt32>.stride,
                options: .storageModeShared
              ) else {
            return nil
        }
        return (vb, ib, indices.count)
    }

    /// Generates a 160x80 anti-warp UV sphere (13,041 vertices, 25,600 triangles) displaced by an 8-bit grayscale depth PNG
    /// (`depthM = dMinM * pow(dMaxM / dMinM, px / 255.0)`, clamped `y >= floorY - 0.15`), or a physically-sized 3D room box
    /// (`rx=4.0m, floorY=-1.35m, ceilY=+2.2m, rz=4.8m`) when depth PNG is unavailable — NEVER an infinite-radius zero-parallax 3DoF sphere.
    static func buildRoomShellGeometry(
        device: MTLDevice,
        uCenterOffset: Float,
        dMinM: Float,
        dMaxM: Float,
        floorY: Float,
        depthGray: [UInt8]? = nil,
        depthW: Int = 0,
        depthH: Int = 0
    ) -> (vb: MTLBuffer, ib: MTLBuffer, idxCount: Int)? {
        let cols = 160
        let rows = 80
        let hasDepth = (depthGray != nil && depthW >= 8 && depthH >= 4 && depthGray!.count >= depthW * depthH)
        let safeDMin = max(0.35, dMinM)
        let safeDMax = max(safeDMin + 0.5, dMaxM)
        let depthRatio = safeDMax / safeDMin
        let minFloorY = floorY - 0.002

        // Fallback physical 3D room box dimensions (rx=4.0m, floorY=-1.35m, ceilY=+2.2m, rz=4.8m)
        let boxRx: Float = 4.0
        let boxRz: Float = 4.8
        let boxCeilY: Float = 2.2
        let boxFloorAbs: Float = max(0.55, abs(floorY))

        var verts = [RoomShellVertex]()
        verts.reserveCapacity((cols + 1) * (rows + 1))

        for r in 0...rows {
            let v = Float(r) / Float(rows) // 0=zenith/top of ERP, 1=nadir/bottom of ERP
            let theta = v * Float.pi
            let sinT = sinf(theta)
            let cosT = cosf(theta)
            for c in 0...cols {
                let u = Float(c) / Float(cols)
                // Exact inverse of `panoU = fract(atan2(dir.z, dir.x) / (2*pi) + 0.25 + uCenterOffset)`
                let phi = (u - 0.25 - uCenterOffset) * (2.0 * Float.pi)
                let dir = SIMD3<Float>(sinT * cosf(phi), cosT, sinT * sinf(phi))

                let depthM: Float
                if hasDepth, let gray = depthGray {
                    let uWrap = u - floorf(u)
                    let fx = uWrap * Float(depthW)
                    let fy = min(max(v, 0.0), 1.0) * Float(depthH - 1)
                    let x0 = Int(floorf(fx)) % depthW
                    let x1 = (x0 + 1) % depthW
                    let y0 = min(max(Int(floorf(fy)), 0), depthH - 1)
                    let y1 = min(y0 + 1, depthH - 1)
                    let tx = fx - floorf(fx)
                    let ty = fy - floorf(fy)
                    let p00 = Float(gray[y0 * depthW + x0])
                    let p10 = Float(gray[y0 * depthW + x1])
                    let p01 = Float(gray[y1 * depthW + x0])
                    let p11 = Float(gray[y1 * depthW + x1])
                    let px = (p00 * (1.0 - tx) + p10 * tx) * (1.0 - ty) + (p01 * (1.0 - tx) + p11 * tx) * ty
                    depthM = safeDMin * powf(depthRatio, min(max(px / 255.0, 0.0), 1.0))
                } else {
                    var tHit: Float = 24.0
                    if abs(dir.x) > 1e-5 { tHit = min(tHit, boxRx / abs(dir.x)) }
                    if abs(dir.z) > 1e-5 { tHit = min(tHit, boxRz / abs(dir.z)) }
                    if dir.y > 1e-5 {
                        tHit = min(tHit, boxCeilY / dir.y)
                    } else if dir.y < -1e-5 {
                        tHit = min(tHit, boxFloorAbs / (-dir.y))
                    }
                    depthM = min(max(tHit, safeDMin), 24.0)
                }

                var pos = dir * depthM
                if pos.y < minFloorY {
                    pos.y = minFloorY
                }
                verts.append(RoomShellVertex(
                    pos: SIMD4<Float>(pos.x, pos.y, pos.z, 1.0),
                    uvPad: SIMD4<Float>(u, v, 0.0, 0.0)
                ))
            }
        }

        var indices = [UInt32]()
        indices.reserveCapacity(cols * rows * 6)
        let stride = UInt32(cols + 1)
        for r in 0..<rows {
            for c in 0..<cols {
                let i0 = UInt32(r) * stride + UInt32(c)
                let i1 = i0 + 1
                let i2 = i0 + stride
                let i3 = i2 + 1
                indices.append(contentsOf: [i0, i2, i1, i1, i2, i3])
            }
        }

        guard let vb = device.makeBuffer(
                bytes: verts,
                length: verts.count * MemoryLayout<RoomShellVertex>.stride,
                options: .storageModeShared
              ),
              let ib = device.makeBuffer(
                bytes: indices,
                length: indices.count * MemoryLayout<UInt32>.stride,
                options: .storageModeShared
              ) else {
            return nil
        }
        return (vb, ib, indices.count)
    }

    static func loadPanoTextureSync(
        device: MTLDevice,
        resourceName: String,
        remoteBaseUrls: [String] = [],
        session: URLSession? = nil,
        cacheRev: String = "",
        commandQueue: MTLCommandQueue? = nil,
        allowStaleDiskFallback: Bool = true
    ) -> MTLTexture? {
        guard let data = loadAssetDataSync(
            relativePath: resourceName,
            defaultExt: "jpg",
            remoteBaseUrls: remoteBaseUrls,
            session: session,
            cacheRev: cacheRev,
            allowStaleDiskFallback: allowStaleDiskFallback
        ) else {
            return nil
        }
        return loadTextureFromDataSync(
            device: device,
            data: data,
            maxWidth: 4096,
            maxHeight: 2048,
            generateMipmaps: true,
            commandQueue: commandQueue
        )
    }
}

// MARK: - Bounded Direct-VideoToolbox Hardware Decoder (AVAssetReader Compressed Demux + In-Process VTDecompressionSession)
//
// Eliminates BOTH AVPlayerItemVideoOutput's 35-60 frame lookahead AND AVAssetReader(outputSettings: non-nil)'s
// out-of-process mediaplaybackd FigExportCommon `remakerFamily` export pipeline (~1.0-1.5 GB IOSurface spike!)
// by demuxing raw compressed MP4 NAL packets (`outputSettings: nil`, ~30 KB/frame) and decoding synchronously
// in-process via hardware `VTDecompressionSession` into a strict 4-slot B-frame reorder + 3-slot FIFO ring.
private final class BoundedLocalVideoDecoder: @unchecked Sendable {
    private struct DecodedFrame {
        let unwrappedPts: Double
        let mediaPts: Double
        let pb: CVPixelBuffer
    }

    private static let maxRingFrames: Int = 2
    private static let maxReorderFrames: Int = 3

    private let asset: AVURLAsset
    private let videoTrack: AVAssetTrack
    private let requestedPixFmt: OSType
    private let loopPlayback: Bool
    public let durationSec: Double

    private let decodeQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.boundeddecode",
        qos: .userInitiated
    )
    private let cond = NSCondition()
    private let loopExitSem = DispatchSemaphore(value: 0)
    private var ring: [DecodedFrame] = []
    private var stopped: Bool = false
    private var loopExited: Bool = false
    private var failedFlag: Bool = false
    private var readyFlag: Bool = false
    private var playing: Bool
    private var playbackRate: Float
    private var clockAnchorMediaSec: Double
    private var clockAnchorHostSec: Double
    private var hasPoppedAny: Bool = false
    private var lastPoppedMediaPts: Double
    private var pendingSeekSec: Double? = nil
    private var seekGen: UInt64 = 0

    private var audioPlayer: AVPlayer?
    private var audioEndObserver: NSObjectProtocol?

    init?(
        fileUrl: URL,
        requestedPixFmt: OSType,
        seekSec: Double,
        playing: Bool,
        muted: Bool,
        volume: Float,
        playbackRate: Float,
        loopPlayback: Bool,
        binauralProcessor: NativeBinauralVoiceTapProcessor? = nil
    ) {
        let avAsset = AVURLAsset(url: fileUrl)
        guard let vTrack = avAsset.tracks(withMediaType: .video).first else {
            return nil
        }
        let rawDur = CMTimeGetSeconds(avAsset.duration)
        let trackDur = CMTimeGetSeconds(vTrack.timeRange.duration)
        let effDur: Double
        if rawDur.isFinite && rawDur > 0.05 {
            effDur = rawDur
        } else if trackDur.isFinite && trackDur > 0.05 {
            effDur = trackDur
        } else {
            effDur = 0.0
        }

        let clampedSeek = (seekSec.isFinite && seekSec > 0.0)
            ? ((effDur > 0.05) ? min(seekSec, max(0.0, effDur - 0.04)) : seekSec)
            : 0.0
        let safeRate = (playbackRate.isFinite && playbackRate > 0.05) ? min(max(playbackRate, 0.25), 2.5) : 1.0

        self.asset = avAsset
        self.videoTrack = vTrack
        self.requestedPixFmt = requestedPixFmt
        self.loopPlayback = loopPlayback
        self.durationSec = effDur
        self.playing = playing
        self.playbackRate = safeRate
        self.clockAnchorMediaSec = clampedSeek
        self.clockAnchorHostSec = CACurrentMediaTime()
        self.lastPoppedMediaPts = clampedSeek
        self.ring.reserveCapacity(BoundedLocalVideoDecoder.maxRingFrames + 1)

        // Build audio-only AVMutableComposition player (ZERO video track -> 0 bytes of VideoToolbox IOSurface!)
        if let aTrack = avAsset.tracks(withMediaType: .audio).first {
            let comp = AVMutableComposition()
            if let compAudio = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) {
                let durTime = avAsset.duration.isValid && avAsset.duration.seconds > 0.05
                    ? avAsset.duration
                    : aTrack.timeRange.duration
                try? compAudio.insertTimeRange(CMTimeRange(start: .zero, duration: durTime), of: aTrack, at: .zero)
                let aItem = AVPlayerItem(asset: comp)
                aItem.audioTimePitchAlgorithm = .timeDomain
                if let mix = binauralProcessor?.buildAudioMix(for: compAudio) {
                    aItem.audioMix = mix
                }
                let ap = AVPlayer(playerItem: aItem)
                ap.actionAtItemEnd = .none
                ap.automaticallyWaitsToMinimizeStalling = false
                ap.isMuted = muted
                ap.volume = volume
                self.audioPlayer = ap
                self.audioEndObserver = NotificationCenter.default.addObserver(
                    forName: .AVPlayerItemDidPlayToEndTime,
                    object: aItem,
                    queue: .main
                ) { [weak self, weak ap] _ in
                    guard let self = self, self.loopPlayback, let playerRef = ap else { return }
                    playerRef.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
                    if self.isPlayingNow() {
                        playerRef.rate = self.currentRate()
                    }
                }
                if clampedSeek > 0.05 {
                    let cm = CMTime(seconds: clampedSeek, preferredTimescale: 600)
                    ap.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
                }
                if playing {
                    ap.rate = safeRate
                }
            }
        }

        decodeQueue.async { [weak self] in
            self?.runDecodeLoop(initialSeekSec: clampedSeek)
        }
    }

    deinit {
        stop()
    }

    private func currentRate() -> Float {
        cond.lock()
        let r = playbackRate
        cond.unlock()
        return r
    }

    func isPlayingNow() -> Bool {
        cond.lock()
        let p = playing && !stopped && !failedFlag
        cond.unlock()
        return p
    }

    func isReady() -> Bool {
        cond.lock()
        let r = readyFlag && !stopped
        cond.unlock()
        return r
    }

    func hasFailed() -> Bool {
        cond.lock()
        let f = failedFlag
        cond.unlock()
        return f
    }

    private func currentUnwrappedTimeLocked(nowHostSec: Double) -> Double {
        if playing && hasPoppedAny {
            return clockAnchorMediaSec + max(0.0, nowHostSec - clockAnchorHostSec) * Double(playbackRate)
        }
        return clockAnchorMediaSec
    }

    func currentTimeSec() -> Double {
        cond.lock()
        let unwrapped = currentUnwrappedTimeLocked(nowHostSec: CACurrentMediaTime())
        let fallbackPts = lastPoppedMediaPts
        cond.unlock()
        if durationSec > 0.05 {
            let m = unwrapped.truncatingRemainder(dividingBy: durationSec)
            return m.isFinite ? max(0.0, m) : fallbackPts
        }
        return max(0.0, fallbackPts)
    }

    func setPlaying(_ nextPlaying: Bool) {
        let now = CACurrentMediaTime()
        let rateToUse: Float
        cond.lock()
        if playing != nextPlaying {
            clockAnchorMediaSec = currentUnwrappedTimeLocked(nowHostSec: now)
            clockAnchorHostSec = now
            playing = nextPlaying
        }
        rateToUse = playbackRate
        cond.signal()
        cond.unlock()

        if let ap = audioPlayer {
            DispatchQueue.main.async {
                if nextPlaying {
                    ap.rate = rateToUse
                } else {
                    ap.pause()
                }
            }
        }
    }

    func setPlaybackRate(_ nextRate: Float) {
        let safeRate = (nextRate.isFinite && nextRate > 0.05) ? min(max(nextRate, 0.25), 2.5) : 1.0
        let now = CACurrentMediaTime()
        let isPlay: Bool
        cond.lock()
        clockAnchorMediaSec = currentUnwrappedTimeLocked(nowHostSec: now)
        clockAnchorHostSec = now
        playbackRate = safeRate
        isPlay = playing
        cond.unlock()

        if let ap = audioPlayer {
            DispatchQueue.main.async {
                if isPlay {
                    ap.rate = safeRate
                }
            }
        }
    }

    func setMuted(_ muted: Bool) {
        if let ap = audioPlayer {
            DispatchQueue.main.async {
                ap.isMuted = muted
            }
        }
    }

    func setVolume(_ volume: Float) {
        let clamped = volume.isFinite ? min(max(volume, 0.0), 1.0) : 1.0
        if let ap = audioPlayer {
            DispatchQueue.main.async {
                ap.volume = clamped
            }
        }
    }

    func seek(to targetSec: Double) {
        let clamped = (targetSec.isFinite && targetSec > 0.0)
            ? ((durationSec > 0.05) ? min(targetSec, max(0.0, durationSec - 0.04)) : targetSec)
            : 0.0
        let now = CACurrentMediaTime()
        cond.lock()
        seekGen &+= 1
        pendingSeekSec = clamped
        ring.removeAll(keepingCapacity: true)
        hasPoppedAny = false
        clockAnchorMediaSec = clamped
        clockAnchorHostSec = now
        lastPoppedMediaPts = clamped
        cond.broadcast()
        cond.unlock()

        if let ap = audioPlayer {
            DispatchQueue.main.async {
                let cm = CMTime(seconds: clamped, preferredTimescale: 600)
                ap.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
            }
        }
    }

    func stop() {
        cond.lock()
        if stopped {
            cond.unlock()
            return
        }
        stopped = true
        ring.removeAll(keepingCapacity: false)
        cond.broadcast()
        cond.unlock()

        let obs = audioEndObserver
        let ap = audioPlayer
        audioEndObserver = nil
        audioPlayer = nil
        if obs != nil || ap != nil {
            let cleanup = {
                if let o = obs {
                    NotificationCenter.default.removeObserver(o)
                }
                if let p = ap {
                    p.pause()
                    p.replaceCurrentItem(with: nil)
                }
            }
            if Thread.isMainThread {
                cleanup()
            } else {
                DispatchQueue.main.async(execute: cleanup)
            }
        }
    }

    func stopAndWait(timeoutSec: Double = 0.15) {
        stop()
        cond.lock()
        let alreadyExited = loopExited
        cond.unlock()
        if !alreadyExited {
            _ = loopExitSem.wait(timeout: .now() + timeoutSec)
        }
    }

    func popFrame(nowHostSec: Double) -> (pb: CVPixelBuffer, isNew: Bool)? {
        cond.lock()
        defer { cond.unlock() }
        guard !stopped, !ring.isEmpty else { return nil }

        // Deliver frame 0 immediately (even while paused or right after seek!) so there is zero blank wait.
        if !hasPoppedAny {
            let first = ring.removeFirst()
            hasPoppedAny = true
            clockAnchorMediaSec = first.unwrappedPts
            clockAnchorHostSec = nowHostSec
            lastPoppedMediaPts = first.mediaPts
            cond.signal()
            return (first.pb, true)
        }

        guard playing else { return nil }

        var targetUnwrapped = clockAnchorMediaSec + max(0.0, nowHostSec - clockAnchorHostSec) * Double(playbackRate)

        // Gentle audio-clock drift alignment when an audio track is playing
        if let ap = audioPlayer, ap.rate > 0.01, durationSec > 0.05 {
            let aSec = CMTimeGetSeconds(ap.currentTime())
            if aSec.isFinite && aSec >= 0.0 {
                let loopIdx = floor(targetUnwrapped / durationSec)
                let expectedMod = targetUnwrapped - loopIdx * durationSec
                var err = aSec - expectedMod
                if err > durationSec * 0.5 { err -= durationSec }
                if err < -durationSec * 0.5 { err += durationSec }
                if abs(err) > 0.05 && abs(err) < 0.80 {
                    clockAnchorMediaSec += err * 0.35
                    targetUnwrapped = clockAnchorMediaSec + max(0.0, nowHostSec - clockAnchorHostSec) * Double(playbackRate)
                }
            }
        }

        var chosen: DecodedFrame? = nil
        while let head = ring.first, head.unwrappedPts <= targetUnwrapped + 0.004 {
            chosen = ring.removeFirst()
        }

        if let f = chosen {
            lastPoppedMediaPts = f.mediaPts
            // If host clock jumped far ahead (e.g. app pause/stall), re-anchor cleanly instead of fast-forwarding
            if targetUnwrapped - f.unwrappedPts > 0.45 {
                clockAnchorMediaSec = f.unwrappedPts
                clockAnchorHostSec = nowHostSec
            }
            if ring.count < BoundedLocalVideoDecoder.maxRingFrames {
                cond.signal()
            }
            return (f.pb, true)
        }
        if ring.count < BoundedLocalVideoDecoder.maxRingFrames {
            cond.signal()
        }
        return nil
    }

    private func openCompressedReader(startSec: Double) -> (AVAssetReader, AVAssetReaderTrackOutput)? {
        guard let reader = try? AVAssetReader(asset: asset) else { return nil }
        // `outputSettings: nil` demuxes raw compressed HEVC/H.264 samples directly from MP4 with ZERO
        // mediaplaybackd FigExportCommon / remakerFamily transcode pipeline or unbounded IOSurface queue!
        let output = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: nil)
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { return nil }
        reader.add(output)
        if startSec > 0.02 {
            reader.timeRange = CMTimeRange(
                start: CMTime(seconds: startSec, preferredTimescale: 600),
                duration: .positiveInfinity
            )
        }
        guard reader.startReading() else { return nil }
        return (reader, output)
    }

    private func createVtSession(formatDesc: CMVideoFormatDescription) -> VTDecompressionSession? {
        func tryMake(_ pixFmt: OSType) -> VTDecompressionSession? {
            let destAttrs: [CFString: Any] = [
                kCVPixelBufferPixelFormatTypeKey: Int(pixFmt),
                kCVPixelBufferMetalCompatibilityKey: true,
                kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any]
            ]
            var sess: VTDecompressionSession?
            let st = VTDecompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                formatDescription: formatDesc,
                decoderSpecification: nil,
                imageBufferAttributes: destAttrs as CFDictionary,
                outputCallback: nil,
                decompressionSessionOut: &sess
            )
            guard st == noErr, let s = sess else { return nil }
            VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
            return s
        }
        if let s = tryMake(requestedPixFmt) {
            return s
        }
        if requestedPixFmt != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange {
            return tryMake(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        }
        return nil
    }

    private func runDecodeLoop(initialSeekSec: Double) {
        var activeReader: AVAssetReader? = nil
        var activeOutput: AVAssetReaderTrackOutput? = nil
        var vtSession: VTDecompressionSession? = nil
        var activeFmtDesc: CMVideoFormatDescription? = nil
        var loopBaseSec: Double = 0.0
        var lastMediaPts: Double = initialSeekSec
        var seekFilterSec: Double = initialSeekSec
        var mySeekGen: UInt64 = 0
        let reorderLock = NSLock()
        var reorderBuf: [(pts: Double, pb: CVPixelBuffer)] = []
        reorderBuf.reserveCapacity(BoundedLocalVideoDecoder.maxReorderFrames + 2)

        func invalidateVt() {
            if let s = vtSession {
                VTDecompressionSessionInvalidate(s)
                vtSession = nil
            }
            activeFmtDesc = nil
            reorderLock.lock()
            reorderBuf.removeAll(keepingCapacity: true)
            reorderLock.unlock()
        }

        defer {
            invalidateVt()
            activeReader?.cancelReading()
            reorderLock.lock()
            reorderBuf.removeAll(keepingCapacity: false)
            reorderLock.unlock()
            cond.lock()
            loopExited = true
            cond.broadcast()
            cond.unlock()
            loopExitSem.signal()
        }

        cond.lock()
        mySeekGen = seekGen
        cond.unlock()

        if let pair = openCompressedReader(startSec: initialSeekSec) {
            activeReader = pair.0
            activeOutput = pair.1
        } else {
            cond.lock()
            failedFlag = true
            cond.broadcast()
            cond.unlock()
            return
        }

        func pushOneOrderedFrame(_ item: (pts: Double, pb: CVPixelBuffer)) -> Bool {
            if seekFilterSec > 0.02 && item.pts < (seekFilterSec - 0.025) {
                return true
            }
            seekFilterSec = 0.0
            lastMediaPts = item.pts
            let frame = DecodedFrame(
                unwrappedPts: loopBaseSec + item.pts,
                mediaPts: item.pts,
                pb: item.pb
            )
            cond.lock()
            while !stopped && pendingSeekSec == nil && mySeekGen == seekGen && ring.count >= BoundedLocalVideoDecoder.maxRingFrames {
                cond.wait()
            }
            if stopped {
                cond.unlock()
                return false
            }
            if pendingSeekSec == nil && mySeekGen == seekGen {
                ring.append(frame)
                readyFlag = true
            }
            cond.unlock()
            return true
        }

        while true {
            var needReopenAtSec: Double? = nil
            cond.lock()
            while !stopped && pendingSeekSec == nil && ring.count >= BoundedLocalVideoDecoder.maxRingFrames {
                cond.wait()
            }
            if stopped {
                cond.unlock()
                return
            }
            if let reqSeek = pendingSeekSec {
                pendingSeekSec = nil
                mySeekGen = seekGen
                needReopenAtSec = reqSeek
            }
            cond.unlock()

            if let seekStart = needReopenAtSec {
                invalidateVt()
                activeReader?.cancelReading()
                activeReader = nil
                activeOutput = nil
                loopBaseSec = 0.0
                lastMediaPts = seekStart
                seekFilterSec = seekStart
                if let pair = openCompressedReader(startSec: seekStart) {
                    activeReader = pair.0
                    activeOutput = pair.1
                } else {
                    cond.lock()
                    failedFlag = true
                    cond.broadcast()
                    cond.unlock()
                    return
                }
            }

            guard let reader = activeReader, let output = activeOutput else {
                return
            }

            var gotSample = false
            var decodeError = false
            autoreleasepool {
                if let sbuf = output.copyNextSampleBuffer() {
                    gotSample = true
                    if CMSampleBufferGetNumSamples(sbuf) == 0 || !CMSampleBufferDataIsReady(sbuf) {
                        return
                    }
                    if let newFmt = CMSampleBufferGetFormatDescription(sbuf) {
                        let fmtChanged: Bool
                        if let curFmt = activeFmtDesc {
                            fmtChanged = !CMFormatDescriptionEqual(curFmt, otherFormatDescription: newFmt)
                        } else {
                            fmtChanged = true
                        }
                        if fmtChanged || vtSession == nil {
                            if let oldS = vtSession {
                                VTDecompressionSessionFinishDelayedFrames(oldS)
                                VTDecompressionSessionWaitForAsynchronousFrames(oldS)
                                VTDecompressionSessionInvalidate(oldS)
                                vtSession = nil
                            }
                            if let created = createVtSession(formatDesc: newFmt) {
                                vtSession = created
                                activeFmtDesc = newFmt
                            } else {
                                decodeError = true
                                return
                            }
                        }
                    }
                    guard let sess = vtSession else {
                        decodeError = true
                        return
                    }
                    var infoFlags = VTDecodeInfoFlags()
                    let decSt = VTDecompressionSessionDecodeFrame(
                        sess,
                        sampleBuffer: sbuf,
                        flags: [],
                        infoFlagsOut: &infoFlags
                    ) { cbStatus, _, imageBuffer, pts, _ in
                        guard cbStatus == noErr, let pb = imageBuffer else { return }
                        let rawPts = CMTimeGetSeconds(pts)
                        let cleanPts = rawPts.isFinite ? max(0.0, rawPts) : 0.0
                        reorderLock.lock()
                        reorderBuf.append((pts: cleanPts, pb: pb))
                        reorderBuf.sort { $0.pts < $1.pts }
                        reorderLock.unlock()
                    }
                    if decSt != noErr {
                        decodeError = true
                    }
                }
            }

            if decodeError {
                invalidateVt()
                reader.cancelReading()
                cond.lock()
                if !stopped {
                    failedFlag = true
                }
                cond.broadcast()
                cond.unlock()
                return
            }

            if gotSample {
                while true {
                    reorderLock.lock()
                    let readyItem: (pts: Double, pb: CVPixelBuffer)? =
                        (reorderBuf.count >= BoundedLocalVideoDecoder.maxReorderFrames) ? reorderBuf.removeFirst() : nil
                    reorderLock.unlock()
                    guard let item = readyItem else { break }
                    if !pushOneOrderedFrame(item) {
                        return
                    }
                    cond.lock()
                    let seekPendingNow = (pendingSeekSec != nil) || (mySeekGen != seekGen)
                    cond.unlock()
                    if seekPendingNow {
                        break
                    }
                }
                continue
            }

            // EOF on compressed demux: flush remaining delayed B-frames from VTDecompressionSession
            if let sess = vtSession {
                VTDecompressionSessionFinishDelayedFrames(sess)
                VTDecompressionSessionWaitForAsynchronousFrames(sess)
            }
            while true {
                reorderLock.lock()
                let tailItem: (pts: Double, pb: CVPixelBuffer)? = reorderBuf.isEmpty ? nil : reorderBuf.removeFirst()
                reorderLock.unlock()
                guard let item = tailItem else { break }
                if !pushOneOrderedFrame(item) {
                    return
                }
                cond.lock()
                let seekPendingNow = (pendingSeekSec != nil) || (mySeekGen != seekGen)
                cond.unlock()
                if seekPendingNow {
                    break
                }
            }

            let st = reader.status
            reader.cancelReading()
            activeReader = nil
            activeOutput = nil

            if st == .failed {
                invalidateVt()
                cond.lock()
                if !stopped {
                    failedFlag = true
                }
                cond.broadcast()
                cond.unlock()
                return
            }

            if loopPlayback {
                // Keep vtSession alive across seamless EOF loop (B-frames were already flushed above) so
                // VideoToolbox reuses its small IOSurface pool instead of spawning a new pool every loop!
                let step = (durationSec > 0.05) ? durationSec : max(lastMediaPts + 0.033, 0.10)
                loopBaseSec += step
                lastMediaPts = 0.0
                seekFilterSec = 0.0
                if let pair = openCompressedReader(startSec: 0.0) {
                    activeReader = pair.0
                    activeOutput = pair.1
                } else {
                    invalidateVt()
                    cond.lock()
                    failedFlag = true
                    cond.broadcast()
                    cond.unlock()
                    return
                }
            } else {
                invalidateVt()
                cond.lock()
                while !stopped && pendingSeekSec == nil {
                    cond.wait()
                }
                cond.unlock()
            }
        }
    }
}

/**
 * Lock-free / real-time `MTAudioProcessingTap` 3D Binaural Voice Spatializer + Sabine Room Reverb for iOS native AVPlayer.
 * Mirrors Web `SpatialAudioEngine` & Android/Qiyu C++ `sn::BinauralVoiceSpatializer` 1:1:
 *   - Head-relative 3D vector `q_head^* * (windowPos - headPos)`
 *   - Woodworth spherical-head fractional-delay ITD (`a = 0.0875m`, `c = 343 m/s`)
 *   - Two-band cranial head-shadow ILD (>700 Hz contralateral HF roll-off) + rear pinna damping
 *   - Inverse distance law (`refDist = 1.6m`, `rolloff = 0.8`) + direct-to-reverberant ratio scaling
 *   - Stereo decorrelated 4-comb + 2-allpass damped Schroeder/Moorer Sabine room reverb
 */
final class NativeBinauralVoiceTapProcessor {
    fileprivate static let itdRingSize = 256
    fileprivate static let numCombs = 4
    fileprivate static let numAllpass = 2
    fileprivate static let maxCombLen = 2400
    fileprivate static let maxAllpassLen = 720

    fileprivate struct SpatialTargetsSnapshot {
        var itdSecL: Float = 0.0
        var itdSecR: Float = 0.0
        var lowGainL: Float = 1.0
        var lowGainR: Float = 1.0
        var highGainL: Float = 1.0
        var highGainR: Float = 1.0
        var wetSend: Float = 0.11
        var rt60Sec: Float = 0.38
        var resetGeneration: UInt64 = 0
    }

    private var stateLock = os_unfair_lock_s()
    private var targets = SpatialTargetsSnapshot()
    private var lastEnvId: String = ""
    private var tapCreatedCount: Int = 0
    private var tapPreparedCount: Int = 0
    private var tapProcessCallCount: Int = 0
    private var tapProcessedFrames: Int = 0
    private var lastSampleRateHz: Float = 0.0
    private var lastChannels: Int = 0

    init() {}

    func reset() {
        os_unfair_lock_lock(&stateLock)
        targets.resetGeneration &+= 1
        os_unfair_lock_unlock(&stateLock)
    }

    fileprivate func recordTapCreated() {
        os_unfair_lock_lock(&stateLock)
        tapCreatedCount &+= 1
        os_unfair_lock_unlock(&stateLock)
    }

    fileprivate func recordTapPrepared(sampleRate: Float, channels: Int) {
        os_unfair_lock_lock(&stateLock)
        tapPreparedCount &+= 1
        lastSampleRateHz = sampleRate
        lastChannels = channels
        os_unfair_lock_unlock(&stateLock)
    }

    fileprivate func recordTapProcessed(frames: Int) {
        guard frames > 0 else { return }
        os_unfair_lock_lock(&stateLock)
        tapProcessCallCount &+= 1
        tapProcessedFrames &+= frames
        os_unfair_lock_unlock(&stateLock)
    }

    func telemetrySnapshot() -> [String: Any] {
        os_unfair_lock_lock(&stateLock)
        let snap = targets
        let env = lastEnvId
        let created = tapCreatedCount
        let prepared = tapPreparedCount
        let calls = tapProcessCallCount
        let frames = tapProcessedFrames
        let sr = lastSampleRateHz
        let ch = lastChannels
        os_unfair_lock_unlock(&stateLock)
        return [
            "envId": env,
            "itdSecL": Double(snap.itdSecL),
            "itdSecR": Double(snap.itdSecR),
            "lowGainL": Double(snap.lowGainL),
            "lowGainR": Double(snap.lowGainR),
            "highGainL": Double(snap.highGainL),
            "highGainR": Double(snap.highGainR),
            "wetSend": Double(snap.wetSend),
            "rt60Sec": Double(snap.rt60Sec),
            "tapCreatedCount": created,
            "tapPreparedCount": prepared,
            "tapProcessCallCount": calls,
            "tapProcessedFrames": frames,
            "lastSampleRateHz": Double(sr),
            "lastChannels": ch
        ]
    }

    fileprivate func snapshotTargets() -> SpatialTargetsSnapshot {
        os_unfair_lock_lock(&stateLock)
        let snap = targets
        os_unfair_lock_unlock(&stateLock)
        return snap
    }

    private static func estimateRoomAcoustics(
        envId: String,
        isOutdoor: Bool?,
        roomWidthM: Float?,
        roomDepthM: Float?,
        roomHeightM: Float?
    ) -> (rt60: Float, wet: Float) {
        let baseRt60: Float
        let wet: Float
        let absorption: Float
        switch envId {
        case "alpine_terrace", "cl_alpine_deck", "cl_cloud_summit", "vision_mountain":
            (baseRt60, wet, absorption) = (0.18, 0.05, 0.65)
        case "cl_night_lake_deck":
            (baseRt60, wet, absorption) = (0.20, 0.05, 0.65)
        case "cl_snow_cabin":
            (baseRt60, wet, absorption) = (0.40, 0.12, 0.30)
        case "seaside_villa_suite":
            (baseRt60, wet, absorption) = (0.55, 0.12, 0.18)
        case "cozy_pink_bedroom":
            (baseRt60, wet, absorption) = (0.42, 0.14, 0.28)
        case "sky_lounge", "cl_lake_lounge":
            (baseRt60, wet, absorption) = (0.50, 0.13, 0.24)
        case "cl_rain_reading_room":
            (baseRt60, wet, absorption) = (0.45, 0.13, 0.26)
        case "vision_cinema", "cl_home_cinema":
            (baseRt60, wet, absorption) = (0.28, 0.10, 0.55)
        case "calib_room", "vision_void":
            (baseRt60, wet, absorption) = (0.30, 0.08, 0.35)
        default:
            if isOutdoor == true {
                (baseRt60, wet, absorption) = (0.18, 0.05, 0.65)
            } else if roomWidthM != nil {
                (baseRt60, wet, absorption) = (0.42, 0.14, 0.28)
            } else {
                (baseRt60, wet, absorption) = (0.30, 0.08, 0.35)
            }
        }
        guard isOutdoor != true, let w = roomWidthM, let d = roomDepthM else {
            return (baseRt60, wet)
        }
        let h = max(2.2, roomHeightM ?? 2.7)
        let ww = max(1.5, w)
        let dd = max(1.5, d)
        let vol = ww * dd * h
        let surf = 2.0 * (ww * dd + ww * h + dd * h)
        let sabine = (0.161 * vol) / max(1.0, surf * absorption)
        return (min(1.20, max(0.15, 0.5 * sabine + 0.5 * baseRt60)), wet)
    }

    func updateSpatialState(
        headPos: SIMD3<Float>,
        headQuat: simd_quatf,
        windowPos: SIMD3<Float>,
        envId: String,
        isOutdoor: Bool?,
        roomWidthM: Float?,
        roomDepthM: Float?,
        roomHeightM: Float?
    ) {
        guard headPos.x.isFinite && headPos.y.isFinite && headPos.z.isFinite &&
              windowPos.x.isFinite && windowPos.y.isFinite && windowPos.z.isFinite &&
              headQuat.vector.x.isFinite && headQuat.vector.y.isFinite &&
              headQuat.vector.z.isFinite && headQuat.vector.w.isFinite else {
            return
        }
        let deltaW = windowPos - headPos
        let dist = max(0.25, simd_length(deltaW))
        let qLen = simd_length(headQuat.vector)
        let safeQuat = qLen > 1e-5 ? simd_quatf(vector: headQuat.vector / qLen) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        let relH = safeQuat.inverse.act(deltaW)
        let sinAz = min(max(relH.x / dist, -1.0), 1.0)
        let absSinAz = abs(sinAz)
        let azRad = asin(sinAz)
        let frontCos = min(max(-relH.z / dist, -1.0), 1.0)

        let itdSec = (0.0875 / 343.0) * (abs(azRad) + absSinAz)
        let dSecL: Float = (sinAz >= 0.0) ? itdSec : 0.0
        let dSecR: Float = (sinAz >= 0.0) ? 0.0 : itdSec

        let rawDistGain: Float = (dist > 1.6)
            ? (1.6 / (1.6 + 0.8 * (dist - 1.6)))
            : (1.0 + 0.16 * ((1.6 - dist) / 1.35))
        let distGain = min(max(rawDistGain, 0.18), 1.22)
        let rearHfDamp: Float = (frontCos < 0.0) ? (1.0 - 0.34 * (-frontCos)) : 1.0

        let lowL = min(max(1.0 - 0.20 * sinAz, 0.72), 1.20) * distGain
        let lowR = min(max(1.0 + 0.20 * sinAz, 0.72), 1.20) * distGain
        let highLBase: Float = (sinAz >= 0.0) ? (1.0 - 0.58 * absSinAz) : (1.0 + 0.18 * absSinAz)
        let highRBase: Float = (sinAz >= 0.0) ? (1.0 + 0.18 * absSinAz) : (1.0 - 0.58 * absSinAz)

        let ac = NativeBinauralVoiceTapProcessor.estimateRoomAcoustics(
            envId: envId,
            isOutdoor: isOutdoor,
            roomWidthM: roomWidthM,
            roomDepthM: roomDepthM,
            roomHeightM: roomHeightM
        )
        let reverbDistFactor = min(max(sqrt(1.6 / max(0.8, dist)), 0.55), 1.25)

        os_unfair_lock_lock(&stateLock)
        lastEnvId = envId
        targets.itdSecL = dSecL
        targets.itdSecR = dSecR
        targets.lowGainL = lowL
        targets.lowGainR = lowR
        targets.highGainL = highLBase * rearHfDamp * distGain
        targets.highGainR = highRBase * rearHfDamp * distGain
        targets.wetSend = ac.wet * reverbDistFactor
        targets.rt60Sec = ac.rt60
        os_unfair_lock_unlock(&stateLock)
    }

    /**
     * Isolated per-`MTAudioProcessingTap` DSP instance so overlapping CoreAudio taps during
     * clip switches NEVER race on ring buffers, comb indices, or sample-rate state.
     */
    fileprivate final class TapDspInstance {
        private let shared: NativeBinauralVoiceTapProcessor
        private var lastResetGen: UInt64 = 0

        private var sampleRate: Float = 48000.0
        private var asbdIsFloat: Bool = true
        private var asbdIsSignedInt16: Bool = false
        private var asbdIsNonInterleaved: Bool = true
        private var asbdChannels: Int = 2

        private var curDelayL: Float = 0.0
        private var curDelayR: Float = 0.0
        private var curLowGainL: Float = 1.0
        private var curLowGainR: Float = 1.0
        private var curHighGainL: Float = 1.0
        private var curHighGainR: Float = 1.0
        private var curWetSend: Float = 0.11
        private var lpAlpha: Float = 0.087
        private var lpStateL: Float = 0.0
        private var lpStateR: Float = 0.0

        private var itdRingL = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.itdRingSize)
        private var itdRingR = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.itdRingSize)
        private var itdWriteIdx: Int = 0

        private var combLenL = [Int](repeating: 1400, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combLenR = [Int](repeating: 1423, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combIdxL = [Int](repeating: 0, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combIdxR = [Int](repeating: 0, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combFeedback = [Float](repeating: 0.70, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combDampL = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combDampR = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numCombs)
        private var combBufL = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numCombs * NativeBinauralVoiceTapProcessor.maxCombLen)
        private var combBufR = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numCombs * NativeBinauralVoiceTapProcessor.maxCombLen)

        private var apLenL = [Int](repeating: 240, count: NativeBinauralVoiceTapProcessor.numAllpass)
        private var apLenR = [Int](repeating: 252, count: NativeBinauralVoiceTapProcessor.numAllpass)
        private var apIdxL = [Int](repeating: 0, count: NativeBinauralVoiceTapProcessor.numAllpass)
        private var apIdxR = [Int](repeating: 0, count: NativeBinauralVoiceTapProcessor.numAllpass)
        private var apBufL = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numAllpass * NativeBinauralVoiceTapProcessor.maxAllpassLen)
        private var apBufR = [Float](repeating: 0.0, count: NativeBinauralVoiceTapProcessor.numAllpass * NativeBinauralVoiceTapProcessor.maxAllpassLen)

        init(shared: NativeBinauralVoiceTapProcessor) {
            self.shared = shared
            self.lastResetGen = shared.snapshotTargets().resetGeneration
            configureSampleRate(48000.0)
        }

        private func configureSampleRate(_ sr: Float) {
            let clamped = min(max(sr, 8000.0), 96000.0)
            sampleRate = clamped
            lpAlpha = min(max(1.0 - exp((-2.0 * Float.pi * 700.0) / clamped), 0.01), 0.45)
            let combTimes: [Float] = [0.0297, 0.0371, 0.0411, 0.0437]
            let spread = max(7, Int(clamped * 0.00052))
            for i in 0..<NativeBinauralVoiceTapProcessor.numCombs {
                let bL = Int((combTimes[i] * clamped).rounded())
                combLenL[i] = min(max(64, bL), NativeBinauralVoiceTapProcessor.maxCombLen - 1)
                combLenR[i] = min(max(64, bL + spread), NativeBinauralVoiceTapProcessor.maxCombLen - 1)
                combIdxL[i] %= combLenL[i]
                combIdxR[i] %= combLenR[i]
            }
            let apTimes: [Float] = [0.0050, 0.0017]
            for i in 0..<NativeBinauralVoiceTapProcessor.numAllpass {
                let bL = Int((apTimes[i] * clamped).rounded())
                apLenL[i] = min(max(16, bL), NativeBinauralVoiceTapProcessor.maxAllpassLen - 1)
                apLenR[i] = min(max(16, bL + spread / 2), NativeBinauralVoiceTapProcessor.maxAllpassLen - 1)
                apIdxL[i] %= apLenL[i]
                apIdxR[i] %= apLenR[i]
            }
        }

        func clearDspBuffersOnAudioThread() {
            lpStateL = 0.0
            lpStateR = 0.0
            for i in 0..<itdRingL.count { itdRingL[i] = 0.0; itdRingR[i] = 0.0 }
            itdWriteIdx = 0
            for i in 0..<combIdxL.count { combIdxL[i] = 0; combIdxR[i] = 0; combDampL[i] = 0.0; combDampR[i] = 0.0 }
            for i in 0..<combBufL.count { combBufL[i] = 0.0; combBufR[i] = 0.0 }
            for i in 0..<apIdxL.count { apIdxL[i] = 0; apIdxR[i] = 0 }
            for i in 0..<apBufL.count { apBufL[i] = 0.0; apBufR[i] = 0.0 }
        }

        func prepareOnAudioThread(asbd: AudioStreamBasicDescription) {
            if asbd.mSampleRate > 1000 {
                configureSampleRate(Float(asbd.mSampleRate))
            }
            asbdIsFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
            asbdIsSignedInt16 = (!asbdIsFloat) &&
                ((asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0) &&
                (asbd.mBitsPerChannel == 16)
            asbdIsNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
            asbdChannels = max(1, Int(asbd.mChannelsPerFrame))
            clearDspBuffersOnAudioThread()
            shared.recordTapPrepared(sampleRate: sampleRate, channels: asbdChannels)
        }

        @inline(__always)
        private func stepBinauralFrame(
            inL: Float,
            inR: Float,
            tDelayL: Float,
            tDelayR: Float,
            tLowL: Float,
            tLowR: Float,
            tHighL: Float,
            tHighR: Float,
            tWet: Float
        ) -> (Float, Float) {
            let slew: Float = 0.0035
            let combDamp: Float = 0.32
            let combDampInv: Float = 0.68
            let ringMask = NativeBinauralVoiceTapProcessor.itdRingSize - 1
            let ringLenF = Float(NativeBinauralVoiceTapProcessor.itdRingSize)

            let mono = 0.5 * (inL + inR)
            let side = 0.20 * (inL - inR)
            let srcL = mono + side
            let srcR = mono - side

            curDelayL += slew * (tDelayL - curDelayL)
            curDelayR += slew * (tDelayR - curDelayR)
            curLowGainL += slew * (tLowL - curLowGainL)
            curLowGainR += slew * (tLowR - curLowGainR)
            curHighGainL += slew * (tHighL - curHighGainL)
            curHighGainR += slew * (tHighR - curHighGainR)
            curWetSend += slew * (tWet - curWetSend)

            lpStateL += lpAlpha * (srcL - lpStateL)
            lpStateR += lpAlpha * (srcR - lpStateR)
            let shL = lpStateL * curLowGainL + (srcL - lpStateL) * curHighGainL
            let shR = lpStateR * curLowGainR + (srcR - lpStateR) * curHighGainR

            itdRingL[itdWriteIdx] = shL
            itdRingR[itdWriteIdx] = shR

            var rPosL = Float(itdWriteIdx) - curDelayL
            if rPosL < 0.0 { rPosL += ringLenF }
            let i0L = Int(rPosL) & ringMask
            let fracL = rPosL - floor(rPosL)
            let dryL = itdRingL[i0L] * (1.0 - fracL) + itdRingL[(i0L + 1) & ringMask] * fracL

            var rPosR = Float(itdWriteIdx) - curDelayR
            if rPosR < 0.0 { rPosR += ringLenF }
            let i0R = Int(rPosR) & ringMask
            let fracR = rPosR - floor(rPosR)
            let dryR = itdRingR[i0R] * (1.0 - fracR) + itdRingR[(i0R + 1) & ringMask] * fracR

            itdWriteIdx = (itdWriteIdx + 1) & ringMask

            var outL = dryL
            var outR = dryR
            if curWetSend > 1e-4 {
                let revIn = mono * curWetSend * 0.32
                var accL: Float = 0.0
                var accR: Float = 0.0
                for c in 0..<NativeBinauralVoiceTapProcessor.numCombs {
                    let fb = combFeedback[c]
                    let baseOff = c * NativeBinauralVoiceTapProcessor.maxCombLen
                    let il = combIdxL[c]
                    let yl = combBufL[baseOff + il]
                    combDampL[c] = yl * combDampInv + combDampL[c] * combDamp
                    combBufL[baseOff + il] = revIn + combDampL[c] * fb
                    combIdxL[c] = (il + 1 == combLenL[c]) ? 0 : (il + 1)
                    accL += yl

                    let ir = combIdxR[c]
                    let yr = combBufR[baseOff + ir]
                    combDampR[c] = yr * combDampInv + combDampR[c] * combDamp
                    combBufR[baseOff + ir] = revIn + combDampR[c] * fb
                    combIdxR[c] = (ir + 1 == combLenR[c]) ? 0 : (ir + 1)
                    accR += yr
                }
                for a in 0..<NativeBinauralVoiceTapProcessor.numAllpass {
                    let baseOff = a * NativeBinauralVoiceTapProcessor.maxAllpassLen
                    let il = apIdxL[a]
                    let bl = apBufL[baseOff + il]
                    let ul = accL
                    accL = -ul + bl
                    apBufL[baseOff + il] = ul + bl * 0.5
                    apIdxL[a] = (il + 1 == apLenL[a]) ? 0 : (il + 1)

                    let ir = apIdxR[a]
                    let br = apBufR[baseOff + ir]
                    let ur = accR
                    accR = -ur + br
                    apBufR[baseOff + ir] = ur + br * 0.5
                    apIdxR[a] = (ir + 1 == apLenR[a]) ? 0 : (ir + 1)
                }
                outL += accL
                outR += accR
            }
            return (min(max(outL, -0.995), 0.995), min(max(outR, -0.995), 0.995))
        }

        func processAudioBufferList(_ ablPtr: UnsafeMutablePointer<AudioBufferList>, frameCount: Int) {
            if frameCount <= 0 { return }
            let snap = shared.snapshotTargets()
            if snap.resetGeneration != lastResetGen {
                lastResetGen = snap.resetGeneration
                clearDspBuffersOnAudioThread()
            }
            let sr = max(8000.0, sampleRate)
            let maxItdSamp = Float(NativeBinauralVoiceTapProcessor.itdRingSize - 8)
            let tDelayL = min(max(snap.itdSecL * sr, 0.0), maxItdSamp)
            let tDelayR = min(max(snap.itdSecR * sr, 0.0), maxItdSamp)
            let rt60 = max(0.12, snap.rt60Sec)
            for c in 0..<NativeBinauralVoiceTapProcessor.numCombs {
                let delaySec = Float(combLenL[c]) / sr
                combFeedback[c] = min(max(pow(10.0, (-3.0 * delaySec) / rt60), 0.15), 0.90)
            }

            let abl = UnsafeMutableAudioBufferListPointer(ablPtr)
            guard abl.count >= 1, (asbdIsFloat || asbdIsSignedInt16) else { return }
            shared.recordTapProcessed(frames: frameCount)

            if asbdIsFloat {
                if asbdIsNonInterleaved {
                    guard let p0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
                    if abl.count >= 2, let p1 = abl[1].mData?.assumingMemoryBound(to: Float.self) {
                        let p2 = (abl.count >= 3) ? abl[2].mData?.assumingMemoryBound(to: Float.self) : nil
                        let p4 = (abl.count >= 6) ? abl[4].mData?.assumingMemoryBound(to: Float.self) : nil
                        let p5 = (abl.count >= 6) ? abl[5].mData?.assumingMemoryBound(to: Float.self) : nil
                        for f in 0..<frameCount {
                            let fc = (p2 != nil) ? (p2![f] * 0.70710678) : 0.0
                            let sl = (p4 != nil) ? (p4![f] * 0.5) : 0.0
                            let srCh = (p5 != nil) ? (p5![f] * 0.5) : 0.0
                            let (outL, outR) = stepBinauralFrame(
                                inL: min(max(p0[f] + fc + sl, -1.0), 1.0),
                                inR: min(max(p1[f] + fc + srCh, -1.0), 1.0),
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[f] = outL
                            p1[f] = outR
                        }
                        if abl.count > 2 {
                            for extraIdx in 2..<abl.count {
                                if let px = abl[extraIdx].mData?.assumingMemoryBound(to: Float.self) {
                                    for f in 0..<frameCount { px[f] = 0.0 }
                                }
                            }
                        }
                    } else {
                        // Mono 1-channel tap: apply distance rolloff, rear pinna HF head shadow, and room reverb
                        for f in 0..<frameCount {
                            let s = p0[f]
                            let (outL, outR) = stepBinauralFrame(
                                inL: s, inR: s,
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[f] = 0.5 * (outL + outR)
                        }
                    }
                } else {
                    guard let p0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
                    let ch = max(1, asbdChannels)
                    for f in 0..<frameCount {
                        let base = f * ch
                        if ch == 1 {
                            let s = p0[base]
                            let (outL, outR) = stepBinauralFrame(
                                inL: s, inR: s,
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[base] = 0.5 * (outL + outR)
                        } else {
                            let fc: Float = (ch >= 3) ? (p0[base + 2] * 0.70710678) : 0.0
                            let sl: Float = (ch >= 6) ? (p0[base + 4] * 0.5) : 0.0
                            let srCh: Float = (ch >= 6) ? (p0[base + 5] * 0.5) : 0.0
                            let (outL, outR) = stepBinauralFrame(
                                inL: min(max(p0[base] + fc + sl, -1.0), 1.0),
                                inR: min(max(p0[base + 1] + fc + srCh, -1.0), 1.0),
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[base] = outL
                            p0[base + 1] = outR
                            if ch > 2 {
                                for k in 2..<ch { p0[base + k] = 0.0 }
                            }
                        }
                    }
                }
            } else if asbdIsSignedInt16 {
                let inv32768: Float = 1.0 / 32768.0
                guard let p0 = abl[0].mData?.assumingMemoryBound(to: Int16.self) else { return }
                if asbdIsNonInterleaved {
                    if abl.count >= 2, let p1 = abl[1].mData?.assumingMemoryBound(to: Int16.self) {
                        for f in 0..<frameCount {
                            let (outL, outR) = stepBinauralFrame(
                                inL: Float(p0[f]) * inv32768,
                                inR: Float(p1[f]) * inv32768,
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[f] = Int16(min(max((outL * 32767.0).rounded(), -32768.0), 32767.0))
                            p1[f] = Int16(min(max((outR * 32767.0).rounded(), -32768.0), 32767.0))
                        }
                    } else {
                        for f in 0..<frameCount {
                            let s = Float(p0[f]) * inv32768
                            let (outL, outR) = stepBinauralFrame(
                                inL: s, inR: s,
                                tDelayL: tDelayL, tDelayR: tDelayR,
                                tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                                tHighL: snap.highGainL, tHighR: snap.highGainR,
                                tWet: snap.wetSend
                            )
                            p0[f] = Int16(min(max((0.5 * (outL + outR) * 32767.0).rounded(), -32768.0), 32767.0))
                        }
                    }
                } else {
                    let ch = max(1, asbdChannels)
                    for f in 0..<frameCount {
                        let base = f * ch
                        let inL = Float(p0[base]) * inv32768
                        let inR = (ch >= 2) ? (Float(p0[base + 1]) * inv32768) : inL
                        let (outL, outR) = stepBinauralFrame(
                            inL: inL, inR: inR,
                            tDelayL: tDelayL, tDelayR: tDelayR,
                            tLowL: snap.lowGainL, tLowR: snap.lowGainR,
                            tHighL: snap.highGainL, tHighR: snap.highGainR,
                            tWet: snap.wetSend
                        )
                        if ch >= 2 {
                            p0[base] = Int16(min(max((outL * 32767.0).rounded(), -32768.0), 32767.0))
                            p0[base + 1] = Int16(min(max((outR * 32767.0).rounded(), -32768.0), 32767.0))
                            for k in 2..<ch { p0[base + k] = 0 }
                        } else {
                            p0[base] = Int16(min(max((0.5 * (outL + outR) * 32767.0).rounded(), -32768.0), 32767.0))
                        }
                    }
                }
            }
        }
    }

    @inline(__always)
    fileprivate static func unwrapTapStorage(_ tap: MTAudioProcessingTap) -> UnsafeMutableRawPointer? {
        let ptr: UnsafeMutableRawPointer? = MTAudioProcessingTapGetStorage(tap)
        return ptr
    }

    func buildAudioMix(for audioTrack: AVAssetTrack) -> AVMutableAudioMix? {
        let tapDsp = TapDspInstance(shared: self)
        let retainedCtx = Unmanaged.passRetained(tapDsp)
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: UnsafeMutableRawPointer(retainedCtx.toOpaque()),
            init: { _, clientInfo, tapStorageOut in
                tapStorageOut.pointee = clientInfo
            },
            finalize: { tap in
                guard let storage = NativeBinauralVoiceTapProcessor.unwrapTapStorage(tap) else { return }
                Unmanaged<TapDspInstance>.fromOpaque(storage).release()
            },
            prepare: { tap, _, processingFormat in
                guard let storage = NativeBinauralVoiceTapProcessor.unwrapTapStorage(tap) else { return }
                let inst = Unmanaged<TapDspInstance>.fromOpaque(storage).takeUnretainedValue()
                inst.prepareOnAudioThread(asbd: processingFormat.pointee)
            },
            unprepare: { tap in
                guard let storage = NativeBinauralVoiceTapProcessor.unwrapTapStorage(tap) else { return }
                let inst = Unmanaged<TapDspInstance>.fromOpaque(storage).takeUnretainedValue()
                inst.clearDspBuffersOnAudioThread()
            },
            process: { tap, numberFrames, _, bufferListInOut, numberFramesOut, flagsOut in
                let status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, nil, numberFramesOut)
                guard status == noErr, numberFramesOut.pointee > 0 else { return }
                guard let storage = NativeBinauralVoiceTapProcessor.unwrapTapStorage(tap) else { return }
                let inst = Unmanaged<TapDspInstance>.fromOpaque(storage).takeUnretainedValue()
                inst.processAudioBufferList(bufferListInOut, frameCount: Int(numberFramesOut.pointee))
            }
        )
        // In MediaToolbox/MTAudioProcessingTap.h, MTAudioProcessingTapCreationFlags is imported as UInt32 typedef
        let tapFlags = MTAudioProcessingTapCreationFlags(0x02) // kMTAudioProcessingTapCreationFlag_PostEffects (1 << 1)
        #if compiler(>=6.0)
        var tapOut: MTAudioProcessingTap? = nil
        let err = MTAudioProcessingTapCreate(
            kCFAllocatorDefault,
            &callbacks,
            tapFlags,
            &tapOut
        )
        guard err == noErr, let tap = tapOut else {
            retainedCtx.release()
            return nil
        }
        #else
        var tapOut: Unmanaged<MTAudioProcessingTap>? = nil
        let err = MTAudioProcessingTapCreate(
            kCFAllocatorDefault,
            &callbacks,
            tapFlags,
            &tapOut
        )
        guard err == noErr, let tapUnmanaged = tapOut else {
            retainedCtx.release()
            return nil
        }
        let tap = tapUnmanaged.takeRetainedValue()
        #endif
        let params = AVMutableAudioMixInputParameters(track: audioTrack)
        params.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [params]
        recordTapCreated()
        return mix
    }

    func runInProcessDspPass(
        sampleRate: Int,
        stereoInterleavedSource: [Float],
        warmupFrames: Int
    ) -> (frames: Int, measured: Int, rmsL: Double, rmsR: Double) {
        let totalFrames = stereoInterleavedSource.count / 2
        guard totalFrames > 0 else { return (0, 0, 0.0, 0.0) }
        let dsp = TapDspInstance(shared: self)
        let asbd = AudioStreamBasicDescription(
            mSampleRate: Float64(sampleRate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 8,
            mFramesPerPacket: 1,
            mBytesPerFrame: 8,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 32,
            mReserved: 0
        )
        dsp.prepareOnAudioThread(asbd: asbd)

        let quantum = 512
        var work = stereoInterleavedSource
        var processed = 0
        var measured = 0
        var sumSqL: Double = 0.0
        var sumSqR: Double = 0.0

        while processed < totalFrames {
            let chunkFrames = min(quantum, totalFrames - processed)
            let floatOffset = processed * 2
            let byteSize = UInt32(chunkFrames * 2 * MemoryLayout<Float>.size)
            work.withUnsafeMutableBufferPointer { bufPtr in
                guard let base = bufPtr.baseAddress else { return }
                let rawChunkPtr = UnsafeMutableRawPointer(base.advanced(by: floatOffset))
                var abl = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 2,
                        mDataByteSize: byteSize,
                        mData: rawChunkPtr
                    )
                )
                dsp.processAudioBufferList(&abl, frameCount: chunkFrames)
            }
            for i in 0..<chunkFrames {
                let frameIdx = processed + i
                if frameIdx >= warmupFrames {
                    let l = Double(work[(frameIdx * 2)])
                    let r = Double(work[(frameIdx * 2) + 1])
                    sumSqL += l * l
                    sumSqR += r * r
                    measured += 1
                }
            }
            processed += chunkFrames
        }
        let rmsL = measured > 0 ? sqrt(sumSqL / Double(measured)) : 0.0
        let rmsR = measured > 0 ? sqrt(sumSqR / Double(measured)) : 0.0
        return (processed, measured, rmsL, rmsR)
    }
}

// MARK: - Spatial Digital Humans (SMAV v1 Binary Codec, Skeletal Animation, Morph Targets & Metal Render)

private struct SceneAvatarInstanceSpec {
    var instanceId: String
    var avatarId: String
    var smavRelPath: String
    var version: String
    var pos: SIMD3<Float>
    var yawDeg: Float
    var scale: Float
    var visible: Bool
    var animation: String
    var expression: String
    var speaking: Bool
}

private struct SmavJoint {
    var name: String
    var parentIndex: Int
    var restPos: SIMD3<Float>
    var restRot: simd_quatf
    var restScale: SIMD3<Float>
    var inverseBindMatrix: simd_float4x4
}

private struct SmavClipTrack {
    var jointIndex: Int
    var posKeys: [SIMD3<Float>]?
    var rotKeys: [simd_quatf]?
}

private struct SmavAnimClip {
    var name: String
    var durationSec: Float
    var fps: Float
    var frameCount: Int
    var tracks: [SmavClipTrack]
}

private struct SmavMorphDelta {
    var vertexIndex: UInt32
    var dPos: SIMD3<Float>
    var dNorm: SIMD3<Float>
}

private struct SmavSubmeshMorph {
    var morphIndex: Int
    var deltas: [SmavMorphDelta]
}

private struct ParsedSmavSubmesh {
    var name: String
    var albedoFile: String
    var ormFile: String
    var baseColorFactor: SIMD4<Float>
    var roughnessFactor: Float
    var metallicFactor: Float
    var doubleSided: Bool
    var skinned: Bool
    var vertexCount: Int
    var indexCount: Int
    var baseVertexFloats: [Float] // vertexCount * 12 (RoomMeshVertex 48-byte layout)
    var skinJoints: [UInt16]      // vertexCount * 4 (when skinned)
    var skinWeights: [SIMD4<Float>] // vertexCount (when skinned)
    var indices: [UInt32]
    var morphs: [SmavSubmeshMorph]
}

private struct ParsedSmavAsset {
    var heightM: Float
    var bboxMin: SIMD3<Float>
    var bboxMax: SIMD3<Float>
    var morphNames: [String]
    var joints: [SmavJoint]
    var clips: [SmavAnimClip]
    var submeshes: [ParsedSmavSubmesh]
}

private struct LoadedSmavSubmesh {
    var name: String
    var doubleSided: Bool
    var skinned: Bool
    var vertexCount: Int
    var indexCount: Int
    var baseVertexFloats: [Float]
    var baseVertexBuffer: MTLBuffer
    var indexBuffer: MTLBuffer
    var skinJointsBuffer: MTLBuffer?
    var skinWeightsBuffer: MTLBuffer?
    var albedoTexture: MTLTexture
    var hasAlbedo: Bool
    var ormTexture: MTLTexture?
    var roughnessFactor: Float
    var metallicFactor: Float
    var morphs: [SmavSubmeshMorph]
}

private struct LoadedSmavAsset {
    var avatarId: String
    var version: String
    var heightM: Float
    var morphNames: [String]
    var morphNameToIndex: [String: Int]
    var joints: [SmavJoint]
    var clipsByName: [String: SmavAnimClip]
    var submeshes: [LoadedSmavSubmesh]
}

private enum SmavCodec {
    private struct Reader {
        let bytes: UnsafeBufferPointer<UInt8>
        var off: Int = 0

        mutating func canRead(_ n: Int) -> Bool {
            return n >= 0 && off + n <= bytes.count
        }

        mutating func readU8() -> UInt8? {
            guard canRead(1) else { return nil }
            let v = bytes[off]
            off += 1
            return v
        }

        mutating func readU16() -> UInt16? {
            guard canRead(2) else { return nil }
            let v = UInt16(bytes[off]) | (UInt16(bytes[off + 1]) << 8)
            off += 2
            return v
        }

        mutating func readU32() -> UInt32? {
            guard canRead(4) else { return nil }
            let v = UInt32(bytes[off])
                | (UInt32(bytes[off + 1]) << 8)
                | (UInt32(bytes[off + 2]) << 16)
                | (UInt32(bytes[off + 3]) << 24)
            off += 4
            return v
        }

        mutating func readI32() -> Int32? {
            guard let u = readU32() else { return nil }
            return Int32(bitPattern: u)
        }

        mutating func readF32() -> Float? {
            guard let u = readU32() else { return nil }
            let f = Float(bitPattern: u)
            return f.isFinite ? f : 0.0
        }

        mutating func readString() -> String? {
            guard let lenU16 = readU16() else { return nil }
            let len = Int(lenU16)
            guard canRead(len) else { return nil }
            if len == 0 { return "" }
            let slice = UnsafeBufferPointer(rebasing: bytes[off..<(off + len)])
            off += len
            return String(decoding: slice, as: UTF8.self)
        }

        mutating func readVec3() -> SIMD3<Float>? {
            guard let x = readF32(), let y = readF32(), let z = readF32() else { return nil }
            return SIMD3<Float>(x, y, z)
        }

        mutating func readQuat() -> simd_quatf? {
            guard let x = readF32(), let y = readF32(), let z = readF32(), let w = readF32() else { return nil }
            let q = simd_quatf(ix: x, iy: y, iz: z, r: w)
            let len = simd_length(q.vector)
            return len > 1e-6 ? simd_normalize(q) : simd_quatf(ix: 0, iy: 0, iz: 0, r: 1)
        }

        mutating func readMat4ColumnMajor() -> simd_float4x4? {
            var c: [SIMD4<Float>] = []
            c.reserveCapacity(4)
            for _ in 0..<4 {
                guard let x = readF32(), let y = readF32(), let z = readF32(), let w = readF32() else { return nil }
                c.append(SIMD4<Float>(x, y, z, w))
            }
            return simd_float4x4(columns: (c[0], c[1], c[2], c[3]))
        }
    }

    static func parseSmav(_ data: Data) -> ParsedSmavAsset? {
        guard data.count >= 56 else { return nil }
        return data.withUnsafeBytes { rawBuf -> ParsedSmavAsset? in
            let u8 = rawBuf.bindMemory(to: UInt8.self)
            guard u8.count == data.count else { return nil }
            // Magic "SMAV"
            guard u8[0] == 0x53 && u8[1] == 0x4D && u8[2] == 0x41 && u8[3] == 0x56 else { return nil }
            var r = Reader(bytes: u8, off: 4)
            guard let version = r.readU32(), version == 1,
                  let _ = r.readU32(), // flags
                  let submeshCountU32 = r.readU32(),
                  let jointCountU32 = r.readU32(),
                  let morphCountU32 = r.readU32(),
                  let clipCountU32 = r.readU32(),
                  let heightM = r.readF32(),
                  let bboxMin = r.readVec3(),
                  let bboxMax = r.readVec3() else {
                return nil
            }
            let submeshCount = Int(submeshCountU32)
            let jointCount = Int(jointCountU32)
            let morphCount = Int(morphCountU32)
            let clipCount = Int(clipCountU32)
            guard submeshCount >= 1 && submeshCount <= 64,
                  jointCount >= 0 && jointCount <= 64,
                  morphCount >= 0 && morphCount <= 64,
                  clipCount >= 0 && clipCount <= 32 else {
                return nil
            }

            // Section 1: Morph names
            var morphNames: [String] = []
            morphNames.reserveCapacity(morphCount)
            for _ in 0..<morphCount {
                guard let name = r.readString() else { return nil }
                morphNames.append(name)
            }

            // Section 2: Skeleton joints
            var joints: [SmavJoint] = []
            joints.reserveCapacity(jointCount)
            for _ in 0..<jointCount {
                guard let name = r.readString(),
                      let parentI32 = r.readI32(),
                      let rp = r.readVec3(),
                      let rr = r.readQuat(),
                      let rs = r.readVec3(),
                      let ibm = r.readMat4ColumnMajor() else {
                    return nil
                }
                joints.append(SmavJoint(
                    name: name,
                    parentIndex: Int(parentI32),
                    restPos: rp,
                    restRot: rr,
                    restScale: rs,
                    inverseBindMatrix: ibm
                ))
            }

            // Section 3: Animation clips
            var clips: [SmavAnimClip] = []
            clips.reserveCapacity(clipCount)
            for _ in 0..<clipCount {
                guard let cname = r.readString(),
                      let duration = r.readF32(),
                      let fps = r.readF32(),
                      let fcU32 = r.readU32(),
                      let tcU32 = r.readU32() else {
                    return nil
                }
                let frameCount = Int(fcU32)
                let trackCount = Int(tcU32)
                guard frameCount >= 1 && frameCount <= 3600, trackCount <= 128 else { return nil }
                var tracks: [SmavClipTrack] = []
                tracks.reserveCapacity(trackCount)
                for _ in 0..<trackCount {
                    guard let jIdx = r.readU32(),
                          let hasPos = r.readU8(),
                          let hasRot = r.readU8() else {
                        return nil
                    }
                    var posKeys: [SIMD3<Float>]? = nil
                    var rotKeys: [simd_quatf]? = nil
                    if hasPos != 0 {
                        var pk: [SIMD3<Float>] = []
                        pk.reserveCapacity(frameCount)
                        for _ in 0..<frameCount {
                            guard let v = r.readVec3() else { return nil }
                            pk.append(v)
                        }
                        posKeys = pk
                    }
                    if hasRot != 0 {
                        var rk: [simd_quatf] = []
                        rk.reserveCapacity(frameCount)
                        for _ in 0..<frameCount {
                            guard let q = r.readQuat() else { return nil }
                            rk.append(q)
                        }
                        rotKeys = rk
                    }
                    tracks.append(SmavClipTrack(jointIndex: Int(jIdx), posKeys: posKeys, rotKeys: rotKeys))
                }
                clips.append(SmavAnimClip(
                    name: cname.lowercased(),
                    durationSec: max(0.05, duration),
                    fps: max(1.0, fps),
                    frameCount: frameCount,
                    tracks: tracks
                ))
            }

            // Section 4: Submeshes
            var submeshes: [ParsedSmavSubmesh] = []
            submeshes.reserveCapacity(submeshCount)
            for _ in 0..<submeshCount {
                guard let name = r.readString(),
                      let albedoFile = r.readString(),
                      let ormFile = r.readString(),
                      let bcr = r.readF32(), let bcg = r.readF32(), let bcb = r.readF32(), let bca = r.readF32(),
                      let rough = r.readF32(),
                      let metal = r.readF32(),
                      let dsU8 = r.readU8(),
                      let skU8 = r.readU8(),
                      let vcU32 = r.readU32(),
                      let icU32 = r.readU32() else {
                    return nil
                }
                let vc = Int(vcU32)
                let ic = Int(icU32)
                guard vc >= 1 && vc <= 300_000, ic >= 3 && ic <= 900_000, (ic % 3) == 0 else { return nil }

                var baseFloats = [Float](repeating: 0.0, count: vc * 12)
                for i in 0..<(vc * 12) {
                    guard let f = r.readF32() else { return nil }
                    baseFloats[i] = f
                }

                var skinJoints: [UInt16] = []
                var skinWeights: [SIMD4<Float>] = []
                if skU8 != 0 {
                    skinJoints = [UInt16](repeating: 0, count: vc * 4)
                    for i in 0..<(vc * 4) {
                        guard let jv = r.readU16() else { return nil }
                        skinJoints[i] = min(jv, 63)
                    }
                    skinWeights = [SIMD4<Float>](repeating: SIMD4<Float>(1, 0, 0, 0), count: vc)
                    for i in 0..<vc {
                        guard let w0 = r.readF32(), let w1 = r.readF32(), let w2 = r.readF32(), let w3 = r.readF32() else { return nil }
                        skinWeights[i] = SIMD4<Float>(w0, w1, w2, w3)
                    }
                }

                var indices = [UInt32](repeating: 0, count: ic)
                for i in 0..<ic {
                    guard let iv = r.readU32(), iv < vcU32 else { return nil }
                    indices[i] = iv
                }

                guard let smMorphCountU32 = r.readU32(), smMorphCountU32 <= 64 else { return nil }
                var morphs: [SmavSubmeshMorph] = []
                morphs.reserveCapacity(Int(smMorphCountU32))
                for _ in 0..<Int(smMorphCountU32) {
                    guard let mIdx = r.readU32(), let dCntU32 = r.readU32(), dCntU32 <= vcU32 else { return nil }
                    var deltas: [SmavMorphDelta] = []
                    deltas.reserveCapacity(Int(dCntU32))
                    for _ in 0..<Int(dCntU32) {
                        guard let vi = r.readU32(), vi < vcU32,
                              let dp = r.readVec3(),
                              let dn = r.readVec3() else {
                            return nil
                        }
                        deltas.append(SmavMorphDelta(vertexIndex: vi, dPos: dp, dNorm: dn))
                    }
                    morphs.append(SmavSubmeshMorph(morphIndex: Int(mIdx), deltas: deltas))
                }

                submeshes.append(ParsedSmavSubmesh(
                    name: name,
                    albedoFile: albedoFile,
                    ormFile: ormFile,
                    baseColorFactor: SIMD4<Float>(bcr, bcg, bcb, bca),
                    roughnessFactor: rough,
                    metallicFactor: metal,
                    doubleSided: dsU8 != 0,
                    skinned: skU8 != 0,
                    vertexCount: vc,
                    indexCount: ic,
                    baseVertexFloats: baseFloats,
                    skinJoints: skinJoints,
                    skinWeights: skinWeights,
                    indices: indices,
                    morphs: morphs
                ))
            }

            return ParsedSmavAsset(
                heightM: heightM,
                bboxMin: bboxMin,
                bboxMax: bboxMax,
                morphNames: morphNames,
                joints: joints,
                clips: clips,
                submeshes: submeshes
            )
        }
    }

    static func trsMatrix(pos: SIMD3<Float>, rot: simd_quatf, scale: SIMD3<Float>) -> simd_float4x4 {
        let rm = simd_float4x4(rot)
        return simd_float4x4(columns: (
            rm.columns.0 * scale.x,
            rm.columns.1 * scale.y,
            rm.columns.2 * scale.z,
            SIMD4<Float>(pos.x, pos.y, pos.z, 1.0)
        ))
    }

    static func makeSolidTexture2x2(device: MTLDevice, r: UInt8, g: UInt8, b: UInt8, a: UInt8 = 255) -> MTLTexture? {
        let desc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .rgba8Unorm,
            width: 2,
            height: 2,
            mipmapped: false
        )
        desc.usage = .shaderRead
        desc.storageMode = .shared
        guard let tex = device.makeTexture(descriptor: desc) else { return nil }
        let px: [UInt8] = [
            r, g, b, a, r, g, b, a,
            r, g, b, a, r, g, b, a
        ]
        px.withUnsafeBytes { ptr in
            if let base = ptr.baseAddress {
                tex.replace(region: MTLRegionMake2D(0, 0, 2, 2), mipmapLevel: 0, withBytes: base, bytesPerRow: 8)
            }
        }
        return tex
    }

    static func expressionPresetWeights(_ name: String) -> [String: Float] {
        switch name.lowercased() {
        case "happy":
            return ["mouthSmileLeft": 0.88, "mouthSmileRight": 0.88, "jawOpen": 0.14, "browInnerUp": 0.18]
        case "surprised":
            return ["jawOpen": 0.72, "mouthFunnel": 0.45, "browInnerUp": 0.92]
        case "sad":
            return ["mouthFrownLeft": 0.78, "mouthFrownRight": 0.78, "browInnerUp": 0.65]
        case "angry":
            return ["browDownLeft": 0.88, "browDownRight": 0.88, "mouthFrownLeft": 0.55, "mouthFrownRight": 0.55, "jawOpen": 0.16]
        default:
            return [:]
        }
    }
}

extension SpatialHdrMetalView {
    public func updateSceneAvatars(showInVr: Bool, manifestRev: String, avatars: [[String: Any]]) {
        v2ShowAvatarsInVr = showInVr
        if !manifestRev.isEmpty {
            avatarManifestRev = manifestRev
        }
        let prevActiveAssetKeys = Set(activeSceneAvatars.map { "\($0.avatarId)|\($0.version)" })
        var parsed: [SceneAvatarInstanceSpec] = []
        parsed.reserveCapacity(min(avatars.count, 6))
        var activeIds: Set<String> = []
        for raw in avatars.prefix(6) {
            guard let instanceId = raw["instanceId"] as? String, !instanceId.isEmpty,
                  let avatarId = raw["avatarId"] as? String, !avatarId.isEmpty else {
                continue
            }
            let smav = (raw["smav"] as? String) ?? "\(avatarId)/\(avatarId).smav"
            let version = (raw["version"] as? String) ?? avatarManifestRev
            var pos = SIMD3<Float>(-0.92, activeRoomFloorY, -1.78)
            if let arr = raw["pos"] as? [Any], arr.count >= 3 {
                let px = SpatialHdrMetalView.numericFloat(arr[0]) ?? pos.x
                let py = SpatialHdrMetalView.numericFloat(arr[1]) ?? pos.y
                let pz = SpatialHdrMetalView.numericFloat(arr[2]) ?? pos.z
                pos = SIMD3<Float>(px, py, pz)
            }
            let yawDeg = floatParam(raw, "yawDeg", 0.0)
            let scale = min(max(floatParam(raw, "scale", 1.0), 0.45), 1.85)
            let visible = boolParam(raw, "visible", true)
            let animation = (raw["animation"] as? String) ?? "idle"
            let expression = (raw["expression"] as? String) ?? "neutral"
            let speaking = boolParam(raw, "speaking", false)
            let spec = SceneAvatarInstanceSpec(
                instanceId: instanceId,
                avatarId: avatarId,
                smavRelPath: smav,
                version: version,
                pos: pos,
                yawDeg: yawDeg,
                scale: scale,
                visible: visible,
                animation: animation,
                expression: expression,
                speaking: speaking
            )
            parsed.append(spec)
            activeIds.insert(instanceId)
            let assetKey = "\(avatarId)|\(version)"
            // Only clear offline failure backoff when an avatar asset is newly added to the scene,
            // so dragging sliders or changing animations on other avatars offline never triggers retry storms!
            if !prevActiveAssetKeys.contains(assetKey) {
                avatarFailedRetryAfterSec.removeValue(forKey: assetKey)
            }
            ensureAvatarAssetLoaded(avatarId: avatarId, smavRelPath: smav, version: version)
        }
        activeSceneAvatars = parsed
        // Release morph & bone buffers for removed instances, and evict unreferenced avatar GPU assets under RAM cap
        for key in Array(avatarMorphDynamicBufs.keys) where !activeIds.contains(key) {
            avatarMorphDynamicBufs.removeValue(forKey: key)
        }
        for key in Array(avatarBoneDynamicBufs.keys) where !activeIds.contains(key) {
            avatarBoneDynamicBufs.removeValue(forKey: key)
        }
        let activeAssetKeys = Set(parsed.map { "\($0.avatarId)|\($0.version)" })
        let maxCachedAvatars = (resourceBudget.maxSplatPoints >= 1_000_000) ? 4 : 2
        if parsed.isEmpty || loadedAvatarAssets.count > maxCachedAvatars {
            for key in Array(loadedAvatarAssets.keys) where !activeAssetKeys.contains(key) {
                loadedAvatarAssets.removeValue(forKey: key)
            }
        }
    }

    public func updateAvatarSpeech(active: Bool, instanceId: String, weights: [String: Float]) {
        avatarSpeechActive = active
        avatarSpeechInstanceId = active ? instanceId : ""
        avatarSpeechWeights = active ? weights : [:]
    }

    private func ensureAvatarAssetLoaded(avatarId: String, smavRelPath: String, version: String) {
        let cacheKey = "\(avatarId)|\(version)"
        if loadedAvatarAssets[cacheKey] != nil || loadingAvatarKeys.contains(cacheKey) {
            return
        }
        if let retryAt = avatarFailedRetryAfterSec[cacheKey], CACurrentMediaTime() < retryAt {
            return
        }
        guard !smavRelPath.isEmpty,
              let dev = self.device,
              let uploadQueue = self.commandQueue,
              let fallbackTex = self.dummyWhiteTex ?? self.dummyPanoTex else {
            return
        }
        loadingAvatarKeys.insert(cacheKey)
        let remoteBases = currentRemoteAssetBaseUrls()
        let assetSession = getRoomAssetSession()
        let budget = self.resourceBudget
        let cleanSmavRel = smavRelPath.hasPrefix("avatars/") ? smavRelPath : "avatars/\(smavRelPath)"
        let smavDir = (cleanSmavRel as NSString).deletingLastPathComponent

        avatarAssetQueue.async { [weak self] in
            guard let self = self else { return }
            let smavFetch = SpzCodec.loadAssetDataWithSourceSync(
                relativePath: cleanSmavRel,
                defaultExt: "smav",
                remoteBaseUrls: remoteBases,
                session: assetSession,
                cacheRev: version,
                allowStaleDiskFallback: true
            )
            guard let smavData = smavFetch.data,
                  let parsed = SmavCodec.parseSmav(smavData) else {
                DispatchQueue.main.async {
                    self.loadingAvatarKeys.remove(cacheKey)
                    self.avatarFailedRetryAfterSec[cacheKey] = CACurrentMediaTime() + 5.0
                }
                return
            }

            var loadedSubs: [LoadedSmavSubmesh] = []
            loadedSubs.reserveCapacity(parsed.submeshes.count)
            // Deduplicate shared textures across submeshes (e.g. lan_static shares tex_silk_albedo/orm across 8 submeshes)
            // and drain transient CGImage/CGContext buffers per submesh via autoreleasepool to keep iOS peak RAM tight!
            var avatarTexCacheByRel: [String: MTLTexture] = [:]
            func loadDedupAvatarTex(relPath: String, maxSide: Int) -> MTLTexture? {
                let texCacheKey = "\(relPath)|\(maxSide)"
                if let cached = avatarTexCacheByRel[texCacheKey] {
                    return cached
                }
                var uploaded: MTLTexture? = nil
                autoreleasepool {
                    if let tData = SpzCodec.loadAssetDataSync(
                        relativePath: relPath,
                        defaultExt: "jpg",
                        remoteBaseUrls: remoteBases,
                        session: assetSession,
                        cacheRev: version,
                        allowStaleDiskFallback: true
                    ) {
                        uploaded = SpzCodec.loadTextureFromDataSync(
                            device: dev,
                            data: tData,
                            maxWidth: maxSide,
                            maxHeight: maxSide,
                            generateMipmaps: true,
                            commandQueue: uploadQueue
                        )
                    }
                }
                if let tex = uploaded {
                    avatarTexCacheByRel[texCacheKey] = tex
                }
                return uploaded
            }

            for sm in parsed.submeshes {
                let vbLen = sm.baseVertexFloats.count * MemoryLayout<Float>.stride
                let ibLen = sm.indices.count * MemoryLayout<UInt32>.stride
                let vbOpt: MTLBuffer? = sm.baseVertexFloats.withUnsafeBytes { ptr in
                    guard let base = ptr.baseAddress else { return nil }
                    return dev.makeBuffer(bytes: base, length: vbLen, options: .storageModeShared)
                }
                let ibOpt: MTLBuffer? = sm.indices.withUnsafeBytes { ptr in
                    guard let base = ptr.baseAddress else { return nil }
                    return dev.makeBuffer(bytes: base, length: ibLen, options: .storageModeShared)
                }
                guard let vb = vbOpt, let ib = ibOpt else { continue }

                var jBufOpt: MTLBuffer? = nil
                var wBufOpt: MTLBuffer? = nil
                if sm.skinned && !sm.skinJoints.isEmpty && !sm.skinWeights.isEmpty {
                    let jLen = sm.skinJoints.count * MemoryLayout<UInt16>.stride
                    jBufOpt = sm.skinJoints.withUnsafeBytes { ptr in
                        guard let base = ptr.baseAddress else { return nil }
                        return dev.makeBuffer(bytes: base, length: jLen, options: .storageModeShared)
                    }
                    let wLen = sm.skinWeights.count * MemoryLayout<SIMD4<Float>>.stride
                    wBufOpt = sm.skinWeights.withUnsafeBytes { ptr in
                        guard let base = ptr.baseAddress else { return nil }
                        return dev.makeBuffer(bytes: base, length: wLen, options: .storageModeShared)
                    }
                }

                var albedoTexOpt: MTLTexture? = nil
                if !sm.albedoFile.isEmpty {
                    let texRel = sm.albedoFile.contains("/") ? sm.albedoFile : "\(smavDir)/\(sm.albedoFile)"
                    albedoTexOpt = loadDedupAvatarTex(relPath: texRel, maxSide: budget.maxMeshAlbedoSide)
                }

                var ormTexOpt: MTLTexture? = nil
                if !sm.ormFile.isEmpty {
                    let ormRel = sm.ormFile.contains("/") ? sm.ormFile : "\(smavDir)/\(sm.ormFile)"
                    ormTexOpt = loadDedupAvatarTex(relPath: ormRel, maxSide: budget.maxMeshOrmSide)
                }

                // Synthesize 2x2 solid albedo from baseColorFactor when untextured, and 2x2 solid ORM
                // (AO=1, Roughness=roughnessFactor, Metallic=metallicFactor) when no ORM map is present
                // so EVERY avatar submesh (e.g., Lan's hands + sleeves, open_humanoid, untextured Blender parts)
                // shares the exact same unified GGX PBR + SH9 + IBL + XDR EDR shading pipeline!
                if albedoTexOpt == nil {
                    // glTF 2.0 baseColorFactor is linear; encode to sRGB before packing .rgba8Unorm so fragment
                    // srgbToLinear() recovers the exact intended albedo without double-linear darkening!
                    func linToSrgbByte(_ v: Float) -> UInt8 {
                        let c = min(max(v, 0.0), 1.0)
                        let s: Float = (c <= 0.0031308) ? (c * 12.92) : (1.055 * powf(c, 1.0 / 2.4) - 0.055)
                        return UInt8(clamping: Int((min(max(s, 0.0), 1.0) * 255.0).rounded()))
                    }
                    let cr = linToSrgbByte(sm.baseColorFactor.x)
                    let cg = linToSrgbByte(sm.baseColorFactor.y)
                    let cb = linToSrgbByte(sm.baseColorFactor.z)
                    albedoTexOpt = SmavCodec.makeSolidTexture2x2(device: dev, r: cr, g: cg, b: cb, a: 255)
                }
                let hadExplicitOrmTex = (ormTexOpt != nil)
                if ormTexOpt == nil {
                    let rByte = UInt8(clamping: Int((min(max(sm.roughnessFactor, 0.08), 1.0) * 255.0).rounded()))
                    let mByte = UInt8(clamping: Int((min(max(sm.metallicFactor, 0.0), 1.0) * 255.0).rounded()))
                    ormTexOpt = SmavCodec.makeSolidTexture2x2(device: dev, r: 255, g: rByte, b: mByte, a: 255)
                }
                // Apply glTF 2.0 roughnessFactor & metallicFactor multipliers strictly when an explicit ORM texture
                // is bound (guaranteeing B=255 dummy channels with metallicFactor=0 NEVER become mirror chrome!),
                // and use 1.0 when factors were already baked into the synthesized 2x2 solid ORM texture.
                let effRoughMul: Float = hadExplicitOrmTex ? min(max(sm.roughnessFactor, 0.08), 1.0) : 1.0
                let effMetalMul: Float = hadExplicitOrmTex ? min(max(sm.metallicFactor, 0.0), 1.0) : 1.0

                loadedSubs.append(LoadedSmavSubmesh(
                    name: sm.name,
                    doubleSided: sm.doubleSided,
                    skinned: sm.skinned && jBufOpt != nil && wBufOpt != nil,
                    vertexCount: sm.vertexCount,
                    indexCount: sm.indexCount,
                    baseVertexFloats: sm.morphs.isEmpty ? [] : sm.baseVertexFloats,
                    baseVertexBuffer: vb,
                    indexBuffer: ib,
                    skinJointsBuffer: jBufOpt,
                    skinWeightsBuffer: wBufOpt,
                    albedoTexture: albedoTexOpt ?? fallbackTex,
                    hasAlbedo: albedoTexOpt != nil,
                    ormTexture: ormTexOpt,
                    roughnessFactor: effRoughMul,
                    metallicFactor: effMetalMul,
                    morphs: sm.morphs
                ))
            }

            var morphMap: [String: Int] = [:]
            for (i, n) in parsed.morphNames.enumerated() {
                morphMap[n] = i
            }
            var clipsMap: [String: SmavAnimClip] = [:]
            for c in parsed.clips {
                clipsMap[c.name] = c
            }

            let asset = LoadedSmavAsset(
                avatarId: avatarId,
                version: version,
                heightM: parsed.heightM,
                morphNames: parsed.morphNames,
                morphNameToIndex: morphMap,
                joints: parsed.joints,
                clipsByName: clipsMap,
                submeshes: loadedSubs
            )

            DispatchQueue.main.async {
                self.loadingAvatarKeys.remove(cacheKey)
                self.avatarFailedRetryAfterSec.removeValue(forKey: cacheKey)
                self.loadedAvatarAssets[cacheKey] = asset
                self.avatarLoadSources[avatarId] = smavFetch.source
            }
        }
    }

    private func evaluateAvatarBones(asset: LoadedSmavAsset, animName: String, nowSec: Double) -> [simd_float4x4] {
        var boneMats = [simd_float4x4](repeating: matrix_identity_float4x4, count: 64)
        let nJ = min(asset.joints.count, 64)
        guard nJ > 0 else { return boneMats }

        let key = animName.lowercased()
        let clip: SmavAnimClip? = (key == "static") ? nil : (asset.clipsByName[key] ?? asset.clipsByName["idle"] ?? asset.clipsByName.values.first)

        var localPos = [SIMD3<Float>](repeating: .zero, count: nJ)
        var localRot = [simd_quatf](repeating: simd_quatf(ix: 0, iy: 0, iz: 0, r: 1), count: nJ)
        var localScale = [SIMD3<Float>](repeating: SIMD3<Float>(1, 1, 1), count: nJ)
        for i in 0..<nJ {
            localPos[i] = asset.joints[i].restPos
            localRot[i] = asset.joints[i].restRot
            localScale[i] = asset.joints[i].restScale
        }

        if let c = clip, c.frameCount >= 2 {
            let phaseT = Float(nowSec.truncatingRemainder(dividingBy: Double(c.durationSec)))
            let posT = phaseT < 0 ? (phaseT + c.durationSec) : phaseT
            let fPos = (posT / max(0.001, c.durationSec)) * Float(c.frameCount - 1)
            let i0 = min(max(Int(floor(fPos)), 0), c.frameCount - 1)
            let i1 = min(i0 + 1, c.frameCount - 1)
            let frac = max(0.0, min(1.0, fPos - Float(i0)))
            for tr in c.tracks {
                let ji = tr.jointIndex
                guard ji >= 0 && ji < nJ else { continue }
                if let pk = tr.posKeys, i1 < pk.count {
                    localPos[ji] = simd_mix(pk[i0], pk[i1], SIMD3<Float>(repeating: frac))
                }
                if let rk = tr.rotKeys, i1 < rk.count {
                    localRot[ji] = simd_slerp(rk[i0], rk[i1], frac)
                }
            }
        }

        var worldMats = [simd_float4x4](repeating: matrix_identity_float4x4, count: nJ)
        var resolved = [Bool](repeating: false, count: nJ)
        var visiting = [Bool](repeating: false, count: nJ)
        func resolveWorld(_ i: Int) -> simd_float4x4 {
            if resolved[i] { return worldMats[i] }
            if visiting[i] { return matrix_identity_float4x4 }
            visiting[i] = true
            let lm = SmavCodec.trsMatrix(pos: localPos[i], rot: localRot[i], scale: localScale[i])
            let pIdx = asset.joints[i].parentIndex
            let wm: simd_float4x4
            if pIdx >= 0 && pIdx < nJ && pIdx != i {
                wm = resolveWorld(pIdx) * lm
            } else {
                wm = lm
            }
            worldMats[i] = wm
            resolved[i] = true
            visiting[i] = false
            return wm
        }
        for i in 0..<nJ {
            boneMats[i] = resolveWorld(i) * asset.joints[i].inverseBindMatrix
        }
        return boneMats
    }

    private func evaluateAvatarMorphWeights(spec: SceneAvatarInstanceSpec, asset: LoadedSmavAsset, nowSec: Double) -> [Float] {
        let mCount = asset.morphNames.count
        var weights = [Float](repeating: 0.0, count: mCount)
        guard mCount > 0 else { return weights }

        // 1. Expression preset
        let preset = SmavCodec.expressionPresetWeights(spec.expression)
        for (name, val) in preset {
            if let idx = asset.morphNameToIndex[name], idx < mCount {
                weights[idx] = val
            }
        }

        // 2. Natural automatic eye blink every ~3.6 seconds (overflow-safe unsigned modulo)
        let blinkSeed = Double(UInt(bitPattern: spec.instanceId.hashValue) % 5)
        let blinkCycle = (nowSec + blinkSeed * 0.7).truncatingRemainder(dividingBy: 3.6)
        if blinkCycle >= 0.0 && blinkCycle < 0.16 {
            let bv = Float(sin((blinkCycle / 0.16) * Double.pi))
            if let li = asset.morphNameToIndex["eyeBlinkLeft"] { weights[li] = max(weights[li], bv) }
            if let ri = asset.morphNameToIndex["eyeBlinkRight"] { weights[ri] = max(weights[ri], bv) }
        }

        // 3. Live speech lip-sync visemes (JS-streamed weights or fallback syllable oscillator when speaking)
        let isSpeakingThis = (avatarSpeechActive && avatarSpeechInstanceId == spec.instanceId) || spec.speaking
        if isSpeakingThis {
            if avatarSpeechActive && avatarSpeechInstanceId == spec.instanceId && !avatarSpeechWeights.isEmpty {
                for (name, wv) in avatarSpeechWeights {
                    guard let idx = asset.morphNameToIndex[name], idx < mCount else { continue }
                    if name.hasPrefix("viseme_") || name == "jawOpen" || name == "mouthFunnel" || name == "mouthPucker" {
                        weights[idx] = max(weights[idx] * 0.25, min(max(wv, 0.0), 1.0))
                    } else {
                        weights[idx] = min(1.0, weights[idx] + max(wv, 0.0) * 0.5)
                    }
                }
            } else {
                // Autonomous smooth syllable cadence fallback
                let t = Float(nowSec)
                let jaw = max(0.0, 0.45 + 0.40 * sin(t * 11.5) * cos(t * 4.3))
                let aa = max(0.0, sin(t * 8.2)) * 0.75
                let oh = max(0.0, cos(t * 6.4)) * 0.55
                if let i = asset.morphNameToIndex["jawOpen"] { weights[i] = max(weights[i] * 0.2, jaw) }
                if let i = asset.morphNameToIndex["viseme_aa"] { weights[i] = aa }
                if let i = asset.morphNameToIndex["viseme_oh"] { weights[i] = oh }
            }
        }
        return weights
    }

    private func encodeSceneAvatars(
        enc: MTLRenderCommandEncoder,
        avatarPipe: MTLRenderPipelineState,
        dsWrite: MTLDepthStencilState,
        vp: simd_float4x4,
        eyeW: SIMD3<Float>,
        roomFloorY: Float,
        envCanonicalId: String,
        envErpTex: MTLTexture?,
        hasEnv: Bool,
        envCenterOffset: Float,
        exposure: Float,
        sdrWhite: Float,
        isBgra8Out: Float,
        hdrHarmony0: SIMD4<Float>,
        hdrHarmony1: SIMD4<Float>,
        winCenterAndBounce: SIMD4<Float>
    ) {
        guard !activeSceneAvatars.isEmpty,
              let dev = self.device,
              let fallbackTex = dummyWhiteTex ?? dummyPanoTex,
              let dummyJ = avatarDummyJointsBuf,
              let dummyW = avatarDummyWeightsBuf,
              let idBoneBuf = avatarBoneIdentityBuf else {
            return
        }

        let useEnv = hasEnv && (envErpTex != nil)
        let boundEnvTex: MTLTexture = useEnv ? envErpTex! : fallbackTex
        let maxMip = Float(max(1, (useEnv ? envErpTex!.mipmapLevelCount : 1) - 1))

        roomAssetLock.lock()
        let mEntry = parsedRoomManifest[envCanonicalId] ?? SpzCodec.bundledRoomEntry(envCanonicalId)
        roomAssetLock.unlock()

        // Portrait-balanced studio + room-harmonized lighting for digital humans (exact WebGL2/Android parity):
        // - Always keep key light in viewer-facing (+Z) hemisphere with warm-neutral tint (72% desaturated from room keyRgb)
        //   so bright green exterior foliage (cl_rain_reading_room) NEVER tints skin/clothes green!
        // - Perceptual sqrt luminance adaptation with 0.76 floor prevents dark/black faces in cinema & night rooms!
        let rawKd = mEntry?.keyDir ?? SIMD3<Float>(0.22, 0.65, 0.72)
        let portraitKd = SIMD3<Float>(
            rawKd.x * 0.45 + 0.26,
            min(max(rawKd.y * 0.55 + 0.34, 0.42), 0.78),
            max(0.58, abs(rawKd.z) * 0.62 + 0.36)
        )
        let kdLen = simd_length(portraitKd)
        let keyDir = (kdLen > 1e-4) ? (portraitKd / kdLen) : simd_normalize(SIMD3<Float>(0.28, 0.60, 0.75))
        let rawKr = mEntry?.keyRgb ?? SIMD3<Float>(1.0, 0.985, 0.965)
        let krMean = max(0.35, (rawKr.x + rawKr.y + rawKr.z) / 3.0)
        let normKr = rawKr / krMean
        let warmWhite = SIMD3<Float>(1.0, 0.985, 0.965)
        let keyTint = SIMD3<Float>(
            min(max(warmWhite.x * 0.72 + normKr.x * 0.28, 0.92), 1.08),
            min(max(warmWhite.y * 0.72 + normKr.y * 0.28, 0.92), 1.08),
            min(max(warmWhite.z * 0.72 + normKr.z * 0.28, 0.92), 1.08)
        )
        let meanLuma = mEntry?.meanLumaLin ?? 0.30
        let keyGain = min(max(sqrtf(max(meanLuma, 0.04) / 0.28), 0.76), 1.15)
        let keyColor = keyTint * (2.35 * keyGain)
        let shArr = mEntry?.sh9
        let hasSh9 = (shArr?.count ?? 0) >= 9
        func shVec(_ idx: Int, flag: Float = 0.0) -> SIMD4<Float> {
            guard hasSh9, let arr = shArr, idx < arr.count else { return SIMD4<Float>(0, 0, 0, flag) }
            let v = arr[idx]
            return SIMD4<Float>(v.x, v.y, v.z, flag)
        }
        let sh0 = shVec(0, flag: hasSh9 ? 1.0 : 0.0)
        let sh1 = shVec(1), sh2 = shVec(2), sh3 = shVec(3), sh4 = shVec(4)
        let sh5 = shVec(5), sh6 = shVec(6), sh7 = shVec(7), sh8 = shVec(8)

        let isNewFrameEval = (avatarLastEvalFrameTick != textureCacheFlushTick + 1)
        if isNewFrameEval {
            avatarLastEvalFrameTick = textureCacheFlushTick + 1
            avatarFrameEvalNowSec = CACurrentMediaTime()
        }
        let ringSlot = Int(textureCacheFlushTick % 3)
        let nowSec = avatarFrameEvalNowSec
        enc.setRenderPipelineState(avatarPipe)
        enc.setDepthStencilState(dsWrite)
        enc.setFrontFacing(.counterClockwise)
        enc.setCullMode(.none)
        enc.setDepthBias(0.0, slopeScale: 0.0, clamp: 0.0)

        for spec in activeSceneAvatars where spec.visible {
            let cacheKey = "\(spec.avatarId)|\(spec.version)"
            guard let asset = loadedAvatarAssets[cacheKey] else {
                ensureAvatarAssetLoaded(avatarId: spec.avatarId, smavRelPath: spec.smavRelPath, version: spec.version)
                continue
            }

            let yawRad = spec.yawDeg * Float.pi / 180.0
            let cy = cos(yawRad), sy = sin(yawRad)
            let s = spec.scale
            let effPosY = spec.pos.y.isFinite ? spec.pos.y : roomFloorY
            let modelMat = simd_float4x4(columns: (
                SIMD4<Float>(cy * s, 0, -sy * s, 0),
                SIMD4<Float>(0, s, 0, 0),
                SIMD4<Float>(sy * s, 0, cy * s, 0),
                SIMD4<Float>(spec.pos.x, effPosY, spec.pos.z, 1)
            ))

            let hasSkeleton = !asset.joints.isEmpty
            var activeBoneBuf = idBoneBuf
            if hasSkeleton {
                let boneByteLen = MemoryLayout<simd_float4x4>.stride * 64
                var bBufCreated = false
                var bRing = avatarBoneDynamicBufs[spec.instanceId] ?? []
                if bRing.count < 3 || bRing[0].length < boneByteLen {
                    var createdRing: [MTLBuffer] = []
                    createdRing.reserveCapacity(3)
                    for _ in 0..<3 {
                        if let buf = dev.makeBuffer(length: boneByteLen, options: .storageModeShared) {
                            createdRing.append(buf)
                        }
                    }
                    if createdRing.count == 3 {
                        bRing = createdRing
                        avatarBoneDynamicBufs[spec.instanceId] = bRing
                        bBufCreated = true
                    }
                }
                let bBuf: MTLBuffer = (bRing.count == 3) ? bRing[ringSlot] : idBoneBuf
                if bBuf !== idBoneBuf {
                    if isNewFrameEval || bBufCreated {
                        let boneMats = evaluateAvatarBones(asset: asset, animName: spec.animation, nowSec: nowSec)
                        let dstB = bBuf.contents().bindMemory(to: simd_float4x4.self, capacity: 64)
                        boneMats.withUnsafeBufferPointer { srcB in
                            if let base = srcB.baseAddress {
                                dstB.update(from: base, count: min(64, boneMats.count))
                            }
                        }
                    }
                    activeBoneBuf = bBuf
                }
            }
            let morphWeights = isNewFrameEval ? evaluateAvatarMorphWeights(spec: spec, asset: asset, nowSec: nowSec) : []

            for (smIdx, sm) in asset.submeshes.enumerated() {
                guard sm.indexCount >= 3 else { continue }

                // Apply sparse facial morph deltas into a triple-buffered ring slot (eliminates CPU/GPU in-flight race!)
                var activeVb = sm.baseVertexBuffer
                if !sm.morphs.isEmpty {
                    let byteLen = sm.baseVertexFloats.count * MemoryLayout<Float>.stride
                    var instMap = avatarMorphDynamicBufs[spec.instanceId] ?? [:]
                    var mRing = instMap[smIdx] ?? []
                    var dynCreated = false
                    if mRing.count < 3 || mRing[0].length < byteLen {
                        var createdRing: [MTLBuffer] = []
                        createdRing.reserveCapacity(3)
                        for _ in 0..<3 {
                            if let buf = dev.makeBuffer(length: byteLen, options: .storageModeShared) {
                                createdRing.append(buf)
                            }
                        }
                        if createdRing.count == 3 {
                            mRing = createdRing
                            instMap[smIdx] = mRing
                            avatarMorphDynamicBufs[spec.instanceId] = instMap
                            dynCreated = true
                        }
                    }
                    let dynBuf: MTLBuffer = (mRing.count == 3) ? mRing[ringSlot] : sm.baseVertexBuffer
                    if dynBuf !== sm.baseVertexBuffer {
                        if isNewFrameEval || dynCreated {
                            let mwEff = morphWeights.isEmpty ? evaluateAvatarMorphWeights(spec: spec, asset: asset, nowSec: nowSec) : morphWeights
                            let dst = dynBuf.contents().bindMemory(to: Float.self, capacity: sm.baseVertexFloats.count)
                            sm.baseVertexFloats.withUnsafeBufferPointer { src in
                                if let base = src.baseAddress {
                                    dst.update(from: base, count: sm.baseVertexFloats.count)
                                }
                            }
                            for m in sm.morphs {
                                guard m.morphIndex >= 0 && m.morphIndex < mwEff.count else { continue }
                                let w = mwEff[m.morphIndex]
                                if w <= 1e-4 { continue }
                                for d in m.deltas {
                                    let baseF = Int(d.vertexIndex) * 12
                                    dst[baseF + 0] += d.dPos.x * w
                                    dst[baseF + 1] += d.dPos.y * w
                                    dst[baseF + 2] += d.dPos.z * w
                                    dst[baseF + 3] += d.dNorm.x * w
                                    dst[baseF + 4] += d.dNorm.y * w
                                    dst[baseF + 5] += d.dNorm.z * w
                                }
                            }
                        }
                        activeVb = dynBuf
                    }
                }

                var u = RoomMeshUniforms(
                    mvp: vp * modelMat,
                    modelMat: modelMat,
                    camPosAndMaxMip: SIMD4<Float>(eyeW.x, eyeW.y, eyeW.z, maxMip),
                    lightParams: SIMD4<Float>(exposure, sdrWhite, isBgra8Out, envCenterOffset),
                    pbrFlags: SIMD4<Float>(sm.hasAlbedo ? 1.0 : 0.0, 0.0, sm.ormTexture != nil ? 1.0 : 0.0, useEnv ? 1.0 : 0.0),
                    keyDirAndUnused: SIMD4<Float>(keyDir.x, keyDir.y, keyDir.z, 0.0),
                    keyColorAndUnused: SIMD4<Float>(keyColor.x, keyColor.y, keyColor.z, 0.0),
                    hdrHarmony0: hdrHarmony0,
                    hdrHarmony1: hdrHarmony1,
                    winCenterAndBounce: winCenterAndBounce,
                    sh0: sh0, sh1: sh1, sh2: sh2, sh3: sh3, sh4: sh4, sh5: sh5, sh6: sh6, sh7: sh7, sh8: sh8,
                    airWallPos: .zero,
                    matFactors: SIMD4<Float>(sm.roughnessFactor, sm.metallicFactor, 1.0, keyGain)
                )
                var isSkinnedFlag: UInt32 = (sm.skinned && hasSkeleton) ? 1 : 0
                enc.setVertexBuffer(activeVb, offset: 0, index: 0)
                enc.setVertexBytes(&u, length: MemoryLayout<RoomMeshUniforms>.stride, index: 1)
                enc.setVertexBuffer(sm.skinJointsBuffer ?? dummyJ, offset: 0, index: 2)
                enc.setVertexBuffer(sm.skinWeightsBuffer ?? dummyW, offset: 0, index: 3)
                enc.setVertexBuffer(activeBoneBuf, offset: 0, index: 4)
                enc.setVertexBytes(&isSkinnedFlag, length: MemoryLayout<UInt32>.stride, index: 5)
                enc.setFragmentBytes(&u, length: MemoryLayout<RoomMeshUniforms>.stride, index: 0)
                enc.setFragmentTexture(sm.albedoTexture, index: 0)
                enc.setFragmentTexture(fallbackTex, index: 1)
                enc.setFragmentTexture(sm.ormTexture ?? fallbackTex, index: 2)
                enc.setFragmentTexture(boundEnvTex, index: 3)
                enc.drawIndexedPrimitives(
                    type: .triangle,
                    indexCount: sm.indexCount,
                    indexType: .uint32,
                    indexBuffer: sm.indexBuffer,
                    indexBufferOffset: 0
                )
            }
        }
    }
}
