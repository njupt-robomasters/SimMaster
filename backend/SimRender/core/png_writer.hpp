#pragma once
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <vector>

namespace simrender {

// Zero-dependency lossless PNG writer (valid RFC 2083 PNG with uncompressed DEFLATE blocks).
inline void writePngRgb24(const std::filesystem::path &path, uint32_t width, uint32_t height,
                          const uint8_t *bgraOrRgba, uint32_t srcStride, bool isBgra) {
    auto writeBe32 = [](std::vector<uint8_t> &dst, uint32_t v) {
        dst.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
        dst.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
        dst.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
        dst.push_back(static_cast<uint8_t>(v & 0xFF));
    };
    auto crc32 = [](const uint8_t *data, size_t len) -> uint32_t {
        uint32_t c = 0xFFFFFFFFu;
        for (size_t i = 0; i < len; ++i) {
            c ^= data[i];
            for (int k = 0; k < 8; ++k)
                c = (c >> 1) ^ (0xEDB88320u & (0u - (c & 1u)));
        }
        return c ^ 0xFFFFFFFFu;
    };
    auto addChunk = [&](std::vector<uint8_t> &png, const char type[4], const std::vector<uint8_t> &payload) {
        writeBe32(png, static_cast<uint32_t>(payload.size()));
        const size_t start = png.size();
        png.insert(png.end(), type, type + 4);
        png.insert(png.end(), payload.begin(), payload.end());
        writeBe32(png, crc32(png.data() + start, 4 + payload.size()));
    };

    const size_t rowRawBytes = 1 + static_cast<size_t>(width) * 3;
    std::vector<uint8_t> raw;
    raw.resize(rowRawBytes * height);
    for (uint32_t y = 0; y < height; ++y) {
        uint8_t *dst = raw.data() + y * rowRawBytes;
        const uint8_t *src = bgraOrRgba + static_cast<size_t>(y) * srcStride;
        dst[0] = 0; // Filter type None
        for (uint32_t x = 0; x < width; ++x) {
            dst[1 + x * 3 + 0] = src[x * 4 + (isBgra ? 2 : 0)];
            dst[1 + x * 3 + 1] = src[x * 4 + 1];
            dst[1 + x * 3 + 2] = src[x * 4 + (isBgra ? 0 : 2)];
        }
    }

    // Wrap raw scanlines in valid zlib stream using uncompressed DEFLATE blocks (max 65535 bytes/block).
    std::vector<uint8_t> zdata;
    zdata.reserve(raw.size() + (raw.size() / 65535 + 2) * 5 + 6);
    zdata.push_back(0x78);
    zdata.push_back(0x01);
    uint32_t s1 = 1, s2 = 0;
    size_t offset = 0;
    while (offset < raw.size()) {
        const size_t chunk = std::min<size_t>(65535, raw.size() - offset);
        const bool last = (offset + chunk) >= raw.size();
        zdata.push_back(last ? 0x01 : 0x00);
        const uint16_t len = static_cast<uint16_t>(chunk);
        const uint16_t nlen = static_cast<uint16_t>(~len);
        zdata.push_back(static_cast<uint8_t>(len & 0xFF));
        zdata.push_back(static_cast<uint8_t>((len >> 8) & 0xFF));
        zdata.push_back(static_cast<uint8_t>(nlen & 0xFF));
        zdata.push_back(static_cast<uint8_t>((nlen >> 8) & 0xFF));
        zdata.insert(zdata.end(), raw.begin() + static_cast<std::ptrdiff_t>(offset),
                     raw.begin() + static_cast<std::ptrdiff_t>(offset + chunk));
        for (size_t i = 0; i < chunk; ++i) {
            s1 = (s1 + raw[offset + i]) % 65521u;
            s2 = (s2 + s1) % 65521u;
        }
        offset += chunk;
    }
    writeBe32(zdata, (s2 << 16) | s1);

    std::vector<uint8_t> png = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
    std::vector<uint8_t> ihdr;
    writeBe32(ihdr, width);
    writeBe32(ihdr, height);
    ihdr.push_back(8); // bit depth
    ihdr.push_back(2); // color type RGB
    ihdr.push_back(0); // compression
    ihdr.push_back(0); // filter
    ihdr.push_back(0); // interlace
    addChunk(png, "IHDR", ihdr);
    addChunk(png, "IDAT", zdata);
    addChunk(png, "IEND", {});

    if (path.has_parent_path()) std::filesystem::create_directories(path.parent_path());
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char *>(png.data()), static_cast<std::streamsize>(png.size()));
    out.close();
    if (!out) throw std::runtime_error("Cannot write PNG: " + path.u8string());
}

} // namespace simrender
