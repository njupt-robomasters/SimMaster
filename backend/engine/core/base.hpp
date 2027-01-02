#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <charconv>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <utility>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
#include <json.hpp>

namespace sm {
namespace fs = std::filesystem;
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;
using Json = nlohmann::json;
using Bytes = std::vector<uint8_t>;
using View = std::span<const uint8_t>;
using Strings = std::vector<std::string>;
using std::string;
using std::string_view;
using std::to_string;
static_assert(std::endian::native == std::endian::little);

inline uint64_t nowNs() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
}
inline fs::path pathOf(string_view text) {
    return fs::path(std::u8string_view(reinterpret_cast<const char8_t *>(text.data()), text.size()));
}
inline string utf8(const fs::path &path) {
    auto u = path.u8string();
    return {reinterpret_cast<const char *>(u.data()), u.size()};
}
inline string genericUtf8(const fs::path &path) {
    auto u = path.generic_u8string();
    return {reinterpret_cast<const char *>(u.data()), u.size()};
}
inline string lower(string s) {
    for (char &c : s) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return s;
}
inline string trim(string_view s) {
    auto start = s.find_first_not_of(" \t\r\n");
    return start == s.npos ? "" : string(s.substr(start, s.find_last_not_of(" \t\r\n") - start + 1));
}
inline Strings split(string_view s, char separator) {
    Strings out;
    for (;;) {
        const auto end = s.find(separator);
        out.emplace_back(s.substr(0, end));
        if (end == s.npos) return out;
        s.remove_prefix(end + 1);
    }
}
inline bool identifier(string_view value) {
    return !value.empty() && value.size() <= 64 && value.find_first_not_of(
        "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-") == value.npos;
}
inline void require(bool valid, const string &message) {
    if (!valid) throw std::invalid_argument(message);
}
// Optional fields sent as null have the same meaning as omitted fields on the wire.
template<class T> T field(const Json &object, const char *name, T fallback) {
    const auto it = object.find(name);
    return it == object.end() || it->is_null() ? fallback : it->get<T>();
}
inline string field(const Json &object, const char *name, const char *fallback = "") {
    return field<string>(object, name, fallback);
}
template<class T> T load(const void *source) {
    T result;
    std::memcpy(&result, source, sizeof(T));
    return result;
}
template<class T> void store(void *target, T value) {
    std::memcpy(target, &value, sizeof(T));
}
inline string readFile(const fs::path &path) {
    std::error_code ec;
    const auto status = fs::status(path, ec);
    if (ec || !fs::is_regular_file(status)) throw std::runtime_error("Cannot open " + utf8(path));
    const auto length = fs::file_size(path, ec);
    if (ec) throw std::runtime_error("Cannot open " + utf8(path));
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("Cannot open " + utf8(path));
    string data(static_cast<size_t>(length), '\0');
    if (length && !input.read(data.data(), static_cast<std::streamsize>(length)))
        throw std::runtime_error("Cannot read " + utf8(path));
    return data;
}
inline Json readJson(const fs::path &path) { return Json::parse(readFile(path)); }
inline void writeFile(const fs::path &path, string_view bytes) {
    fs::create_directories(path.parent_path());
    std::ofstream file(path, std::ios::binary | std::ios::trunc);
    file.exceptions(std::ios::badbit | std::ios::failbit);
    file.write(bytes.data(), bytes.size());
    file.close();
}
} // namespace sm
