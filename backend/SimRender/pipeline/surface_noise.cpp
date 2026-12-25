#include "scene_internal.hpp"

#include <array>
#include <random>
#include <stdexcept>
#include <vector>

using namespace Diligent;

namespace {
using Texel = std::array<Uint8, 2>;
constexpr unsigned kLevels = 7;
constexpr unsigned kSide = 1u << (kLevels - 1);

// R is fine grain. G is a two-over, two-under twill with eight samples per tow.
// Both wrap on the same lattice, including across the last-to-first texel seam.
void fillVolume(std::vector<Texel> &data) {
    constexpr unsigned ridge[] = {2, 29, 68, 95, 95, 68, 29, 2};
    std::mt19937 random(0x29a78f13u);
    for (unsigned z = 0; z < kSide; ++z) {
        for (unsigned y = 0; y < kSide; ++y) {
            for (unsigned x = 0; x < kSide; ++x) {
                const bool warp = ((x / 8 + 8 - y / 8) & 3u) < 2;
                const unsigned thread = warp ? 158 + ridge[x % 8] : ridge[y % 8];
                data[(z * kSide + y) * kSide + x] = {Uint8(random() >> 24), Uint8(thread)};
            }
        }
    }
}

// Prefilter every 2x2x2 block once at startup. This also works on backends
// without a GPU mip generation path for volume textures.
void reduceVolume(const Texel *src, Texel *dst, unsigned side) {
    const unsigned row = side * 2, slice = row * row;
    for (unsigned z = 0; z < side; ++z) {
        for (unsigned y = 0; y < side; ++y) {
            for (unsigned x = 0; x < side; ++x) {
                const Texel *block = src + 2 * (z * slice + y * row + x);
                for (unsigned channel = 0; channel < 2; ++channel) {
                    unsigned sum = 0;
                    for (unsigned offset : {0u, row, slice, slice + row})
                        sum += block[offset][channel] + block[offset + 1][channel];
                    (*dst)[channel] = Uint8((sum + 4) / 8);
                }
                ++dst;
            }
        }
    }
}
} // namespace

void Scene::Impl::initSurfaceNoise() {
    std::array<std::vector<Texel>, kLevels> levels;
    std::array<TextureSubResData, kLevels> subresources;
    for (unsigned mip = 0; mip < kLevels; ++mip) {
        const unsigned side = kSide >> mip;
        auto &level = levels[mip];
        level.resize(side * side * side);
        if (mip == 0) fillVolume(level);
        else reduceVolume(levels[mip - 1].data(), level.data(), side);
        subresources[mip] = TextureSubResData{level.data(), side * sizeof(Texel), side * side * sizeof(Texel)};
    }
    TextureDesc desc{};
    desc.Name = "Surface grain and carbon twill";
    desc.Type = RESOURCE_DIM_TEX_3D;
    desc.Width = desc.Height = desc.Depth = kSide;
    desc.MipLevels = kLevels;
    desc.Format = TEX_FORMAT_RG8_UNORM;
    desc.Usage = USAGE_IMMUTABLE;
    desc.BindFlags = BIND_SHADER_RESOURCE;
    TextureData initial{subresources.data(), kLevels};
    dev->CreateTexture(desc, &initial, &surfaceNoise);
    if (!surfaceNoise) throw std::runtime_error("Cannot create surface noise volume");
}
