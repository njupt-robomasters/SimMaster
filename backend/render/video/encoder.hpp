#pragma once
#include <algorithm>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace render::video {
struct Config {
    unsigned width, height, fps;
    std::string adapter, codec;
    bool hevc() const { return codec.compare(0, 4, "hev1") == 0; }
    unsigned bitrate() const {
        return std::clamp(unsigned(uint64_t(width) * height * fps / 4), 4000000u, 80000000u);
    }
};

struct AccessUnit {
    uint64_t stamp = 0;
    bool key = false;
    std::vector<uint8_t> bytes;
};

// Each backend runs on one encoding thread. A call must return exactly the
// submitted picture in Annex B order, including parameter sets on the first IDR.
struct Encoder {
    virtual ~Encoder() = default;
    virtual const char *name() const = 0;
    virtual void encode(const uint8_t *bgra, AccessUnit &unit, bool forceKey = false) = 0;
};
std::unique_ptr<Encoder> open(const Config &config);
} // namespace render::video
