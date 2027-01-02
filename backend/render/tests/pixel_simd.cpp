#include "bayer.hpp"
#if defined(_M_X64) || defined(__x86_64__)
#include "video/nv12.hpp"
#endif

#include <cmath>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <vector>

namespace {
void check(bool ok, const char *msg) {
    if (!ok) throw std::runtime_error(msg);
}

#if defined(_M_X64) || defined(__x86_64__)
void nv12ScalarRef(const uint8_t *src, unsigned width, unsigned height,
                   uint8_t *luma, unsigned yStride, uint8_t *chroma, unsigned uvStride) {
    const unsigned row = width * 4;
    for (unsigned top = 0; top < height; top += 2) {
        for (unsigned x = 0; x < width; x += 2) {
            int cb = 0, cr = 0;
            for (unsigned i = 0; i < 4; ++i) {
                const auto *p = src + (i / 2) * row + 4 * (x + i % 2);
                luma[(i / 2) * yStride + x + i % 2] = uint8_t(16 + (8 * p[0] + 79 * p[1] + 23 * p[2] + 64) / 128);
                cb += 56 * p[0] - 43 * p[1] - 13 * p[2];
                cr += -5 * p[0] - 51 * p[1] + 56 * p[2];
            }
            chroma[x] = uint8_t(128 + cb / 512);
            chroma[x + 1] = uint8_t(128 + cr / 512);
        }
        src += 2 * row;
        luma += 2 * yStride;
        chroma += uvStride;
    }
}
#endif
} // namespace

int main() try {
    // 1. bayerRow SIMD vs scalar across odd/even widths & rows.
    for (unsigned width : {1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u, 15u, 16u, 17u, 63u, 64u, 65u, 1280u}) {
        std::vector<uint8_t> src(width * 4);
        for (size_t i = 0; i < src.size(); ++i) src[i] = static_cast<uint8_t>((i * 73u + 19u) & 0xFFu);
        for (unsigned odd : {0u, 1u}) {
            std::vector<uint8_t> got(width, 0xAA), ref(width, 0x55);
            render::bayerRow(src.data(), got.data(), width, odd);
            render::bayerRowScalar(src.data(), ref.data(), width, odd);
            check(got == ref, "bayerRow SIMD diverged from scalar reference");
        }
    }

#if defined(_M_X64) || defined(__x86_64__)
    // 2. nv12 SSSE3 vs scalar reference across edge widths and padded strides.
    for (unsigned width : {2u, 4u, 6u, 8u, 10u, 14u, 16u, 18u, 64u, 126u}) {
        const unsigned height = 6;
        const unsigned yStride = width + 16;
        const unsigned uvStride = width + 16;
        std::vector<uint8_t> src(size_t(width) * height * 4);
        for (size_t i = 0; i < src.size(); ++i) src[i] = static_cast<uint8_t>((i * 37u + 11u) & 0xFFu);

        std::vector<uint8_t> ySimd(size_t(yStride) * height, 0), uvSimd(size_t(uvStride) * (height / 2), 0);
        std::vector<uint8_t> yRef(size_t(yStride) * height, 0), uvRef(size_t(uvStride) * (height / 2), 0);
        render::video::nv12(src.data(), width, height, ySimd.data(), yStride, uvSimd.data(), uvStride);
        nv12ScalarRef(src.data(), width, height, yRef.data(), yStride, uvRef.data(), uvStride);

        for (unsigned y = 0; y < height; ++y) {
            for (unsigned x = 0; x < width; ++x) {
                const int diff = std::abs(int(ySimd[y * yStride + x]) - int(yRef[y * yStride + x]));
                check(diff == 0, "nv12 luma SIMD diverged from scalar");
            }
        }
        for (unsigned y = 0; y < height / 2; ++y) {
            for (unsigned x = 0; x < width; ++x) {
                // _mm_avg_epu8 uses (a+b+1)/2 rounding, so <= 1 LSB vs truncated scalar sum is expected.
                const int diff = std::abs(int(uvSimd[y * uvStride + x]) - int(uvRef[y * uvStride + x]));
                check(diff <= 1, "nv12 chroma SIMD diverged by more than 1 LSB");
            }
        }
    }
#endif

    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
