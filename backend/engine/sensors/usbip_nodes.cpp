#include "usbip.hpp"
#include <limits>

namespace sm::usbip {
namespace {
constexpr string_view names = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-";
bool digits(string_view suffix) {
    return !suffix.empty() && suffix.find_first_not_of("0123456789") == suffix.npos && decimal(suffix) >= 0;
}
string pad(int value) {
    auto text = to_string(value);
    return string(text.size() < 3 ? 3 - text.size() : 0,'0') + text;
}
}

void validateLink(const string &path) {
    require(path.starts_with("/dev/") && path.size() > 5 && path.size() <= 260 &&
            path.find_first_not_of(names,5) == path.npos && path != "/dev/." && path.find("..") == path.npos,
            "软链仅允许 /dev/ 下的安全名称");
}
bool validTarget(const string &target) {
    for (string_view prefix : {"/dev/video","/dev/ttyACM"}) {
        if (target.starts_with(prefix) && digits(string_view(target).substr(prefix.size()))) return true;
    }
    return false;
}
Strings linkPaths(const string &base, size_t count) {
    if (base.empty() || !count) return {};
    validateLink(base);
    if (count == 1) return {base};
    require(count <= 256,"USB 接口数量异常");
    auto cut = base.find_last_not_of("0123456789")+1;
    const int first = cut == base.size() ? 0 : decimal(string_view(base).substr(cut));
    require(first >= 0 && first <= std::numeric_limits<int>::max()-int(count-1),"软链编号超出范围");
    Strings paths;
    for (size_t i = 0; i < count; ++i) {
        paths.push_back(base.substr(0,cut) + to_string(first+int(i)));
        validateLink(paths.back());
    }
    return paths;
}
Strings sortedNodes(std::vector<Node> entries, const string &protocol) {
    const string prefix = protocol == "serial" ? "ttyACM" : "video";
    std::erase_if(entries,[&](const Node &entry) {
        return !entry.name.starts_with(prefix) || !digits(string_view(entry.name).substr(prefix.size()));
    });
    const auto index = [&](const Node &item) { return decimal(string_view(item.name).substr(prefix.size())); };
    std::sort(entries.begin(),entries.end(),[&](const Node &a, const Node &b) {
        return a.index == b.index ? index(a) < index(b) : a.index < b.index;
    });
    Strings nodes;
    for (const auto &entry : entries) nodes.push_back("/dev/"+entry.name);
    return nodes;
}
string usbfsPath(const string &bus, const string &device) {
    if (!digits(bus) || !digits(device) || decimal(bus) < 1 || decimal(device) < 1) return {};
    return "/dev/bus/usb/"+pad(decimal(bus))+"/"+pad(decimal(device));
}
} // namespace sm::usbip
