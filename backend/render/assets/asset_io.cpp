#include "asset_io.hpp"
#include "armor.hpp"
#include "file_io.hpp"
#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_HDR
#define STBI_ONLY_PNG
#include <stb_image.h>
#include <webp/decode.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <tuple>

using namespace Diligent;
namespace fs = std::filesystem;

namespace render::asset_io {

RefCntAutoPtr<ITexture> loadImageFromMemory(IRenderDevice *device, IDeviceContext *context, const std::string &name,
                                            const void *encodedBytes, size_t encodedSize, bool srgb, bool hdr,
                                            std::array<float, 6> *armorCoverage) {
    int w = 0, h = 0, channels = 0;
    const auto *raw = static_cast<const uint8_t *>(encodedBytes);
    const bool isWebp = !hdr && raw && encodedSize >= 12 &&
                        std::memcmp(raw, "RIFF", 4) == 0 && std::memcmp(raw + 8, "WEBP", 4) == 0;

    constexpr uint64_t kMaxImagePixels = 64ull * 1024ull * 1024ull;
    std::unique_ptr<void, void (*)(void *)> bytes(nullptr, [](void *) {});
    if (isWebp) {
        if (!WebPGetInfo(raw, encodedSize, &w, &h) || w <= 0 || h <= 0 ||
            uint64_t(w) * uint64_t(h) > kMaxImagePixels)
            throw std::runtime_error("Invalid WebP image dimensions: " + name);
        uint8_t *decoded = WebPDecodeRGBA(raw, encodedSize, &w, &h);
        bytes = std::unique_ptr<void, void (*)(void *)>(decoded, +[](void *p) { WebPFree(p); });
    } else {
        if (encodedSize > static_cast<size_t>(std::numeric_limits<int>::max()))
            throw std::runtime_error("Image too large to decode: " + name);
        const int length = static_cast<int>(encodedSize);
        if (!raw || !stbi_info_from_memory(raw, length, &w, &h, &channels) ||
            w <= 0 || h <= 0 || uint64_t(w) * uint64_t(h) > kMaxImagePixels)
            throw std::runtime_error("Invalid image dimensions: " + name);
        if (hdr && !stbi_is_hdr_from_memory(raw, length))
            throw std::runtime_error("Expected a Radiance HDR image: " + name);
        void *decoded = hdr ? static_cast<void *>(stbi_loadf_from_memory(raw, length, &w, &h, &channels, 4))
                            : static_cast<void *>(stbi_load_from_memory(raw, length, &w, &h, &channels, 4));
        bytes = std::unique_ptr<void, void (*)(void *)>(decoded, +[](void *p) { stbi_image_free(p); });
    }
    if (!bytes || w <= 0 || h <= 0) throw std::runtime_error("Cannot decode image: " + name);
    if (armorCoverage) {
        if (w != 1536 || h != 1024 || hdr || srgb) throw std::runtime_error("Invalid linear armor atlas");
        // Integrate the filtered intensity, not the area of the entire black panel.
        std::array<unsigned, 6> sums{};
        const auto *pixels = static_cast<const uint8_t *>(bytes.get());
        for (int y = 0; y < h; ++y)
            for (int x = 0; x < w; ++x)
                sums[3 * (y / 512) + x / 512] += pixels[(y * w + x) * 4];
        for (size_t i = 0; i < sums.size(); ++i) (*armorCoverage)[i] = float(sums[i]) / (512.f * 512.f * 255.f);
    }
    TextureDesc desc{};
    desc.Name = name.c_str();
    desc.Type = RESOURCE_DIM_TEX_2D;
    desc.Width = w;
    desc.Height = h;
    desc.Format = hdr ? TEX_FORMAT_RGBA32_FLOAT : srgb ? TEX_FORMAT_RGBA8_UNORM_SRGB : TEX_FORMAT_RGBA8_UNORM;
    desc.BindFlags = BIND_SHADER_RESOURCE | BIND_RENDER_TARGET;
    desc.MipLevels = 0;
    desc.MiscFlags = MISC_TEXTURE_FLAG_GENERATE_MIPS;
    RefCntAutoPtr<ITexture> texture;
    device->CreateTexture(desc, nullptr, &texture);
    if (!texture) throw std::runtime_error("Cannot create texture: " + name);
    TextureSubResData base{bytes.get(), static_cast<Uint64>(w) * (hdr ? 16u : 4u)};
    context->UpdateTexture(texture, 0, 0, Box{0, static_cast<Uint32>(w), 0, static_cast<Uint32>(h)}, base,
                           RESOURCE_STATE_TRANSITION_MODE_TRANSITION,
                           RESOURCE_STATE_TRANSITION_MODE_TRANSITION);
    context->GenerateMips(texture->GetDefaultView(TEXTURE_VIEW_SHADER_RESOURCE));
    return texture;
}

RefCntAutoPtr<ITexture> loadImage(IRenderDevice *device, IDeviceContext *context, const fs::path &path,
                                  bool srgb, bool hdr) {
    const auto encoded = render::readBinary(path);
    return loadImageFromMemory(device, context, path.u8string(), encoded.data(), encoded.size(), srgb, hdr);
}

RefCntAutoPtr<ITexture> createSolidTexture(IRenderDevice *device, const char *name,
                                           Uint8 r, Uint8 g, Uint8 b, Uint8 a) {
    TextureDesc desc{};
    desc.Name = name;
    desc.Type = RESOURCE_DIM_TEX_2D;
    desc.Width = 1;
    desc.Height = 1;
    desc.Format = TEX_FORMAT_RGBA8_UNORM;
    desc.BindFlags = BIND_SHADER_RESOURCE;
    desc.MipLevels = 1;
    const Uint8 pixel[4] = {r, g, b, a};
    TextureSubResData sub{pixel, 4};
    TextureData init{&sub, 1};
    RefCntAutoPtr<ITexture> texture;
    device->CreateTexture(desc, &init, &texture);
    if (!texture) throw std::runtime_error(std::string("Cannot create solid texture: ") + name);
    return texture;
}

void uploadGeometryBuffers(IRenderDevice *device, const std::vector<Vertex> &vertexData,
                           const std::vector<Uint32> &indexData, bool trace,
                           RefCntAutoPtr<IBuffer> &vertices, RefCntAutoPtr<IBuffer> &indices) {
    auto upload = [&](const auto &data, BIND_FLAGS flags, auto &buffer) {
        BufferDesc d{};
        d.Size = std::max<Uint64>(data.size() * sizeof(data[0]), 64ull);
        d.BindFlags = flags;
        d.Usage = USAGE_IMMUTABLE;
        BufferData src{data.data(), data.size() * sizeof(data[0])};
        device->CreateBuffer(d, data.empty() ? nullptr : &src, &buffer);
        if (!buffer) throw std::runtime_error("Geometry upload failed");
    };
    upload(vertexData, trace ? BIND_VERTEX_BUFFER | BIND_RAY_TRACING : BIND_VERTEX_BUFFER, vertices);
    upload(indexData, BIND_INDEX_BUFFER, indices);
}

void configureScreen(Material &m, const std::array<float, 3> &center, int atlas) {
    m.base = armor::Black;
    m.factors = {.90f, 0.f, 0.f, -2.f}; // Matte black PC screen.
    // RT secondary hits have link-local positions and normals but no UVs.
    // Their material carries the screen origin for planar UV reconstruction.
    m.emission = {center[0], center[1], center[2], 1.f};
    m.maps[3] = atlas;
}

bool deviceSupportsInlineRt(IRenderDevice *device) {
    return device->GetDeviceInfo().Features.RayTracing == DEVICE_FEATURE_STATE_ENABLED &&
           (device->GetAdapterInfo().RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING);
}

} // namespace render::asset_io
