#include "asset_io.hpp"
#include "logger.hpp"
#include <cgltf.h>
#include <algorithm>
#include <chrono>
#include <cmath>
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

using namespace simrender::asset_io;

namespace simrender::asset_io {

void mountStickers(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context, const fs::path &root,
                   std::vector<Vertex> &vertexData, std::vector<Uint32> &indexData) {
    auto tryLoadSticker = [&](const char *fileName) -> int {
        fs::path stickerPath = root / "stickers" / fileName;
        if (!fs::is_regular_file(stickerPath)) stickerPath = root / fileName;
        if (!fs::is_regular_file(stickerPath)) {
            simrender::logMsg(simrender::LogLevel::Warn, "Missing official 2027 sticker asset (skipping): ", stickerPath.u8string());
            return -1;
        }
        try {
            const int idx = static_cast<int>(arena.textures.size());
            arena.textures.push_back(loadImage(device, context, stickerPath, true));
            return idx;
        } catch (const std::exception &ex) {
            simrender::logMsg(simrender::LogLevel::Warn, "Failed to load official 2027 sticker ", fileName, ": ", ex.what());
            return -1;
        }
    };

    const int baseArmorTex = tryLoadSticker("base_armor_sticker.png");
    const int baseDartTex = tryLoadSticker("base_dart_sticker.png");
    const int outpostArmorTex = tryLoadSticker("outpost_armor_sticker.png");
    const int outpostDartTex = tryLoadSticker("outpost_dart_sticker.png");

    if (baseArmorTex >= 0 || baseDartTex >= 0 || outpostArmorTex >= 0 || outpostDartTex >= 0) {
        const int neutralTex = static_cast<int>(arena.textures.size());
        arena.textures.push_back(createSolidTexture(device, "Sticker neutral map", 255, 255, 255, 255));

        auto makeStickerMaterial = [&](int texIdx, unsigned group) -> Uint32 {
            Material m{};
            m.base = {1.f, 1.f, 1.f, 0.5f};
            m.emission = {0.f, 0.f, 0.f, 0.f};
            m.factors = {0.68f, 0.f, 0.f, 0.f};
            m.animation = {float(group), 0.f, 0.f, 0.f};
            m.maps = {texIdx, neutralTex, neutralTex, neutralTex};
            m.alphaBlend = false;
            m.alphaCutout = true;
            const Uint32 matIdx = static_cast<Uint32>(arena.materials.size());
            arena.materials.push_back(m);
            return matIdx;
        };

        struct StickerPlacement {
            float cx, cy, cz;
            float nx, ny, nz;
        };

        auto appendStickerGroup = [&](int texIdx, unsigned group, float widthM, float heightM, float liftM,
                                      std::initializer_list<StickerPlacement> placements) {
            if (texIdx < 0 || placements.size() == 0) return;
            const Uint32 matIdx = makeStickerMaterial(texIdx, group);
            const Uint32 firstIndex = static_cast<Uint32>(indexData.size());
            const size_t firstVertex = vertexData.size();

            for (const auto &pl : placements) {
                const float nLen = std::hypot(pl.nx, pl.ny, pl.nz);
                if (nLen < 1e-6f) continue;
                const float nx = pl.nx / nLen, ny = pl.ny / nLen, nz = pl.nz / nLen;
                float ux = -nx * ny, uy = 1.f - ny * ny, uz = -nz * ny;
                const float uLen = std::hypot(ux, uy, uz);
                if (uLen < 1e-6f) continue;
                ux /= uLen; uy /= uLen; uz /= uLen;
                float rx = uy * nz - uz * ny;
                float ry = uz * nx - ux * nz;
                float rz = ux * ny - uy * nx;
                const float rLen = std::hypot(rx, ry, rz);
                if (rLen < 1e-6f) continue;
                rx /= rLen; ry /= rLen; rz /= rLen;

                const float hw = widthM * 0.5f;
                const float hh = heightM * 0.5f;
                const float ox = pl.cx + nx * liftM;
                const float oy = pl.cy + ny * liftM;
                const float oz = pl.cz + nz * liftM;

                const Uint32 baseV = static_cast<Uint32>(vertexData.size());
                const float corners[4][4] = {
                    {-hw, +hh, 0.f, 0.f},
                    {+hw, +hh, 1.f, 0.f},
                    {+hw, -hh, 1.f, 1.f},
                    {-hw, -hh, 0.f, 1.f},
                };
                for (const auto &c : corners) {
                    Vertex v{};
                    v.position[0] = ox + rx * c[0] + ux * c[1];
                    v.position[1] = oy + ry * c[0] + uy * c[1];
                    v.position[2] = oz + rz * c[0] + uz * c[1];
                    v.normal[0] = nx;
                    v.normal[1] = ny;
                    v.normal[2] = nz;
                    v.uv[0] = c[2];
                    v.uv[1] = c[3];
                    vertexData.push_back(v);
                }
                indexData.push_back(baseV + 0);
                indexData.push_back(baseV + 2);
                indexData.push_back(baseV + 1);
                indexData.push_back(baseV + 0);
                indexData.push_back(baseV + 3);
                indexData.push_back(baseV + 2);
            }

            const Uint32 indexCount = static_cast<Uint32>(indexData.size()) - firstIndex;
            if (indexCount == 0) return;
            Primitive pr{firstIndex, indexCount, matIdx};
            pr.venue = false;
            pr.visible = true;
            for (unsigned axisIndex = 0; axisIndex < 3; ++axisIndex) {
                float low = vertexData[firstVertex].position[axisIndex], high = low;
                for (size_t vi = firstVertex + 1; vi < vertexData.size(); ++vi) {
                    low = std::min(low, vertexData[vi].position[axisIndex]);
                    high = std::max(high, vertexData[vi].position[axisIndex]);
                }
                pr.center[axisIndex] = (high + low) * 0.5f;
                pr.extent[axisIndex] = (high - low) * 0.5f + 0.002f;
            }
            arena.draws.push_back(pr);
            arena.cutoutDraws.push_back(pr);
        };

        appendStickerGroup(baseArmorTex, StaticGeometryGroup, 0.122f, 0.106f, 0.0012f, {
            { 11.45524f, 1.07729f,  0.00020f, -0.46175f, 0.88701f,  0.00000f},
            { 11.65067f, 1.07729f, -0.11271f,  0.23087f, 0.88701f, -0.39989f},
            { 11.65074f, 1.07729f,  0.11299f,  0.23087f, 0.88701f,  0.39989f},
            { 11.45372f, 0.68251f,  0.00020f, -0.46175f, 0.88701f,  0.00000f},
            { 11.68947f, 0.68251f, -0.13631f,  0.23087f, 0.88701f, -0.39989f},
            { 11.68981f, 0.68251f,  0.13611f,  0.23087f, 0.88701f,  0.39989f},
            {-11.45683f, 1.07729f,  0.00012f,  0.46175f, 0.88701f,  0.00000f},
            {-11.65233f, 1.07729f, -0.11267f, -0.23087f, 0.88701f, -0.39989f},
            {-11.65226f, 1.07729f,  0.11303f, -0.23087f, 0.88701f,  0.39989f},
            {-11.45372f, 0.68251f, -0.00020f,  0.46175f, 0.88701f,  0.00000f},
            {-11.68981f, 0.68251f, -0.13611f, -0.23087f, 0.88701f, -0.39989f},
            {-11.68947f, 0.68251f,  0.13631f, -0.23087f, 0.88701f,  0.39989f},
        });
        appendStickerGroup(baseDartTex, CrownGroup + 0, 0.124f, 0.1144f, 0.0012f, {
            { 11.58829f, 1.32030f, 0.00016f, -0.46175f, 0.88701f, 0.00000f},
        });
        appendStickerGroup(baseDartTex, CrownGroup + 1, 0.124f, 0.1144f, 0.0012f, {
            {-11.58988f, 1.32030f, 0.00016f,  0.46175f, 0.88701f, 0.00000f},
        });
        for (unsigned team = 0; team < 2; ++team) {
            appendStickerGroup(outpostDartTex, OutpostFootGroup + team, 0.124f, 0.1144f, 0.0012f, {
                {0.07390f, 1.41612f, -0.00009f, 0.46175f, 0.88701f, 0.00000f},
            });
        }
        for (unsigned team = 0; team < 2; ++team) {
            appendStickerGroup(outpostArmorTex, OutpostRedGroup + team, 0.115f, 0.100f, 0.0012f, {
                {-0.27431f, 1.00557f,  0.00000f, -0.96593f, -0.25882f,  0.00000f},
                { 0.13778f, 1.10725f, -0.23719f,  0.48296f, -0.25882f, -0.83652f},
                { 0.13781f, 1.20970f,  0.23724f,  0.48296f, -0.25882f,  0.83652f},
            });
        }
        simrender::logMsg(simrender::LogLevel::Debug, "official_2027_stickers_mounted cutout_groups=", arena.cutoutDraws.size());
    }
}

} // namespace simrender::asset_io
