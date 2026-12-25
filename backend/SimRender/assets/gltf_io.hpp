#pragma once
#include "file_io.hpp"
#include <cgltf.h>
#include <cstdlib>

namespace simrender::asset_io {
// cgltf uses this callback for both the document and relative external buffers.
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
} // namespace simrender::asset_io
