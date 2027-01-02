#include "world.hpp"
#include "core/assets.hpp"
#include "sha256.hpp"
#include <pugixml.hpp>
#ifdef _WIN32
#include <windows.h>
#endif

namespace sm {
void loadMujoco(const fs::path &root) {
#ifdef _WIN32
    auto file = root / "runtime" / "mujoco" / "mujoco.dll";
    if (!LoadLibraryExW(file.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32))
        throw std::runtime_error("MuJoCo runtime missing: " + utf8(file));
#endif
    if (mj_version() != mjVERSION_HEADER) throw std::runtime_error("MuJoCo ABI version mismatch");
}
namespace {
pugi::xml_node child(pugi::xml_node parent, const char *name) {
    auto n = parent.child(name);
    return n ? n : parent.append_child(name);
}
void set(pugi::xml_node n, const char *key, const string &value) {
    auto a = n.attribute(key);
    if (!a) a = n.append_attribute(key);
    a.set_value(value.c_str());
}
void prefix(pugi::xml_node node, const char *key, const char *prefix = "r0_") {
    auto a = node.attribute(key);
    if (a) a.set_value((string(prefix) + a.value()).c_str());
}
struct Vfs {
    mjVFS vfs{};
    Sha256 hash;
    Vfs() { mj_defaultVFS(&vfs); }
    ~Vfs() { mj_deleteVFS(&vfs); }
    void add(const string &name, const string &data) {
        require(data.size() < INT_MAX && !mj_addBufferVFS(&vfs, name.c_str(), data.data(), int(data.size())), "Invalid MJCF resource");
        uint64_t length = data.size();
        hash.update(&length, sizeof(length));
        hash.update(data.data(), data.size());
    }
};
pugi::xml_document parse(const fs::path &file) {
    auto bytes = readFile(file);
    pugi::xml_document doc;
    require(doc.load_buffer(bytes.data(), bytes.size()) && doc.child("mujoco"), "Invalid MJCF: " + utf8(file));
    return doc;
}
void addProxies(pugi::xml_node world) {
    for (int i = 0; i < 13; ++i) {
        auto b = world.append_child("body");
        auto name = "remote_" + to_string(i);
        set(b, "name", name);
        set(b, "mocap", "true");
        set(b, "pos", "0 0 " + to_string(60 + i*2));
        auto g = b.append_child("geom");
        set(g, "name", name + "_geom");
        set(g, "type", "cylinder");
        set(g, "size", "0.28 0.25");
        set(g, "contype", "4"); set(g, "conaffinity", "2"); set(g, "group", "2");
        set(g, "friction", "0.15 0.005 0.001");
        set(g, "solref", "0.006 1"); set(g, "solimp", "0.95 0.99 0.001");
    }
}
}
Model buildModel(const fs::path &arena, const fs::path &robot, const fs::path &cache) {
    auto scene = parse(arena), package = parse(robot);
    auto root = scene.child("mujoco"), unit = package.child("mujoco");
    if (auto include = root.child("include")) {
        require(string_view(include.attribute("file").value()) == "props.xml", "Unknown arena include");
        auto props = parse(arena.parent_path() / "props.xml");
        for (auto element : props.child("mujoco").children()) root.insert_copy_before(element, include);
        root.remove_child(include);
    }
    require(!scene.select_node("//include") && !package.select_node("//include"), "Nested MJCF includes are disabled");
    auto compiler = child(root, "compiler");
    set(compiler, "angle", "radian"); set(compiler, "autolimits", "true");
    compiler.remove_attribute("meshdir");
    auto opt = child(root, "option");
    set(opt, "timestep", "0.001"); set(opt, "gravity", "0 0 -9.81");
    set(opt, "integrator", "implicitfast"); set(opt, "solver", "Newton"); set(opt, "iterations", "36");
    set(child(opt, "flag"), "multiccd", "disable");
    auto size = child(root, "size");
    set(size, "nconmax", "512"); set(size, "njmax", "2048");
    auto world = child(root, "worldbody"), asset = child(root, "asset");
    Vfs files;
    int index = 0;
    auto addMesh = [&](pugi::xml_node mesh, const fs::path &dir) {
        string relative = mesh.attribute("file").value();
        if (relative.empty()) return;
        validateRelative(relative);
        string name = "mesh" + to_string(index++) + pathOf(relative).extension().string();
        files.add(name, readFile(dir / relative));
        set(mesh, "file", name);
    };
    for (auto n : scene.select_nodes("/mujoco/asset/mesh")) addMesh(n.node(), arena.parent_path());
    for (auto mesh : unit.child("asset").children("mesh")) {
        auto n = asset.append_copy(mesh);
        prefix(n, "name", "hil_");
        addMesh(n, robot.parent_path());
    }
    auto body = world.append_copy(unit.child("worldbody").child("body"));
    require(body, "Missing robot body");
    set(body, "pos", "0 0 0.205");
    for (auto node : body.select_nodes(".//camera")) node.node().parent().remove_child(node.node());
    for (auto n : body.select_nodes("descendant-or-self::*")) {
        auto node = n.node();
        prefix(node, "name");
        if (string_view(node.name()) != "geom") continue;
        set(node, "contype", "2"); set(node, "conaffinity", "5");
        node.remove_attribute("material");
        prefix(node, "mesh", "hil_");
    }
    for (auto section : {"contact", "equality", "tendon", "actuator"}) for (auto source : unit.children(section)) {
        auto destination = child(root, section);
        for (auto entry : source.children()) {
            auto copy = destination.append_copy(entry);
            for (auto n : copy.select_nodes("descendant-or-self::*"))
                for (auto a : {"name", "body1", "body2", "joint", "joint1", "joint2", "geom", "geom1", "geom2",
                               "site", "site1", "site2", "tendon", "tendon1", "tendon2"}) prefix(n.node(), a);
        }
    }
    addProxies(world);
    std::ostringstream xml;
    scene.save(xml, "", pugi::format_raw);
    files.add("scene.xml", xml.str());
    auto key = files.hash.finalHex();
    auto target = cache / "physics" / ("hil-" + to_string(mj_version()) + "-" + key + ".mjb");
    if (fs::is_regular_file(target) && !fs::is_symlink(target)) {
        auto data = readFile(target);
        Sha256 sha;
        if (data.size() > 64) {
            sha.update(data.data()+64, data.size()-64);
            if (data.compare(0, 64, sha.finalHex()) == 0) {
                if (auto m = mj_loadModelBuffer(data.data()+64, data.size()-64)) return {m, mj_deleteModel};
            }
        }
    }
    char error[1024]{};
    Model model(mj_loadXML("scene.xml", &files.vfs, error, sizeof(error)), mj_deleteModel);
    if (!model) throw std::runtime_error(string("MuJoCo: ") + error);
    auto length = mj_sizeModel(model.get());
    string data(64 + length, '\0');
    mj_saveModel(model.get(), nullptr, data.data()+64, length);
    Sha256 sha;
    sha.update(data.data()+64, length);
    data.replace(0, 64, sha.finalHex());
    atomicWrite(target, data);
    // Bound historical compiled .mjb physics cache entries so custom robot iterations cannot grow unbounded.
    constexpr size_t maxPhysicsCacheFiles = 32;
    struct CacheEntry {
        fs::path path;
        fs::file_time_type modified;
    };
    std::vector<CacheEntry> entries;
    std::error_code ec;
    for (fs::directory_iterator it(target.parent_path(), ec), end; !ec && it != end; it.increment(ec)) {
        const auto name = utf8(it->path().filename());
        if (!name.starts_with("hil-") || !name.ends_with(".mjb")) continue;
        std::error_code itemEc;
        if (!fs::is_regular_file(it->symlink_status(itemEc)) || itemEc) continue;
        const auto modified = it->last_write_time(itemEc);
        if (!itemEc) entries.push_back({it->path(), modified});
    }
    if (entries.size() > maxPhysicsCacheFiles) {
        std::sort(entries.begin(), entries.end(), [](const auto &a, const auto &b) {
            return a.modified != b.modified ? a.modified > b.modified : a.path > b.path;
        });
        for (size_t i = maxPhysicsCacheFiles; i < entries.size(); ++i) {
            if (entries[i].path == target) continue;
            std::error_code rmEc;
            fs::remove(entries[i].path, rmEc);
        }
    }
    return model;
}
} // namespace sm
