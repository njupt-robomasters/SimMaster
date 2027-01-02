#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>

namespace sm {
// Self-contained RFC 3174 SHA-1 for GenCP XML digests (zero OS/OpenSSL dependency).
struct Sha1 {
    uint32_t h[5] = {
        0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u, 0xc3d2e1f0u,
    };
    uint8_t block[64]{};
    size_t blockLen = 0;
    uint64_t totalBits = 0;

    static inline uint32_t rotl(uint32_t x, uint32_t n) { return (x << n) | (x >> (32u - n)); }

    void compress(const uint8_t b[64]) {
        uint32_t w[80];
        for (int i = 0; i < 16; ++i) {
            w[i] = (uint32_t(b[i * 4]) << 24) | (uint32_t(b[i * 4 + 1]) << 16) |
                   (uint32_t(b[i * 4 + 2]) << 8) | uint32_t(b[i * 4 + 3]);
        }
        for (int i = 16; i < 80; ++i) {
            w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        }
        uint32_t a = h[0], b0 = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; ++i) {
            uint32_t f, k;
            if (i < 20) {
                f = (b0 & c) | ((~b0) & d);
                k = 0x5a827999u;
            } else if (i < 40) {
                f = b0 ^ c ^ d;
                k = 0x6ed9eba1u;
            } else if (i < 60) {
                f = (b0 & c) | (b0 & d) | (c & d);
                k = 0x8f1bbcdcu;
            } else {
                f = b0 ^ c ^ d;
                k = 0xca62c1d6u;
            }
            const uint32_t temp = rotl(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rotl(b0, 30); b0 = a; a = temp;
        }
        h[0] += a; h[1] += b0; h[2] += c; h[3] += d; h[4] += e;
    }

    void update(const void *data, size_t len) {
        const auto *p = static_cast<const uint8_t *>(data);
        totalBits += uint64_t(len) * 8ull;
        while (len > 0) {
            const size_t take = std::min(len, 64 - blockLen);
            std::memcpy(block + blockLen, p, take);
            blockLen += take;
            p += take;
            len -= take;
            if (blockLen == 64) {
                compress(block);
                blockLen = 0;
            }
        }
    }

    std::array<uint8_t, 20> finalBytes() {
        block[blockLen++] = 0x80u;
        if (blockLen > 56) {
            while (blockLen < 64) block[blockLen++] = 0;
            compress(block);
            blockLen = 0;
        }
        while (blockLen < 56) block[blockLen++] = 0;
        for (int i = 7; i >= 0; --i) block[blockLen++] = static_cast<uint8_t>((totalBits >> (i * 8)) & 0xFFu);
        compress(block);
        std::array<uint8_t, 20> out{};
        for (int i = 0; i < 5; ++i) {
            out[i * 4 + 0] = static_cast<uint8_t>((h[i] >> 24) & 0xFFu);
            out[i * 4 + 1] = static_cast<uint8_t>((h[i] >> 16) & 0xFFu);
            out[i * 4 + 2] = static_cast<uint8_t>((h[i] >> 8) & 0xFFu);
            out[i * 4 + 3] = static_cast<uint8_t>(h[i] & 0xFFu);
        }
        return out;
    }
};
} // namespace sm
