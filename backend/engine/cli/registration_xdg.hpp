#pragma once
#include <filesystem>
#include <fstream>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace sm::cli::xdg {
namespace fs = std::filesystem;
inline constexpr auto desktopId = "org.simmaster.engine.desktop";
inline constexpr auto mime = "x-scheme-handler/simmaster-engine";
inline constexpr auto signature = "X-SimMaster-Engine=true\n";

inline std::string desktopEntry(std::string_view executable) {
    if (!executable.starts_with('/')) throw std::invalid_argument("引擎路径必须是绝对路径");
    // Exec has two quoting layers. Escape literal field codes first, then the
    // quoted argument, then backslashes for the Desktop Entry string parser.
    std::string quoted;
    for (unsigned char c : executable) {
        if (c < 32 || c == 127) throw std::invalid_argument("引擎路径不能包含控制字符");
        if (c == '%') quoted += '%';
        if (c == '\\' || c == '"' || c == '$' || c == '`') quoted += "\\\\";
        if (c == '\\') quoted += '\\';
        quoted += char(c);
    }
    return std::string("[Desktop Entry]\nType=Application\nName=SimMaster Engine\nNoDisplay=true\nTerminal=false\n") +
           signature + "Exec=\"" + quoted + "\" --protocol %u\nMimeType=" + mime + ";\n";
}

inline std::string_view trim(std::string_view text) {
    auto first = text.find_first_not_of(" \t\r\n");
    if (first == text.npos) return {};
    return text.substr(first, text.find_last_not_of(" \t\r\n") + 1 - first);
}

// xdg-mime has no inverse of "default". Remove just our desktop ID from
// defaults and added associations. Preserve other schemes, applications and
// user comments, including desktop-specific files and CRLF line endings.
inline std::string removeAssociation(std::string_view data) {
    std::string result;
    bool association = false;
    while (!data.empty()) {
        const auto newline = data.find('\n');
        const auto line = data.substr(0, newline == data.npos ? data.size() : newline + 1);
        data.remove_prefix(line.size());
        const auto text = trim(line);
        if (text.starts_with('[')) association = text == "[Default Applications]" || text == "[Added Associations]";
        const auto split = line.find('=');
        if (!association || split == line.npos || trim(line.substr(0, split)) != mime) {
            result += line;
            continue;
        }
        auto names = trim(line.substr(split + 1));
        std::string kept;
        bool changed = false;
        while (!names.empty()) {
            const auto end = names.find(';');
            const auto id = trim(names.substr(0, end));
            if (id == desktopId) changed = true;
            else if (!id.empty()) kept.append(id).append(";");
            if (end == names.npos) break;
            names.remove_prefix(end + 1);
        }
        if (!changed) result += line;
        else if (!kept.empty()) {
            result += line.substr(0, split + 1);
            result += kept;
            if (line.ends_with("\r\n")) result += "\r\n";
            else if (line.ends_with('\n')) result += '\n';
        }
    }
    return result;
}

inline fs::path userDirectory(const char *configured, const char *home, const char *fallback) {
    if (configured && fs::path(configured).is_absolute()) return configured;
    if (!home || !fs::path(home).is_absolute()) throw std::runtime_error("找不到用户目录");
    return fs::path(home) / fallback;
}

class Registration {
public:
    using Run = std::function<std::string(const std::vector<std::string> &)>;
    using Write = std::function<void(const fs::path &, std::string_view)>;

    Registration(const fs::path &data, const fs::path &config, std::string_view executable, Run xdgMime, Write write)
        : file(data / "applications" / desktopId), config(config), entry(desktopEntry(executable)),
          xdgMime(std::move(xdgMime)), write(std::move(write)) {}

    bool active() const {
        return previousEntry() == entry && trim(xdgMime({"query", "default", mime})) == desktopId;
    }

    void install() const {
        const auto previous = previousEntry();
        if (previous != entry) write(file, entry);
        try {
            xdgMime({"default", desktopId, mime});
        } catch (...) {
            if (!previous) {
                fs::remove(file);
                removeDefaults();
            } else if (previous != entry) write(file, *previous);
            throw;
        }
    }

    void uninstall() const {
        const auto previous = previousEntry();
        if (previous && *previous != entry) throw std::runtime_error("当前协议指向其他引擎目录");
        removeDefaults();
        if (previous) fs::remove(file);
    }

private:
    fs::path file, config;
    std::string entry;
    Run xdgMime;
    Write write;

    void removeDefaults() const {
        for (const auto &dir : {config, file.parent_path()}) {
            if (!fs::exists(dir)) continue;
            for (const auto &item : fs::directory_iterator(dir)) {
                const auto name = item.path().filename().string();
                if (name != "mimeapps.list" && !name.ends_with("-mimeapps.list") &&
                    !(dir == file.parent_path() && name == "defaults.list")) continue;
                if (item.is_symlink() || !item.is_regular_file()) continue;
                const auto before = read(item.path());
                const auto after = removeAssociation(before);
                if (after != before) write(item.path(), after);
            }
        }
    }

    static std::string read(const fs::path &path) {
        std::ifstream input(path, std::ios::binary | std::ios::ate);
        const auto size = input.tellg();
        if (size < 0) throw std::runtime_error("无法读取当前用户的协议注册信息");
        std::string contents(static_cast<size_t>(size), '\0');
        if (!input.seekg(0).read(contents.data(), size)) throw std::runtime_error("协议注册信息读取不完整");
        return contents;
    }

    std::optional<std::string> previousEntry() const {
        auto status = fs::symlink_status(file);
        if (!fs::exists(status)) return {};
        if (!fs::is_regular_file(status)) throw std::runtime_error("引擎桌面入口无效");
        auto contents = read(file);
        if (contents.find(std::string("\n") + signature) == contents.npos)
            throw std::runtime_error("其他应用已占用引擎桌面入口");
        return contents;
    }
};
} // namespace sm::cli::xdg
