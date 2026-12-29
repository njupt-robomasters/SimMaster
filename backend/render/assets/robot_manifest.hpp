#pragma once
#include "file_io.hpp"
#include "json.hpp"
#include <algorithm>
#include <array>
#include <map>
#include <regex>

namespace render::rig {
using json::Value;
namespace fs = std::filesystem;
inline Value readManifest(const fs::path &path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("Missing manifest: " + path.u8string());
    std::ostringstream text;
    text << input.rdbuf();
    return render::json::parse(text.str());
}

inline const Value &field(const Value &object, const char *key) {
    static const Value empty;
    const auto *v = object.find(key);
    return v ? *v : empty;
}

inline bool isInside(const fs::path &root, const fs::path &candidate) {
    const auto relative = fs::weakly_canonical(candidate).lexically_relative(fs::weakly_canonical(root));
    return !relative.empty() && *relative.begin() != "..";
}

inline fs::path packageFile(const fs::path &folder, const std::string &name) {
    const auto path = render::pathFromUtf8(name);
    if (name.empty() || name.find_first_of(":\\") != std::string::npos || path.has_root_path() ||
        std::find(path.begin(), path.end(), "..") != path.end() || !isInside(folder, folder / path))
        throw std::runtime_error("Invalid relative robot asset path: " + name);
    if (!fs::is_regular_file(folder / path)) throw std::runtime_error("Missing robot asset: " + name);
    return folder / path;
}

// Parses MuJoCo <body name="..." pos="x y z"> pivots (converted Z-up -> glTF Y-up) so
// KHR_mesh_quantization leaf nodes that folded bounding-box offsets into node.translation
// preserve their exact mechanical joint pivot.
inline std::map<std::string, std::array<float, 3>> readRobotXmlPivots(const fs::path &folder, const Value &profile) {
    std::map<std::string, std::array<float, 3>> pivots;
    const auto &physVal = field(profile, "physicsPath");
    if (!physVal.isString() || physVal.asString().empty()) return pivots;
    fs::path xmlPath;
    try {
        xmlPath = packageFile(folder, physVal.asString());
    } catch (...) {
        return pivots;
    }
    std::ifstream input(xmlPath, std::ios::binary);
    if (!input) return pivots;
    std::ostringstream ss;
    ss << input.rdbuf();
    const std::string xml = ss.str();

    static const std::regex kBodyRe(R"(<body\b([^>]*?)>)");
    static const std::regex kNameRe(R"(\bname\s*=\s*["']([^"']+)["'])");
    static const std::regex kPosRe(R"(\bpos\s*=\s*["']([^"']+)["'])");
    for (std::sregex_iterator it(xml.begin(), xml.end(), kBodyRe), end; it != end; ++it) {
        const std::string attrs = (*it)[1].str();
        std::smatch nm, pm;
        if (!std::regex_search(attrs, nm, kNameRe) || !std::regex_search(attrs, pm, kPosRe)) continue;
        std::istringstream ps(pm[1].str());
        float x = 0.f, y = 0.f, z = 0.f;
        if (ps >> x >> y >> z) {
            // MuJoCo Z-up -> glTF Y-up: (x, y, z) -> (x, z, -y)
            pivots[nm[1].str()] = {x, z, -y};
        }
    }
    return pivots;
}

template<class Node>
void bindNode(const Value &profile, const Value &slots, Node &node) {
    const auto &links = field(slots, "links");
    const auto *entry = links.find(node.name);
    if (!entry) return;
    const auto &joint = field(*entry, "joint").asString();
    const auto &axis = field(*entry, "axis").asArray();
    const auto &sync = field(profile, "syncJoints").asArray();
    const auto found = std::find_if(sync.begin(), sync.end(), [&](const Value &v) { return v.asString() == joint; });
    if (found == sync.end() || axis.size() != 3) throw std::runtime_error("Invalid joint: " + joint);
    node.jointIndex = static_cast<int>(found - sync.begin());
    for (int i = 0; i < 3; ++i) node.axis[i] = static_cast<float>(axis[i].asDouble());
    node.jointScale = static_cast<float>(field(*entry, "scale").asDouble(1));
    node.restValue = static_cast<float>(field(*entry, "rest").asDouble());
    node.slide = field(*entry, "slide").asBool();
    node.hideInFpv = node.name == field(field(field(profile, "mounts"), "fpv"), "mountLink").asString();
}

} // namespace render::rig
