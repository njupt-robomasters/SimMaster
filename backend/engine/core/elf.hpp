#pragma once
#include "base.hpp"

namespace sm {
struct Flash {
    uint32_t base = 0, size = 0;
    explicit Flash(const Json &profile) {
        for (auto &region : profile.at("memory")) if (region.at("name") == "flash") {
            base = region.at("base"); size = region.at("size");
        }
        require(size > 0, "Missing Flash in board manifest");
    }
    bool contains(uint32_t address, size_t bytes) const {
        return address >= base && address - base < size && bytes <= size - (address - base);
    }
    using Segments = std::vector<std::pair<uint32_t, string_view>>;
    Segments segments(string_view file) const {
        require(file.size() >= 52 && file.starts_with("\x7f" "ELF\1\1") && load<uint16_t>(file.data()+18) == 40,
                "Firmware must be a little-endian ARM ELF32 file");
        auto table = load<uint32_t>(file.data()+28);
        auto width = load<uint16_t>(file.data()+42), count = load<uint16_t>(file.data()+44);
        require(width >= 32 && table + size_t(width)*count <= file.size(), "Invalid ELF table");
        Segments result;
        for (size_t i = 0; i < count; ++i) {
            auto p = file.data() + table + i*width;
            if (load<uint32_t>(p) != 1) continue;
            auto offset = load<uint32_t>(p+4), address = load<uint32_t>(p+12), bytes = load<uint32_t>(p+16);
            if (!bytes) continue;
            require(size_t(offset) + bytes <= file.size(), "Truncated ELF segment");
            if (!contains(address, 1)) continue;
            require(contains(address, bytes), "ELF exceeds Flash capacity");
            result.emplace_back(address, file.substr(offset, bytes));
        }
        require(!result.empty(), "ELF has no loadable Flash segment");
        return result;
    }
};
} // namespace sm
