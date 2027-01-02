#pragma once
#include <filesystem>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <vector>

namespace render {
inline bool validAssetId(std::string_view id) {
    return !id.empty() && id.size() <= 128 &&
        id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == std::string_view::npos;
}

inline std::filesystem::path pathFromUtf8(std::string_view text) {
    return std::filesystem::u8path(text.begin(), text.end());
}

inline bool isAssetPath(const std::filesystem::path &root, const std::filesystem::path &candidate) {
    namespace fs = std::filesystem;
    const auto relative = fs::weakly_canonical(candidate).lexically_relative(fs::weakly_canonical(root));
    return !relative.empty() && *relative.begin() != "..";
}

// Arena GLBs reference arenas/shared/ by relative paths.
// Check the URI and lexical boundary before any file probe (notably UNC paths).
inline std::filesystem::path assetUri(const std::filesystem::path &root,
                                      const std::filesystem::path &folder, std::string_view uri) {
    const auto path = pathFromUtf8(uri);
    if (uri.empty() || uri.find_first_of(":\\") != std::string_view::npos || path.has_root_path())
        throw std::runtime_error("Expected a local relative texture URI");
    const auto file = (folder / path).lexically_normal();
    const auto relative = file.lexically_relative(root.lexically_normal());
    if (relative.empty() || *relative.begin() == ".." || !isAssetPath(root, file))
        throw std::runtime_error("Texture outside asset root");
    return file;
}

inline std::vector<unsigned char> readBinary(const std::filesystem::path &path) {
    std::ifstream input(path, std::ios::binary | std::ios::ate);
    const std::streamoff size = input.tellg();
    if (size <= 0 || size > std::numeric_limits<int>::max())
        throw std::runtime_error("Missing or invalid file: " + path.u8string());
    std::vector<unsigned char> data(static_cast<size_t>(size));
    input.seekg(0);
    if (!input.read(reinterpret_cast<char *>(data.data()), size))
        throw std::runtime_error("Cannot read: " + path.u8string());
    return data;
}
} // namespace render
