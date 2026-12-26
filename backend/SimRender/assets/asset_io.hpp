#pragma once
#include "asset.hpp"

namespace simrender::asset_io {
using namespace Diligent;
namespace fs = std::filesystem;

struct Vertex {
    float position[3], normal[3], uv[2];
};

RefCntAutoPtr<ITexture> loadImage(IRenderDevice *device, IDeviceContext *context, const fs::path &path,
                                  bool srgb, bool hdr = false);
RefCntAutoPtr<ITexture> loadImageFromMemory(IRenderDevice *device, IDeviceContext *context, const std::string &name,
                                            const void *encodedBytes, size_t encodedSize, bool srgb, bool hdr = false);
RefCntAutoPtr<ITexture> createSolidTexture(IRenderDevice *device, const char *name,
                                           Uint8 r, Uint8 g, Uint8 b, Uint8 a);
void uploadGeometryBuffers(IRenderDevice *device, const std::vector<Vertex> &vertexData,
                           const std::vector<Uint32> &indexData, bool trace,
                           RefCntAutoPtr<IBuffer> &vertices, RefCntAutoPtr<IBuffer> &indices);
bool deviceSupportsInlineRt(IRenderDevice *device);

using ReplacedFaces = std::map<unsigned, std::vector<bool>>;
ReplacedFaces buildFloorPrint(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context,
                             const fs::path &field, const void *bytes, size_t size,
                             std::vector<Vertex> &vertices, std::vector<Uint32> &indices,
                             const std::map<std::string, unsigned> &surfaces, bool trace);

void mountStickers(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context, const fs::path &root,
                   std::vector<Vertex> &vertexData, std::vector<Uint32> &indexData);

} // namespace simrender::asset_io
