#pragma once
#include <cstdint>
#include <cstring>
#if defined(_M_X64) || defined(__x86_64__)
#include <tmmintrin.h>
#endif

namespace render {

inline void bayerRowScalar(const uint8_t *source, uint8_t *dest, unsigned width, unsigned odd) {
    for (unsigned x = 0; x < width; ++x) dest[x] = source[4 * x + 2 - odd - (x & 1u)];
}

#if defined(__GNUC__) && defined(__x86_64__)
__attribute__((target("ssse3")))
#endif
inline void bayerRow(const uint8_t *source, uint8_t *dest, unsigned width, unsigned odd) {
    unsigned x = 0;
#if defined(_M_X64) || defined(__x86_64__)
    const auto mask = odd ? _mm_setr_epi8(1, 4, 9, 12, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1)
                          : _mm_setr_epi8(2, 5, 10, 13, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    for (; x + 4 <= width; x += 4) {
        auto pixels = _mm_loadu_si128(reinterpret_cast<const __m128i *>(source + 4 * x));
        auto value = _mm_cvtsi128_si32(_mm_shuffle_epi8(pixels, mask));
        std::memcpy(dest + x, &value, 4);
    }
#endif
    for (; x < width; ++x) dest[x] = source[4 * x + 2 - odd - (x & 1u)];
}

} // namespace render
