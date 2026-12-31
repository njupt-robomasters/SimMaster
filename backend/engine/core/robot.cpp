#include "assets.hpp"
#include <pugixml.hpp>

namespace sm {
namespace {
using Names = std::set<string>;
Names names(const Json &list) {
    Names result;
    require(list.is_array() && !list.empty(), "Expected non-empty name list");
    for (const auto &item : list) {
        auto word = item.get<string>();
        require(!trim(word).empty() && result.insert(word).second, "Invalid or duplicate name");
    }
    return result;
}
double length2(const Json &v) {
    const auto xyz = v.get<std::array<double, 3>>();
    auto square = xyz[0]*xyz[0] + xyz[1]*xyz[1] + xyz[2]*xyz[2];
    require(v.size() == 3 && std::isfinite(square), "Invalid vector");
    return square;
}
fs::path resolve(const fs::path &root, const string &name) {
    validateRelative(name);
    auto path = root;
    for (auto &part : split(name, '/')) {
        path /= part;
        require(!fs::is_symlink(path), "Package links are forbidden");
    }
    require(fs::is_regular_file(path), "Missing file " + name);
    return path;
}
void checkVisual(const fs::path &file, const Json &materials, const Names &joints, const Names &bodies) {
    auto raw = readFile(file);
    auto u32 = [&](size_t i) { return load<uint32_t>(raw.data() + i); };
    require(raw.size() >= 28 && u32(0) == 0x46546c67 && u32(4) == 2 && u32(8) == raw.size() &&
            u32(12) <= raw.size() - 28 && u32(16) == 0x4e4f534a, "Invalid GLB header");
    size_t offset = 20 + u32(12);
    auto doc = Json::parse(raw.begin() + 20, raw.begin() + offset);
    auto &buffers = doc.at("buffers");
    require(buffers.is_array() && (buffers.size() == 1 || buffers.size() == 2), "Invalid buffers");
    for (auto &key : {"images", "buffers"}) if (doc.contains(key))
        for (auto &item : doc.at(key)) require(!item.contains("uri"), "GLB data must be embedded");
    auto binary = buffers.at(0).at("byteLength").get<uint32_t>();
    require(u32(offset + 4) == 0x004e4942 && raw.size() - offset - 8 == u32(offset) &&
            u32(offset) >= binary && u32(offset) - binary <= 3, "Invalid GLB BIN");
    if (buffers.size() == 2) {
        constexpr auto ext = "EXT_meshopt_compression";
        const auto &fallback = buffers.at(1);
        auto size = fallback.at("byteLength").get<unsigned>();
        require(names(doc.at("extensionsRequired")).contains(ext) && size && size <= Assets::maxArchive &&
                fallback.at("extensions").at(ext).at("fallback") == true, "Invalid Meshopt fallback");
        bool found = false;
        for (auto &view : doc.at("bufferViews")) {
            if (view.at("buffer") == 0) continue;
            require(view.at("buffer") == 1 && view.at("extensions").at(ext).at("buffer") == 0, "Invalid Meshopt source");
            found = true;
        }
        require(found, "Missing Meshopt views");
    }
    Names nodes, covered;
    auto &list = doc.at("nodes");
    std::set<unsigned> children;
    for (auto &node : list) for (auto id : field(node, "children", std::vector<unsigned>{}))
        require(id < list.size() && children.insert(id).second, "Invalid GLB hierarchy");
    size_t links = 0;
    for (unsigned i = 0; i < list.size(); ++i) {
        auto &node = list.at(i);
        auto name = field(node, "name");
        if (!name.empty()) nodes.insert(name);
        else if (children.contains(i) && node.contains("mesh") && (!node.contains("children") || node.at("children").empty())) continue;
        ++links;
    }
    require(links <= 28 && nodes.contains("base_link") && materials.at("schemaVersion") == 2, "Invalid model links");
    for (auto &[link, data] : materials.at("links").items()) {
        require(nodes.contains(link) && bodies.contains(link) && length2(data.at("axis")) > 0, "Unknown material link");
        covered.insert(field(data, "joint"));
    }
    require(covered == joints, "Materials must cover syncJoints");
    for (auto &material : doc.at("materials"))
        require(materials.at("materials").contains(field(material, "name")), "Missing material");
}
} // namespace

const Json &boardProfile(const Json &binding) {
    static const auto library = [] {
        std::map<string, Json> profiles;
        for (auto &entry : fs::directory_iterator(executableDir() / "runtime" / "boards")) {
            if (!utf8(entry.path().filename()).ends_with(".board.json")) continue;
            auto spec = readJson(entry.path());
            for (auto key : {"model", "platform"}) {
                auto name = lower(field(spec,key));
                require(identifier(name) && profiles.emplace(name,spec).second, "Duplicate board profile");
            }
        }
        return profiles;
    }();
    auto it = library.find(lower(field(binding,"profile",field(binding,"type"))));
    require(it != library.end(), "Unknown board profile");
    return it->second;
}
void validateRobot(const fs::path &root) {
    auto robot = readJson(resolve(root, "robot.json"));
    auto id = field(robot, "profileId");
    require(identifier(id) && root.filename() == id && robot.at("schemaVersion") == 4 &&
            robot.at("coordinateConvention") == "mujoco_z_up", "Invalid robot manifest");
    names(robot.at("roles"));
    names(robot.at("capabilitySlots"));
    const auto synced = names(robot.at("syncJoints"));
    require(synced.size() <= 64 && !field(robot, "displayNameKey").empty(), "Invalid profile metadata");
    const auto &standing = robot.at("standingPose");
    for (auto name : {"bodyHeightM", "wheelRadiusM", "collisionRadiusM", "collisionHeightM"})
        require(standing.at(name).get<double>() > 0, "Invalid robot dimensions");
    require(standing.at("baseHeightM").get<double>() >= 0, "Invalid standing pose");
    for (auto name : {"maxSpeedMps", "accelMps2", "spinTopAccelRadS2", "stopDecelMps2"})
        require(robot.at("directDrive").at(name).get<double>() > 0, "Invalid drive parameters");
    const auto physics = resolve(root, field(robot, "physicsPath"));
    const auto xml = readFile(physics);
    pugi::xml_document doc;
    require(doc.load_buffer(xml.data(), xml.size()) && doc.child("mujoco") && !doc.select_node("//include"), "Expected self-contained MJCF");
    for (auto n : doc.select_nodes("/mujoco/asset/mesh")) resolve(physics.parent_path(), n.node().attribute("file").value());
    auto body = doc.child("mujoco").child("worldbody").child("body");
    require(!body.next_sibling("body") && string_view(body.attribute("name").value()) == "base_link" &&
            string_view(body.child("freejoint").attribute("name").value()) == "root_free" &&
            doc.select_nodes("//freejoint").size() == 1, "Invalid root body");
    Names bodies, motors;
    std::map<string, string> jointLinks;
    for (auto n : doc.select_nodes("//body")) bodies.insert(n.node().attribute("name").value());
    for (auto n : body.select_nodes(".//joint")) {
        auto node = n.node();
        string type = node.attribute("type").as_string("hinge");
        require(type == "hinge" || type == "slide", "Unsupported joint");
        if (node.attribute("name")) require(jointLinks.emplace(node.attribute("name").value(), node.parent().attribute("name").value()).second, "Duplicate joint");
    }
    for (auto n : doc.select_nodes("/mujoco/actuator/*[@joint]")) motors.insert(n.node().attribute("joint").value());
    for (auto &name : synced) require(jointLinks.contains(name), "Unknown syncJoint");
    for (auto &joint : robot.at("joints")) require(jointLinks.at(field(joint, "joint")) == field(joint, "link"), "Invalid joint attachment");
    auto actuator = [&](const string &name) { require(synced.contains(name) && motors.contains(name), "Missing actuator " + name); };
    for (auto key : {"gimbalYaw", "gimbalPitch"}) {
        auto &joint = robot.at("joints").at(key);
        actuator(field(joint, "joint"));
        length2(joint.at("offsetMj"));
    }
    auto &pitch = robot.at("joints").at("gimbalPitch");
    double lo = pitch.at("minDeg"), hi = pitch.at("maxDeg");
    require(lo >= -180 && lo <= hi && hi <= 180, "Invalid gimbal limits");
    auto wheels = names(robot.at("kinematics").at("wheelJoints"));
    require(wheels.size() >= 2, "Missing wheels");
    for (auto &name : wheels) actuator(name);
    auto checkMount = [&](const Json &m) {
        require(bodies.contains(field(m, "mountLink")), "Unknown mountLink");
        const auto &pose = m.at("localPose");
        if (pose.contains("rpyDeg")) length2(pose.at("rpyDeg"));
        return length2(pose.at("xyz"));
    };
    const auto &mounts = robot.at("mounts");
    for (auto key : {"fpv", "muzzle"}) {
        double offset = checkMount(mounts.at(key));
        require(mounts.at(key).at("mountLink") == pitch.at("link") && (key == string_view("fpv") || offset > 1e-8), "Invalid sight attachment");
    }
    for (auto key : {"industrialCameras", "lidars"}) if (mounts.contains(key))
        for (auto &item : mounts.at(key)) checkMount(item);
    int index = 0;
    for (auto &armor : mounts.at("armor")) {
        require(armor.at("id") == index++ && armor.at("parentLink") == "base_link" && length2(armor.at("outwardNormalMj")) > 1e-8,
                "Invalid armor layout");
        length2(armor.at("localPosMj"));
    }
    require(index > 0, "Missing armor");
    checkVisual(resolve(root, field(robot, "visualPath")), readJson(resolve(root, field(robot, "materialsPath"))), synced, bodies);
    if (!fs::exists(root / "ecu.json")) return;
    const auto ecu = readJson(resolve(root, "ecu.json"));
    auto &boards = ecu.at("boards");
    require(ecu.at("schemaVersion") == 2 && boards.is_array() && !boards.empty() && boards.size() <= 32, "Invalid ECU");
    Names ids;
    for (auto &board : boards) {
        auto boardId = field(board, "boardId");
        require(identifier(boardId) && ids.insert(lower(boardId)).second && field(board, "mips", 1) > 0 &&
                bodies.contains(field(board, "mountLink")), "Invalid board");
        resolve(root, field(board, "firmwarePath"));
        boardProfile(board);
    }
}
} // namespace sm
