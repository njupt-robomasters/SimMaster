#pragma once
#include <array>
#include <string_view>

namespace render::rig {
// GPU material slots. The other surfaces keep their own paths (3 sticker,
// 4 rubber and 5 field wall). Only plate and CNC respond to user settings.
enum class RobotFinish { None = 0, Plate = 1, Cnc = 2, FixedAnodized = 6 };

constexpr RobotFinish robotFinish(std::string_view group) {
    if (group == "plate") return RobotFinish::Plate;
    if (group == "cnc") return RobotFinish::Cnc;
    if (group == "motor" || group == "armor_body" || group == "led_housing" || group == "sensor_body")
        return RobotFinish::FixedAnodized;
    return RobotFinish::None;
}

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
