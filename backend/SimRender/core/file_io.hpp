#pragma once
#include <filesystem>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <vector>

namespace simrender {
inline std::filesystem::path pathFromUtf8(std::string_view text) {
    return std::filesystem::u8path(text.begin(), text.end());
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
} // namespace simrender
