#include "asset_io.hpp"
#include "logger.hpp"
#include <algorithm>

namespace render::asset_io {
void mountStickers(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context, const fs::path &root,
                   std::vector<Vertex> &vertices, std::vector<Uint32> &indices) {
    auto load = [&](const char *name) {
        const auto index = int(arena.textures.size());
        arena.textures.push_back(loadImage(device, context, root / "stickers" / name, true));
        return index;
    };
    const int base = load(baseDart), outpost = load(outpostDart);
    const int neutral = int(arena.textures.size());
    arena.textures.push_back(createSolidTexture(device, "Dart neutral map", 255, 255, 255, 255));
    for (const auto &sticker : dartStickers) {
        Material m{};
        m.base = {1.f, 1.f, 1.f, .5f};
        m.factors[0] = .68f;
        m.animation[0] = float(sticker.joint);
        m.maps = {sticker.joint < OutpostFootGroup ? base : outpost, neutral, neutral, neutral};
        m.alphaCutout = true;
        Primitive draw{Uint32(indices.size()), 6, Uint32(arena.materials.size())};
        arena.materials.push_back(m);
        const auto start = vertices.size();
        appendDartSticker(sticker, vertices, indices);
        for (unsigned axis = 0; axis < 3; ++axis) {
            float low = vertices[start].position[axis], high = low;
            for (size_t i = start + 1; i < vertices.size(); ++i) {
                low = std::min(low, vertices[i].position[axis]);
                high = std::max(high, vertices[i].position[axis]);
            }
            draw.center[axis] = (low + high) * .5f;
            draw.extent[axis] = (high - low) * .5f + .002f;
        }
        arena.draws.push_back(draw);
        arena.cutoutDraws.push_back(draw);
    }
    logMsg(LogLevel::Debug, "dart_stickers_mounted cutout_groups=", arena.cutoutDraws.size());
}
} // namespace render::asset_io
