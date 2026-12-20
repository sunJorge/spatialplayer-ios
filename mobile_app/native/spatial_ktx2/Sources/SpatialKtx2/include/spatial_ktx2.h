// Small C API over the Basis Universal KTX2 transcoder, shared by the iOS app
// (Swift package SpatialKtx2) and the Android native library (spatial_native).
//
// Room textures ship as KTX2 files holding XUASTC LDR (or plain ASTC LDR)
// data. Phones transcode them straight to native ASTC blocks of the same block
// size, so the GPU keeps them compressed (3.6-8 bits per pixel instead of the
// 32 of RGBA8) and no JPEG decode runs on load. RGBA8 output is the fallback
// for GPUs without ASTC.
#ifndef SPATIAL_KTX2_H
#define SPATIAL_KTX2_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SpatialKtx2Info {
    uint32_t width;        // level-0 size in pixels
    uint32_t height;
    uint32_t levels;       // mip levels stored in the file
    uint32_t blockWidth;   // native ASTC block size the data transcodes to; 0 = not an ASTC-family file
    uint32_t blockHeight;
    uint32_t hasAlpha;
    uint32_t isSrgb;       // KTX2 DFD transfer function (our room textures are written linear)
} SpatialKtx2Info;

typedef struct SpatialKtx2Level {
    uint32_t width;        // pixel size of this level
    uint32_t height;
    uint32_t blocksX;      // ASTC blocks of this level (16 bytes each)
    uint32_t blocksY;
} SpatialKtx2Level;

// Opens an in-memory KTX2 file. The bytes must stay valid until spatial_ktx2_close.
// Returns NULL if the data is not a KTX2 file this transcoder can read (cube maps,
// arrays, HDR and video files are rejected).
void* spatial_ktx2_open(const uint8_t* data, size_t size, SpatialKtx2Info* outInfo);

// Fills the size of one mip level. Returns 1 on success.
int spatial_ktx2_level(void* handle, uint32_t level, SpatialKtx2Level* outLevel);

// Transcodes one level to native ASTC blocks (row-major, blocksX * blocksY * 16 bytes).
// Returns 1 on success.
int spatial_ktx2_transcode_astc(void* handle, uint32_t level, uint8_t* dst, size_t dstSize);

// Transcodes one level to RGBA8 (width * height * 4 bytes). Returns 1 on success.
int spatial_ktx2_transcode_rgba(void* handle, uint32_t level, uint8_t* dst, size_t dstSize);

void spatial_ktx2_close(void* handle);

#ifdef __cplusplus
}
#endif

#endif  // SPATIAL_KTX2_H
