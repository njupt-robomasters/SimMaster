#pragma once
#include <string>
#include <string_view>

namespace sm::robot {
// Shared by the native renderer (C++17) and Engine (C++20). Paths are relative
// to one robot. Use the same decision on case-sensitive and insensitive disks.
inline bool bodyPath(std::string_view path) {
    if (path.find_first_of("?#%") != path.npos) return false;
    std::string name = "/";
    name.append(path);
    for (auto &c : name) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    const auto file = name.substr(name.rfind('/') + 1);
    auto ends = [&](std::string_view suffix) {
        return file.size() >= suffix.size() && file.compare(file.size() - suffix.size(), suffix.size(), suffix) == 0;
    };
    return name.find("/local/") == name.npos && name.find("/firmware/") == name.npos &&
           file != "ecu.json" && file != "motors.json" && file != "supercaps.json" &&
           !ends(".board.json") && !ends(".elf");
}
} // namespace sm::robot
