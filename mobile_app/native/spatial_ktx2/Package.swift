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
            publicHeadersPath: "include"
        )
    ],
    cxxLanguageStandard: .cxx17
)
