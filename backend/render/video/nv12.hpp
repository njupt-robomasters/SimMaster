#pragma once
#include <cstdint>
#include <tmmintrin.h>

namespace render::video {
// BT.709 limited range. Sum signed 7-bit coefficients before narrowing,
// then average each 2x2 block for the interleaved UV plane.
#if defined(__GNUC__)
__attribute__((target("ssse3")))
#endif
inline void nv12(const uint8_t *src, unsigned width, unsigned height,
                 uint8_t *luma, unsigned yStride, uint8_t *chroma, unsigned uvStride) {
    const auto y = _mm_set1_epi32(0x00174f08); // 8 B + 79 G + 23 R
    const auto u = _mm_set1_epi32(0x00f3d538); // 56 B - 43 G - 13 R
    const auto v = _mm_set1_epi32(0x0038cdfb); // -5 B - 51 G + 56 R
    const auto offset = _mm_set1_epi16(16 * 128 + 64);
    const auto bias = _mm_set1_epi16(128);
    const unsigned row = width * 4;
    for (unsigned top = 0; top < height; top += 2) {
        unsigned x = 0;
        for (; x + 8 <= width; x += 8) {
            const auto *p = src + 4 * x;
            const auto a = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p));
            const auto b = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + 16));
            const auto c = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + row));
            const auto d = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + row + 16));
            const auto first = _mm_hadd_epi16(_mm_maddubs_epi16(a, y), _mm_maddubs_epi16(b, y));
            const auto second = _mm_hadd_epi16(_mm_maddubs_epi16(c, y), _mm_maddubs_epi16(d, y));
            const auto yy = _mm_packus_epi16(_mm_srli_epi16(_mm_add_epi16(first, offset), 7),
                                             _mm_srli_epi16(_mm_add_epi16(second, offset), 7));
            _mm_storel_epi64(reinterpret_cast<__m128i *>(luma + x), yy);
            _mm_storel_epi64(reinterpret_cast<__m128i *>(luma + yStride + x), _mm_srli_si128(yy, 8));
            const auto left = _mm_avg_epu8(a, c), right = _mm_avg_epu8(b, d);
            const auto cb = _mm_hadd_epi16(_mm_maddubs_epi16(left, u), _mm_maddubs_epi16(right, u));
            const auto cr = _mm_hadd_epi16(_mm_maddubs_epi16(left, v), _mm_maddubs_epi16(right, v));
            const auto uv = _mm_add_epi16(bias, _mm_srai_epi16(_mm_hadd_epi16(cb, cr), 8));
            const auto interleaved = _mm_unpacklo_epi16(uv, _mm_srli_si128(uv, 8));
            _mm_storel_epi64(reinterpret_cast<__m128i *>(chroma + x), _mm_packus_epi16(interleaved, interleaved));
        }
        for (; x < width; x += 2) {
            int cb = 0, cr = 0;
            for (unsigned i = 0; i < 4; ++i) {
                const auto *p = src + (i / 2) * row + 4 * (x + i % 2);
                luma[(i / 2) * yStride + x + i % 2] = uint8_t(16 + (8*p[0] + 79*p[1] + 23*p[2] + 64)/128);
                cb += 56*p[0] - 43*p[1] - 13*p[2];
                cr += -5*p[0] - 51*p[1] + 56*p[2];
            }
            chroma[x] = uint8_t(128 + cb / 512);
            chroma[x + 1] = uint8_t(128 + cr / 512);
        }
        src += 2 * row;
        luma += 2 * yStride;
        chroma += uvStride;
    }
}
} // namespace render::video
