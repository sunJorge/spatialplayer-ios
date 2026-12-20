// See include/spatial_ktx2.h.
#include "spatial_ktx2.h"

#include <mutex>
#include <new>

#include "basisu/transcoder/basisu_transcoder.h"

namespace {

std::once_flag g_initOnce;

void ensureTranscoderInit() {
    std::call_once(g_initOnce, []() { basist::basisu_transcoder_init(); });
}

struct Ktx2Handle {
    basist::ktx2_transcoder transcoder;
    basist::transcoder_texture_format astcFormat = basist::transcoder_texture_format::cTFTotalTextureFormats;
    uint32_t blockWidth = 0;
    uint32_t blockHeight = 0;
};

// Native ASTC target for the file's format: XUASTC/ASTC LDR keep their own
// block size (a direct latent copy); UASTC LDR 4x4 and ETC1S go to ASTC 4x4.
bool pickAstcTarget(Ktx2Handle& h) {
    const basist::basis_tex_format fmt = h.transcoder.get_basis_tex_format();
    if (basist::basis_tex_format_is_hdr(fmt)) return false;
    h.astcFormat = basist::basis_get_transcoder_texture_format_from_basis_tex_format(fmt);
    h.blockWidth = basist::basis_tex_format_get_block_width(fmt);
    h.blockHeight = basist::basis_tex_format_get_block_height(fmt);
    if (!basist::basis_is_transcoder_texture_format_astc(h.astcFormat)) return false;
    if (!basist::basis_is_format_supported(h.astcFormat, fmt)) return false;
    return h.blockWidth >= 4 && h.blockWidth <= 12 && h.blockHeight >= 4 && h.blockHeight <= 12;
}

bool levelInfo(Ktx2Handle* h, uint32_t level, basist::ktx2_image_level_info& info) {
    if (!h || level >= h->transcoder.get_levels()) return false;
    return h->transcoder.get_image_level_info(info, level, 0, 0);
}

}  // namespace

extern "C" void* spatial_ktx2_open(const uint8_t* data, size_t size, SpatialKtx2Info* outInfo) {
    if (!data || size < 80 || size > 0xFFFFFFFFu) return nullptr;
    ensureTranscoderInit();
    Ktx2Handle* h = new (std::nothrow) Ktx2Handle();
    if (!h) return nullptr;
    bool ok = h->transcoder.init(data, static_cast<uint32_t>(size));
    ok = ok && h->transcoder.is_ldr() && !h->transcoder.is_video();
    ok = ok && h->transcoder.get_faces() == 1 && h->transcoder.get_layers() <= 1;
    ok = ok && h->transcoder.get_levels() >= 1 && h->transcoder.get_width() > 0 && h->transcoder.get_height() > 0;
    ok = ok && pickAstcTarget(*h);
    ok = ok && h->transcoder.start_transcoding();
    if (!ok) {
        delete h;
        return nullptr;
    }
    if (outInfo) {
        outInfo->width = h->transcoder.get_width();
        outInfo->height = h->transcoder.get_height();
        outInfo->levels = h->transcoder.get_levels();
        outInfo->blockWidth = h->blockWidth;
        outInfo->blockHeight = h->blockHeight;
        outInfo->hasAlpha = h->transcoder.get_has_alpha() ? 1u : 0u;
        outInfo->isSrgb = h->transcoder.is_srgb() ? 1u : 0u;
    }
    return h;
}

extern "C" int spatial_ktx2_level(void* handle, uint32_t level, SpatialKtx2Level* outLevel) {
    Ktx2Handle* h = static_cast<Ktx2Handle*>(handle);
    basist::ktx2_image_level_info info;
    if (!levelInfo(h, level, info) || !outLevel) return 0;
    outLevel->width = info.m_orig_width;
    outLevel->height = info.m_orig_height;
    // Blocks of the ASTC target (may differ from the file's own block size for UASTC/ETC1S).
    outLevel->blocksX = (info.m_orig_width + h->blockWidth - 1) / h->blockWidth;
    outLevel->blocksY = (info.m_orig_height + h->blockHeight - 1) / h->blockHeight;
    return 1;
}

extern "C" int spatial_ktx2_transcode_astc(void* handle, uint32_t level, uint8_t* dst, size_t dstSize) {
    Ktx2Handle* h = static_cast<Ktx2Handle*>(handle);
    SpatialKtx2Level lv;
    if (!dst || !spatial_ktx2_level(handle, level, &lv)) return 0;
    const size_t blocks = static_cast<size_t>(lv.blocksX) * lv.blocksY;
    if (blocks == 0 || dstSize < blocks * 16u) return 0;
    const bool ok = h->transcoder.transcode_image_level(
        level, 0, 0, dst, static_cast<uint32_t>(blocks), h->astcFormat);
    return ok ? 1 : 0;
}

extern "C" int spatial_ktx2_transcode_rgba(void* handle, uint32_t level, uint8_t* dst, size_t dstSize) {
    Ktx2Handle* h = static_cast<Ktx2Handle*>(handle);
    SpatialKtx2Level lv;
    if (!dst || !spatial_ktx2_level(handle, level, &lv)) return 0;
    const size_t pixels = static_cast<size_t>(lv.width) * lv.height;
    if (pixels == 0 || dstSize < pixels * 4u) return 0;
    const bool ok = h->transcoder.transcode_image_level(
        level, 0, 0, dst, static_cast<uint32_t>(pixels), basist::transcoder_texture_format::cTFRGBA32,
        0, lv.width, lv.height);
    return ok ? 1 : 0;
}

extern "C" void spatial_ktx2_close(void* handle) {
    delete static_cast<Ktx2Handle*>(handle);
}
