#pragma once
#include "asset.hpp"
#include <array>
#include <map>
#include <set>
#include <vector>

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

struct FloorPrintPatchBounds {
    float px = 0.f, pz = 0.f, pd = 0.f;
    float minX = 0.f, maxX = 0.f, minZ = 0.f, maxZ = 0.f;
    std::vector<std::array<float, 2>> vertices;
};

struct FloorPrintReplacement {
    bool exactIndexMatch = true;
    std::map<unsigned, std::vector<bool>> faceMask;
    std::set<unsigned> geometricMaterials;
    unsigned whiteMarkingsMaterial = ~0u;
    std::vector<FloorPrintPatchBounds> patches;

    bool shouldRemoveFace(unsigned materialIndex, size_t faceIndex,
                          const float a[3], const float b[3], const float c[3]) const;
};

FloorPrintReplacement buildFloorPrint(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context,
                                      const fs::path &field, const void *bytes, size_t size,
                                      std::vector<Vertex> &vertices, std::vector<Uint32> &indices,
                                      const std::map<std::string, unsigned> &surfaces, bool trace);

void mountStickers(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context, const fs::path &root,
                   std::vector<Vertex> &vertexData, std::vector<Uint32> &indexData);

} // namespace simrender::asset_io
