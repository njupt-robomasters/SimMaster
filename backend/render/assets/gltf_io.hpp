#pragma once
#include "file_io.hpp"
#include <cgltf.h>
#include <meshoptimizer.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <limits>
#include <stdexcept>
#include <string>

namespace render::asset_io {
// A venue may omit stadium geometry, but its environment still lights the field.
inline std::filesystem::path environmentPath(const std::filesystem::path &arenaDir) {
    const auto studio = arenaDir.parent_path().parent_path() / "environments/default_studio/env.hdr";
    if (std::filesystem::is_regular_file(studio)) return studio;
    const auto local = arenaDir / "env.hdr";
    return std::filesystem::is_regular_file(local) ? local : arenaDir / "stadium.hdr";
}

// Geometry is always embedded in SimMaster GLBs. All platforms use the same
// check before handing a document to cgltf_load_buffers.
inline void requireEmbeddedGeometry(const cgltf_data *model) {
    for (size_t i = 0; i < model->buffers_count; ++i)
        if (model->buffers[i].uri) throw std::runtime_error("External GLB buffer");
}

inline cgltf_result readGltfFile(const cgltf_memory_options *, const cgltf_file_options *,
                                 const char *name, cgltf_size *size, void **data) {
    std::ifstream input(pathFromUtf8(name), std::ios::binary | std::ios::ate);
    const std::streamoff length = input.tellg();
    if (length <= 0 || static_cast<cgltf_size>(length) < *size) return cgltf_result_io_error;
    if (!*size) *size = static_cast<cgltf_size>(length);
    auto *buffer = static_cast<char *>(std::malloc(*size));
    if (!buffer) return cgltf_result_out_of_memory;
    input.seekg(0);
    if (!input.read(buffer, static_cast<std::streamsize>(*size))) {
        std::free(buffer);
        return cgltf_result_io_error;
    }
    *data = buffer;
    return cgltf_result_success;
}

// Decodes all EXT_meshopt_compression buffer views into cgltf-owned memory (freed by cgltf_free).
inline void decodeMeshoptBuffers(cgltf_data *data) {
    if (!data) return;
    auto allocMem = [&](size_t bytes) -> void * {
        if (data->memory.alloc_func) return data->memory.alloc_func(data->memory.user_data, bytes);
        return std::malloc(bytes);
    };
    auto freeMem = [&](void *ptr) {
        if (!ptr) return;
        if (data->memory.free_func) data->memory.free_func(data->memory.user_data, ptr);
        else std::free(ptr);
    };

    for (cgltf_size i = 0; i < data->buffer_views_count; ++i) {
        cgltf_buffer_view &bv = data->buffer_views[i];
        if (!bv.has_meshopt_compression || bv.data) continue;
        const cgltf_meshopt_compression &mc = bv.meshopt_compression;
        if (!mc.buffer || !mc.buffer->data || mc.offset > mc.buffer->size || mc.size > mc.buffer->size - mc.offset)
            throw std::runtime_error("Invalid EXT_meshopt_compression source buffer");
        if (mc.count == 0 || mc.stride == 0 || mc.count > (std::numeric_limits<size_t>::max() / mc.stride))
            throw std::runtime_error("Invalid EXT_meshopt_compression dimensions");
        const size_t decodedSize = static_cast<size_t>(mc.count) * static_cast<size_t>(mc.stride);
        if (bv.size && decodedSize < bv.size)
            throw std::runtime_error("EXT_meshopt_compression decoded size smaller than bufferView");

        void *decoded = allocMem(decodedSize);
        if (!decoded) throw std::runtime_error("Out of memory decoding EXT_meshopt_compression bufferView");
        const auto *src = static_cast<const unsigned char *>(mc.buffer->data) + mc.offset;

        int rc = -1;
        switch (mc.mode) {
        case cgltf_meshopt_compression_mode_attributes:
            rc = meshopt_decodeVertexBuffer(decoded, mc.count, mc.stride, src, mc.size);
            if (rc == 0) {
                switch (mc.filter) {
                case cgltf_meshopt_compression_filter_none:
                    break;
                case cgltf_meshopt_compression_filter_octahedral:
                    meshopt_decodeFilterOct(decoded, mc.count, mc.stride);
                    break;
                case cgltf_meshopt_compression_filter_quaternion:
                    meshopt_decodeFilterQuat(decoded, mc.count, mc.stride);
                    break;
                case cgltf_meshopt_compression_filter_exponential:
                    meshopt_decodeFilterExp(decoded, mc.count, mc.stride);
                    break;
                default:
                    freeMem(decoded);
                    throw std::runtime_error("Unsupported EXT_meshopt_compression filter");
                }
            }
            break;
        case cgltf_meshopt_compression_mode_triangles:
            rc = meshopt_decodeIndexBuffer(decoded, mc.count, mc.stride, src, mc.size);
            break;
        case cgltf_meshopt_compression_mode_indices:
            rc = meshopt_decodeIndexSequence(decoded, mc.count, mc.stride, src, mc.size);
            break;
        default:
            freeMem(decoded);
            throw std::runtime_error("Unsupported EXT_meshopt_compression mode");
        }
        if (rc != 0) {
            freeMem(decoded);
            throw std::runtime_error("Failed to decode EXT_meshopt_compression bufferView");
        }
        bv.data = decoded;
    }
}

// Resolves EXT_texture_webp image source when present, falling back to core texture image.
inline const cgltf_image *resolveTextureImage(const cgltf_texture *tex) {
    if (!tex) return nullptr;
    if (tex->has_webp && tex->webp_image) return tex->webp_image;
    return tex->image;
}

// Resolves external image URIs, transparently matching sibling .webp files when raster .png/.jpg were transcoded.
inline std::filesystem::path resolveImageUriPath(const std::filesystem::path &root,
                                                  const std::filesystem::path &baseDir, const char *uri) {
    auto resolved = render::assetUri(root, baseDir, uri);
    std::error_code ec;
    if (std::filesystem::is_regular_file(resolved, ec)) return resolved;
    std::string ext = resolved.extension().u8string();
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    if (ext == ".png" || ext == ".jpg" || ext == ".jpeg") {
        auto webp = resolved;
        webp.replace_extension(".webp");
        if (render::isAssetPath(root, webp) && std::filesystem::is_regular_file(webp, ec)) return webp;
    }
    return resolved;
}

// Computes the 3x3 cofactor matrix of column-major 4x4 matrix `m` for normal transformation
// under rigid or scaled (KHR_mesh_quantization) node transforms. Returns false if degenerate/mirrored.
inline bool computeNormalMatrix(const float m[16], float out[9]) {
    // Upper-left 3x3: a(r, c) = m[c * 4 + r]
    const float a00 = m[0], a01 = m[4], a02 = m[8];
    const float a10 = m[1], a11 = m[5], a12 = m[9];
    const float a20 = m[2], a21 = m[6], a22 = m[10];
    // Cofactor matrix C stored row-major: C(r, c) = out[r * 3 + c]
    out[0] = a11 * a22 - a12 * a21;
    out[1] = -(a10 * a22 - a12 * a20);
    out[2] = a10 * a21 - a11 * a20;
    out[3] = -(a01 * a22 - a02 * a21);
    out[4] = a00 * a22 - a02 * a20;
    out[5] = -(a00 * a21 - a01 * a20);
    out[6] = a01 * a12 - a02 * a11;
    out[7] = -(a00 * a12 - a02 * a10);
    out[8] = a00 * a11 - a01 * a10;
    const float det = a00 * out[0] + a01 * out[1] + a02 * out[2];
    return std::isfinite(det) && det > 1e-12f;
}

inline void transformVertexAffine(float pos[3], float norm[3], const float m[16], const float normalMat[9]) {
    const float px = pos[0], py = pos[1], pz = pos[2];
    pos[0] = m[12] + m[0] * px + m[4] * py + m[8] * pz;
    pos[1] = m[13] + m[1] * px + m[5] * py + m[9] * pz;
    pos[2] = m[14] + m[2] * px + m[6] * py + m[10] * pz;

    const float nx = norm[0], ny = norm[1], nz = norm[2];
    float tx = normalMat[0] * nx + normalMat[1] * ny + normalMat[2] * nz;
    float ty = normalMat[3] * nx + normalMat[4] * ny + normalMat[5] * nz;
    float tz = normalMat[6] * nx + normalMat[7] * ny + normalMat[8] * nz;
    const float len = std::hypot(tx, ty, tz);
    if (len > 1e-12f) {
        norm[0] = tx / len;
        norm[1] = ty / len;
        norm[2] = tz / len;
    }
}
} // namespace render::asset_io
