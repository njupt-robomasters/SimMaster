#include "props_mjcf.hpp"
#include <algorithm>
#include <charconv>
#include <cmath>
#include <fstream>
#include <iterator>
#include <sstream>
#include <stdexcept>
#include <string_view>

namespace simrender::mjcf {
namespace {
using Text = std::string_view;
constexpr Text spaces = " \t\r\n";

Text attr(Text tag, Text key, Text fallback = {}) {
    for (auto i = tag.find(key); i != Text::npos; i = tag.find(key, i + key.size())) {
        if (i && spaces.find(tag[i - 1]) == Text::npos) continue;
        auto pos = tag.find_first_not_of(spaces, i + key.size());
        if (pos == Text::npos || tag[pos] != '=') continue;
        pos = tag.find_first_not_of(spaces, pos + 1);
        if (pos == Text::npos || (tag[pos] != '"' && tag[pos] != '\'')) break;
        const auto end = tag.find(tag[pos], pos + 1);
        if (end == Text::npos) break;
        return tag.substr(pos + 1, end - pos - 1);
    }
    if (!fallback.empty()) return fallback;
    throw std::runtime_error("Missing MJCF attribute " + std::string(key));
}

template <size_t N> std::array<float, N> numbers(Text values) {
    std::istringstream stream{std::string(values)};
    stream.imbue(std::locale::classic());
    std::array<float, N> result{};
    for (auto &value : result)
        if (!(stream >> value) || !std::isfinite(value)) throw std::runtime_error("Invalid MJCF number");
    if (!(stream >> std::ws).eof()) throw std::runtime_error("Invalid MJCF vector length");
    return result;
}

Point gltf(Text value) {
    const auto v = numbers<3>(value);
    return {v[0], v[2], -v[1]};
}

Pose compose(const Pose &a, const Pose &b) {
    Pose out;
    for (int r = 0; r < 3; ++r) {
        for (int c = 0; c < 4; ++c) {
            out.data[r][c] = c == 3 ? a.data[r][3] : 0.f;
            for (int k = 0; k < 3; ++k) out.data[r][c] += a.data[r][k] * b.data[k][c];
        }
    }
    return out;
}

Pose rotate(float w, float x, float y, float z) {
    const float norm = w*w + x*x + y*y + z*z;
    if (norm < 1.e-10f) throw std::runtime_error("Invalid MJCF quaternion");
    const float s = 2.f / norm;
    return {{{1 - s*(y*y + z*z), s*(x*y - z*w), s*(x*z + y*w), 0},
             {s*(x*y + z*w), 1 - s*(x*x + z*z), s*(y*z - x*w), 0},
             {s*(x*z - y*w), s*(y*z + x*w), 1 - s*(x*x + y*y), 0}}};
}

Pose restPose(Text tag) {
    const auto q = numbers<4>(attr(tag, "quat", "1 0 0 0"));
    const auto p = gltf(attr(tag, "pos", "0 0 0"));
    auto pose = rotate(q[0], q[1], q[3], -q[2]);
    for (int r = 0; r < 3; ++r) pose.data[r][3] = p[r];
    return pose;
}

Channel channel(Text name) {
    if (name == "energy_rotor") return Channel::Energy;
    if (name.substr(0, 8) == "outpost_") return Channel::Outpost;
    if (name.substr(0, 8) == "station_") return Channel::Door;
    const auto suffix = name.substr(name.rfind('_') + 1);
    if (name.substr(0, 5) == "base_") return suffix == "crown" ? Channel::Crown : Channel::Base;
    constexpr std::pair<Text, Channel> core[] = {
        {"turn", Channel::Turn}, {"shoulder", Channel::Shoulder}, {"elbow", Channel::Elbow},
        {"wrist", Channel::Wrist}, {"yaw", Channel::Yaw}, {"spin", Channel::Spin},
        {"roll", Channel::Roll}, {"lift", Channel::Lift}, {"pitch", Channel::Pitch}
    };
    for (const auto &entry : core)
        if (suffix == entry.first) return entry.second;
    throw std::runtime_error("Unknown prop joint " + std::string(name));
}

Joint readJoint(Text tag) {
    const auto name = attr(tag, "name"), type = attr(tag, "type");
    if (type != "hinge" && type != "slide") throw std::runtime_error("Unsupported prop joint type");
    Joint joint{channel(name), name.find("_blue_") == Text::npos ? 0u : 1u, type == "slide",
                gltf(attr(tag, "pos", "0 0 0")), gltf(attr(tag, "axis"))};
    const auto length = std::hypot(joint.axis[0], joint.axis[1], joint.axis[2]);
    if (length < 1.e-6f) throw std::runtime_error("Zero MJCF joint axis");
    for (auto &v : joint.axis) v /= length;
    if (joint.channel == Channel::Base || joint.channel == Channel::Door) {
        const auto range = numbers<2>(attr(tag, "range"));
        joint.offset = range[0];
        joint.scale = range[1] - range[0];
    }
    return joint;
}

double value(const Joint &joint, const PropState &state) {
    constexpr double rad = .017453292519943295;
    const auto team = joint.team;
    const auto &arm = state.core[team];
    switch (joint.channel) {
    case Channel::Energy: return state.angle;
    case Channel::Base: return state.base[team].opening;
    case Channel::Crown: return state.base[team].offsetMm * .001;
    case Channel::Door: return state.station[team].door;
    case Channel::Outpost: return state.outpost[team].angle;
    case Channel::Turn: return arm.turn * rad;
    case Channel::Shoulder: return arm.value[Core::Shoulder] * rad;
    case Channel::Elbow: return arm.value[Core::Elbow] * rad;
    case Channel::Wrist: return arm.value[Core::Wrist] * rad;
    case Channel::Yaw: return arm.transfer * rad;
    case Channel::Spin: return arm.spin * rad;
    case Channel::Roll: return arm.value[Core::Roll] * rad;
    case Channel::Lift: return arm.value[Core::Lift] * .001;
    case Channel::Pitch: return -arm.value[Core::Pitch] * rad;
    }
    throw std::runtime_error("Invalid prop channel");
}

Pose motion(const Joint &joint, const PropState &state) {
    const double v = joint.offset + joint.scale * value(joint, state);
    Pose m;
    if (joint.slide) {
        for (int r = 0; r < 3; ++r) m.data[r][3] = float(v) * joint.axis[r];
    } else {
        const float s = float(std::sin(v * .5));
        m = rotate(float(std::cos(v * .5)), s * joint.axis[0], s * joint.axis[1], s * joint.axis[2]);
        for (int r = 0; r < 3; ++r) {
            m.data[r][3] = joint.pivot[r];
            for (int k = 0; k < 3; ++k) m.data[r][3] -= m.data[r][k] * joint.pivot[k];
        }
    }
    return m;
}
} // namespace

Assembly load(const std::filesystem::path &file) {
    std::ifstream input(file, std::ios::binary);
    if (!input) throw std::runtime_error("Cannot open " + file.u8string());
    const std::string source{std::istreambuf_iterator<char>(input), {}};
    const Text xml = source;
    Assembly model;
    std::array<bool, PropTransformCount> used{};
    std::vector<size_t> stack;
    // The offline exporter emits plain MJCF. Ignore collision geometry and parse
    // only the ordered rigid-body tree, local poses and hinge/slide joints.
    for (size_t pos = 0; (pos = xml.find('<', pos)) != Text::npos;) {
        if (xml.substr(pos, 4) == "<!--") {
            const auto end = xml.find("-->", pos + 4);
            if (end == Text::npos) throw std::runtime_error("Unterminated MJCF comment");
            const auto comment = xml.substr(pos + 4, end - pos - 4);
            if (comment.find("stepSha256") != Text::npos) model.stepSha256 = attr(comment, "stepSha256");
            pos = end + 3;
            continue;
        }
        const auto end = xml.find('>', pos + 1);
        if (end == Text::npos) throw std::runtime_error("Unterminated MJCF tag");
        const auto tag = xml.substr(pos + 1, end - pos - 1);
        pos = end + 1;
        const auto element = tag.substr(0, tag.find_first_of(spaces));
        if (element == "body") {
            auto name = attr(tag, "name");
            if (name.substr(0, 6) != "group_") throw std::runtime_error("Missing prop animation group");
            name.remove_prefix(6);
            unsigned group = 0;
            const auto parsed = std::from_chars(name.data(), name.data() + name.size(), group);
            if (parsed.ec != std::errc{} || parsed.ptr != name.data() + name.size() || group == 0 || group >= used.size() ||
                (group >= 24 && group <= 26) || used[group])
                throw std::runtime_error("Invalid or duplicate prop animation group");
            used[group] = true;
            const auto parent = stack.empty() ? 0u : model.bodies[stack.back()].group;
            model.bodies.push_back({group, parent, restPose(tag), {}});
            if (tag.back() != '/') stack.push_back(model.bodies.size() - 1);
        } else if (element == "/body") {
            if (stack.empty()) throw std::runtime_error("Unbalanced MJCF body");
            stack.pop_back();
        } else if (element == "joint") {
            if (stack.empty()) throw std::runtime_error("Unbound prop joint");
            const auto joint = readJoint(tag);
            if (joint.channel == Channel::Outpost) model.outpostPivotHeight = joint.pivot[1];
            model.bodies[stack.back()].joints.push_back(joint);
        }
    }
    if (!stack.empty() || model.bodies.size() != PropTransformCount - 4 || model.stepSha256.size() != 64 ||
        model.stepSha256.find_first_not_of("0123456789abcdef") != std::string::npos)
        throw std::runtime_error("Incomplete MJCF prop assembly");
    return model;
}

Poses Assembly::transforms(const PropState &state) const {
    Poses result{};
    for (const auto &body : bodies) {
        auto local = body.rest;
        for (const auto &joint : body.joints) local = compose(local, motion(joint, state));
        result[body.group] = compose(result[body.parent], local);
    }
    return result;
}
} // namespace simrender::mjcf
