#pragma once

#include "props.hpp"
#include <array>
#include <filesystem>
#include <string>
#include <vector>

inline constexpr unsigned PropTransformCount = 49;

namespace simrender::mjcf {

// Row-major local-to-world matrices in glTF coordinates, matching InstanceMatrix.
struct Pose {
    float data[3][4]{{1, 0, 0, 0}, {0, 1, 0, 0}, {0, 0, 1, 0}};
};
using Point = std::array<float, 3>;
using Poses = std::array<Pose, PropTransformCount>;

enum class Channel { Energy, Base, Crown, Door, Outpost, Turn, Shoulder, Elbow, Wrist, Yaw, Spin, Roll, Lift, Pitch };
struct Joint {
    Channel channel;
    unsigned team;
    bool slide;
    Point pivot, axis;
    float offset = 0, scale = 1;
};
struct Body {
    unsigned group, parent;
    Pose rest;
    std::vector<Joint> joints;
};
struct Assembly {
    std::string stepSha256;
    std::vector<Body> bodies;
    float outpostPivotHeight = 0;
    Poses transforms(const PropState &state) const;
};

Assembly load(const std::filesystem::path &file);

} // namespace simrender::mjcf
