#pragma once
#include <array>
#include <string_view>

namespace render::rig {
// The wheel tread and the launcher's friction rollers share a matte response.
using RubberColor = std::array<float, 4>;
inline constexpr RubberColor tireRubber{.015f, .017f, .021f, 1.f};
inline constexpr RubberColor frictionRubber{.80f, .80f, .80f, 1.f};
inline constexpr float rubberRoughness = .90f;

constexpr const RubberColor *robotRubber(std::string_view group) {
    if (group == "rubber") return &tireRubber;
    if (group == "friction_rubber") return &frictionRubber;
    return nullptr;
}
} // namespace render::rig
