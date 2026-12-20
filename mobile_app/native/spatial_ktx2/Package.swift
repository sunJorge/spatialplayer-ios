// swift-tools-version: 5.9
// SpatialKtx2: Basis Universal KTX2 transcoder (XUASTC / ASTC LDR -> native ASTC blocks)
// for room textures. The iOS app links this local package; the Android native
// library compiles the same sources (spatial_native/src/main/cpp/CMakeLists.txt).
import PackageDescription

let package = Package(
    name: "SpatialKtx2",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "SpatialKtx2", targets: ["SpatialKtx2"])
    ],
    targets: [
        .target(
            name: "SpatialKtx2",
            path: "Sources/SpatialKtx2",
            exclude: [
                "basisu/LICENSE",
                "basisu/NOTICE",
                "basisu/LICENSES",
                "basisu/zstd/LICENSE",
            ],
            sources: [
                "spatial_ktx2.cpp",
                "basisu/transcoder/basisu_transcoder.cpp",
                "basisu/zstd/zstddeclib.c",
            ],
            publicHeadersPath: "include",
            // The iOS CI builds (and the IPA that ships) use the Debug configuration, which compiles this
            // transcoder at -O0 with asserts on: room maps then loaded about 3.5x slower than the JPEG path
            // on an iPhone 16 Pro. The transcoder is always built optimized and without asserts (the
            // Android CMake build does the same).
            cSettings: [.define("NDEBUG"), .unsafeFlags(["-O3"])],
            cxxSettings: [.define("NDEBUG"), .unsafeFlags(["-O3"])]
        )
    ],
    cxxLanguageStandard: .cxx17
)
