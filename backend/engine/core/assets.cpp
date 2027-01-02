#include "assets.hpp"
#include "robot_layers.hpp"
#include "sha256.hpp"
#include <miniz.h>
#include <pugixml.hpp>

namespace sm {
namespace {
constexpr size_t maxBlob = 25 << 20, maxPlan = 512 << 20, maxEntries = 2048;
string digest(string_view bytes) {
    Sha256 sha;
    sha.update(bytes.data(), bytes.size());
    return sha.finalHex();
}
bool verified(const fs::path &path, size_t size, string_view hash) {
    std::error_code ec;
    if (!fs::is_regular_file(fs::symlink_status(path, ec)) || fs::file_size(path, ec) != size) return false;
    Sha256 sha;
    std::ifstream input(path, std::ios::binary);
    std::array<char, 65536> buffer;
    while (input.read(buffer.data(), buffer.size()) || input.gcount()) sha.update(buffer.data(), input.gcount());
    return input.eof() && sha.finalHex() == hash;
}
void checkPath(const string &path, bool member = false) {
    validateRelative(path);
    const auto slash = path.find('/');
    const auto first = path.substr(0, slash);
    if (!member && path != "manifest.json") {
        static const std::set<string> allowed{"arenas", "environments", "robots", "i18n", "imports"};
        require(slash != path.npos && allowed.contains(first), "Invalid asset directory");
        if (first == "imports") {
            require(path.ends_with(".zip") && path.find('/', slash + 1) == path.npos &&
                    identifier(pathOf(path).stem().string()), "Invalid package ID");
            return;
        }
    }
    if (path.ends_with(".js") && (member || first == "robots")) return;
    static const std::set<string> extensions{".json", ".xml", ".glb", ".webp", ".png", ".jpg", ".hdr", ".stl",
                                              ".obj", ".elf", ".bin", ".svg", ".txt", ".md"};
    require(first != "imports" && extensions.contains(lower(pathOf(path).extension().string())), "Unknown asset format");
}
void checkRobotFile(const string &path, bool withLocal) {
    if (path.ends_with(".js"))
        require(path == "local/controller.js" || (path.starts_with("local/") && driverPath(path)), "Invalid robot script");
    if (path.starts_with("local/")) {
        require(withLocal, "Robot extension not selected");
        if (lower(path).ends_with(".elf")) require(isFactoryPath(path), "Invalid factory firmware path");
    } else require(robot::bodyPath(path), "Controller file outside local/");
}
void removeTree(const fs::path &target) {
    std::error_code ec;
    fs::remove_all(target, ec);
    if (!ec) return;
    // Clear read-only flags if needed before retrying cleanup.
    for (fs::recursive_directory_iterator it(target, ec), end; !ec && it != end; it.increment(ec)) {
        std::error_code permEc;
        fs::permissions(it->path(), fs::perms::owner_write, fs::perm_options::add, permEc);
    }
    ec.clear();
    fs::remove_all(target, ec);
}
void project(const fs::path &source, const fs::path &target) {
    fs::create_directories(target.parent_path());
    std::error_code ec;
    fs::create_hard_link(source, target, ec);
    if (ec) fs::copy_file(source, target);
}
struct Archive {
    mz_zip_archive zip{};
    ~Archive() { mz_zip_reader_end(&zip); }
};
void extractRobot(const fs::path &source, const fs::path &target, bool withLocal, size_t &remaining) {
    const auto data = readFile(source);
    Archive archive;
    auto zip = &archive.zip;
    require(mz_zip_reader_init_mem(zip, data.data(), data.size(), 0), "Unreadable package");
    const auto count = mz_zip_reader_get_num_files(zip);
    require(count && count <= 256 && !fs::exists(target), "Invalid package");
    std::optional<string> prefix;
    std::map<string, unsigned> members;
    size_t total = 0;
    for (unsigned i = 0; i < count; ++i) {
        mz_zip_archive_file_stat entry;
        require(mz_zip_reader_file_stat(zip, i, &entry), "Invalid ZIP directory");
        string name = entry.m_filename;
        require(name.size() <= 512 && mz_zip_reader_get_filename(zip, i, nullptr, 0) == name.size() + 1 &&
                ((entry.m_external_attr >> 16) & 0xf000) != 0xa000 && name.find_first_of("\\:") == name.npos &&
                std::none_of(name.begin(), name.end(), [](unsigned char c) { return c < 32; }), "Unsafe ZIP entry");
        if (entry.m_is_directory && name.ends_with('/')) name.pop_back();
        for (const auto &part : split(name, '/')) require(!part.empty() && part != "." && part != "..", "Invalid ZIP path");
        if (entry.m_is_directory) continue;
        require(entry.m_uncomp_size <= maxBlob && entry.m_uncomp_size <= remaining, "Asset size limit");
        remaining -= size_t(entry.m_uncomp_size);
        total += size_t(entry.m_uncomp_size);
        require(total <= Assets::maxArchive && members.emplace(name, i).second, "Invalid archive member");
        if (name == "robot.json" || name.ends_with("/robot.json")) {
            require(!prefix, "Multiple manifests");
            prefix = name.substr(0, name.size() - 10);
        }
    }
    require(prefix.has_value(), "Missing robot.json");
    require(std::count(prefix->begin(), prefix->end(), '/') <= 1, "Nested ZIP wrapper");
    std::set<string> paths;
    for (auto &[name, i] : members) {
        require(name.starts_with(*prefix), "Invalid ZIP wrapper");
        auto relative = name.substr(prefix->size());
        checkPath(relative, true);
        checkRobotFile(relative, withLocal);
        require(paths.insert(lower(relative)).second, "Duplicate member");
        mz_zip_archive_file_stat entry;
        require(mz_zip_reader_file_stat(zip, i, &entry), "ZIP entry missing");
        string content(size_t(entry.m_uncomp_size), 0);
        require(mz_zip_reader_extract_to_mem(zip, i, content.data(), content.size(), 0), "Corrupt ZIP member");
        writeFile(target / relative, content);
    }
}
void validateView(const fs::path &root, const std::set<string> &localRobotIds) {
    require(readJson(root / "manifest.json").at("files").is_array(), "Invalid manifest");
    for (const auto &entry : fs::recursive_directory_iterator(root)) {
        if (lower(utf8(entry.path().extension())) != ".xml") continue;
        pugi::xml_document doc;
        const auto xml = readFile(entry.path());
        require(doc.load_buffer(xml.data(), xml.size(), pugi::parse_default | pugi::parse_doctype) &&
                !doc.find_node([](auto node) { return node.type() == pugi::node_doctype; }), "Invalid XML");
        for (auto node : doc.select_nodes("//*[@file or @meshdir or @texturedir or @assetdir]")) {
            for (auto key : {"file", "meshdir", "texturedir", "assetdir"}) {
                string path = node.node().attribute(key).value();
                if (path.empty()) continue;
                require(path.front() != '/' && path.find_first_of("\\:") == path.npos, "Unsafe file reference");
                for (auto &part : split(path, '/')) require(part != "..", "Parent path in XML");
            }
        }
    }
    if (fs::is_directory(root / "robots")) {
        for (const auto &entry : fs::directory_iterator(root / "robots")) if (entry.is_directory() && entry.path().filename() != "shared")
            validateRobot(entry.path(), localRobotIds.contains(utf8(entry.path().filename())));
    }
}
} // namespace

void validateRelative(string_view path) {
    require(!path.empty() && path.size() <= 260 && path.find_first_not_of(
        "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-./") == path.npos, "Invalid asset path");
    for (const auto &part : split(path, '/')) {
        const auto stem = lower(part.substr(0, part.find('.')));
        const bool device = stem.size() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && std::isdigit(stem[3]);
        require(!part.empty() && part.size() <= 128 && part.front() != '.' && part.back() != '.' && !device &&
                stem != "con" && stem != "prn" && stem != "aux" && stem != "nul", "Invalid asset name");
    }
}
Assets::Assets(const Options &options)
    : local(fs::is_regular_file(options.assets / "manifest.json") ? options.assets : fs::path{}),
      blobs(options.cache / "blobs"), views(options.cache / "asset-views" / randomToken(16)), current(local) {
    // Standalone instances hold the directory lock, so stale view trees from prior crashes are safe to reap.
    if (!options.embedded) {
        const auto root = views.parent_path();
        std::error_code ec;
        if (fs::is_directory(root, ec) && !fs::is_symlink(root, ec)) {
            for (fs::directory_iterator it(root, ec), end; !ec && it != end; it.increment(ec)) {
                if (it->path() != views) removeTree(it->path());
            }
        }
    }
}
Assets::~Assets() {
    removeTree(views);
}
void Assets::pruneUnusedViewsLocked() {
    std::set<fs::path> keep;
    if (!current.empty()) keep.insert(current);
    for (const auto &[k, p] : published) if (!p.empty()) keep.insert(p);
    std::error_code ec;
    if (!fs::is_directory(views, ec)) return;
    for (fs::directory_iterator it(views, ec), end; !ec && it != end; it.increment(ec)) {
        if (!keep.contains(it->path())) removeTree(it->path());
    }
}
fs::path Assets::root() { std::lock_guard lock(mutex); return current; }
bool Assets::overridden() { std::lock_guard lock(mutex); return overlay; }
string Assets::Plan::key() const {
    // An embedded tree with the same imported ZIP can expose different local
    // controllers. The selected layers are part of the transaction and view.
    return digest(Json::array({files, localRobotIds}).dump());
}
Assets::Plan Assets::validate(const Json &body) const {
    Plan plan;
    const auto &files = body.at("files");
    require(files.is_array() && files.size() <= maxEntries, "Invalid plan");
    std::map<string, string> profiles;
    auto profile = [&](const string &id) {
        require(identifier(id) && lower(id) != "shared" && profiles.emplace(lower(id), id).first->second == id,
                "Invalid robot profile ID");
    };
    if (body.contains("localRobotIds")) {
        const auto &ids = body.at("localRobotIds");
        require(ids.is_array() && ids.size() <= maxEntries, "Invalid localRobotIds");
        for (const auto &item : ids) {
            auto id = item.get<string>();
            profile(id);
            require(plan.localRobotIds.insert(id).second, "Duplicate local robot ID");
        }
    }
    std::map<string, size_t> sizes;
    std::set<string> paths, imports, controllers;
    auto &accepted = plan.files;
    size_t total = 0;
    bool manifest = false;
    for (const auto &item : files) {
        const auto name = field(item, "path"), hash = field(item, "sha256");
        checkPath(name);
        const bool zip = name.starts_with("imports/");
        if (zip) {
            auto id = pathOf(name).stem().string();
            profile(id);
            imports.insert(id);
        } else if (name.starts_with("robots/shared/")) {
            require(name == "robots/shared/armor-module.glb" || name == "robots/shared/armor-matrix.png" ||
                    name == "robots/shared/rear-led.glb" || (!plan.localRobotIds.empty() && driverPath(name.substr(7))),
                    "Invalid shared robot asset");
        } else if (name.starts_with("robots/")) {
            auto slash = name.find('/', 7);
            require(slash != name.npos, "Missing robot file");
            auto id = name.substr(7, slash - 7);
            profile(id);
            auto relative = name.substr(slash + 1);
            checkRobotFile(relative, plan.localRobotIds.contains(id));
            if (relative == "local/ecu.json") controllers.insert(id);
        } else require(!lower(name).ends_with(".elf"), "Firmware outside a robot");
        require(paths.insert(lower(name)).second && hash.size() == 64 && hash.find_first_not_of("0123456789abcdef") == hash.npos &&
                item.at("size").is_number_unsigned(), "Invalid asset declaration");
        const auto size = item.at("size").get<size_t>();
        require(size > 0 && size <= (zip ? maxArchive : maxBlob) && (total += size) <= maxPlan &&
                sizes.emplace(hash, size).first->second == size, "Invalid asset size");
        if (name == "manifest.json") manifest = true;
        if (!isLocal() || zip) accepted.push_back({{"path", name}, {"sha256", hash}, {"size", size}});
    }
    require(isLocal() || manifest, "Missing manifest");
    for (const auto &id : plan.localRobotIds) {
        if (imports.contains(id)) continue;
        require(isLocal() ? fs::is_regular_file(local / "robots" / id / "local" / "ecu.json") : controllers.contains(id),
                "Missing local/ecu.json for " + id);
    }
    std::sort(accepted.begin(), accepted.end(), [](auto &a, auto &b) { return a.at("path") < b.at("path"); });
    return plan;
}
Json Assets::plan(const Json &body, const Authorize &check) {
    const auto plan = validate(body);
    const auto &files = plan.files;
    std::lock_guard lock(mutex);
    const auto key = plan.key();
    std::map<string, size_t> missing;
    Strings names;
    std::set<string> seen;
    for (const auto &entry : files) {
        auto hash = field(entry, "sha256");
        const auto size = entry.at("size").get<size_t>();
        if (seen.insert(hash).second && !verified(blobs / hash, size, hash)) {
            missing.emplace(hash, size);
            names.push_back(hash);
        }
    }
    check();
    pending = key;
    expected = std::move(missing);
    if (!expected.empty()) {
        published.clear();
        pruneUnusedViewsLocked();
    }
    const bool ready = (isLocal() && files.empty() && !overlay) || (active == key && published.contains(key));
    return {{"missing", names}, {"local", isLocal()}, {"ready", names.empty() && ready}};
}
void Assets::upload(const string &hash, string_view data, const Authorize &check) {
    require(digest(data) == hash, "Unexpected digest");
    std::lock_guard lock(mutex);
    require(expected.contains(hash) && expected.at(hash) == data.size(), "Unexpected blob");
    check();
    // Mark content-addressed blobs read-only on POSIX so hardlinked views cannot mutate cache entries.
    atomicWrite(blobs / hash, data, fs::perms::owner_read | fs::perms::group_read | fs::perms::others_read);
}
fs::path Assets::assemble(const Plan &plan) {
    const auto &files = plan.files;
    const auto &selected = plan.localRobotIds;
    auto view = views / randomToken(16);
    try {
        std::map<string, string> overrides;
        for (const auto &item : files) {
            const auto name = field(item, "path");
            if (name.starts_with("imports/")) {
                auto profile = pathOf(name).stem().string();
                overrides.emplace(lower(profile), profile);
            }
        }
        auto replaced = [&](const string &name) {
            if (!name.starts_with("robots/")) return false;
            auto id = name.substr(7, name.find('/', 7) - 7);
            auto it = overrides.find(lower(id));
            if (it == overrides.end()) return false;
            require(it->second == id, "Case mismatch in profile ID");
            return true;
        };
        if (isLocal()) for (auto it = fs::recursive_directory_iterator(local); it != fs::recursive_directory_iterator(); ++it) {
            const auto rel = it->path().lexically_relative(local);
            if (it->is_symlink()) continue;
            if (it->is_directory()) {
                const bool unselected = rel.filename() == "local" && rel.parent_path().parent_path() == "robots" &&
                                        !selected.contains(utf8(rel.parent_path().filename()));
                if (rel == "audio" || unselected || replaced(genericUtf8(rel))) it.disable_recursion_pending();
            } else if (it->is_regular_file()) project(it->path(), view / rel);
        }
        size_t remaining = maxPlan;
        for (const auto &item : files) {
            const auto name = field(item, "path");
            if (name.starts_with("imports/") || replaced(name)) continue;
            project(blobs / field(item, "sha256"), view / name);
            remaining -= item.at("size").get<size_t>();
        }
        for (const auto &item : files) {
            auto name = field(item, "path");
            if (!name.starts_with("imports/")) continue;
            const auto id = pathOf(name).stem().string();
            extractRobot(blobs / field(item, "sha256"), view / "robots" / id, selected.contains(id), remaining);
        }
        validateView(view, selected);
        return view;
    } catch (...) {
        std::error_code ec;
        fs::remove_all(view, ec);
        throw;
    }
}
void Assets::commit(const Json &body, const Authorize &check) {
    const auto plan = validate(body);
    const auto &files = plan.files;
    const auto key = plan.key();
    std::lock_guard lock(mutex);
    require(pending == key, "Asset plan changed");
    for (const auto &item : files) {
        auto hash = field(item, "sha256");
        require(verified(blobs / hash, item.at("size"), hash), "Missing or invalid blob");
    }
    check();
    if (!published.contains(key)) published[key] = files.empty() ? local : assemble(plan);
    check();
    current = published.at(key);
    active = key;
    overlay = std::any_of(files.begin(), files.end(), [](auto &item) { return field(item, "path").starts_with("imports/"); });
    pruneUnusedViewsLocked();
}
} // namespace sm
