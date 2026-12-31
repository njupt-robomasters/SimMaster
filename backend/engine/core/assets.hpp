#pragma once
#include "system.hpp"

namespace sm {
struct Forbidden : std::runtime_error { Forbidden() : std::runtime_error("Forbidden") {} };
class Assets {
    const fs::path local, blobs, views;
    std::mutex mutex;
    fs::path current;
    std::map<string, fs::path> published;
    std::map<string, size_t> expected;
    string active, pending;
    bool overlay = false;
    Json validate(const Json &plan) const;
    fs::path assemble(const Json &files);
public:
    static constexpr size_t maxArchive = 128 << 20;
    using Authorize = std::function<void()>;
    explicit Assets(const Options &options);
    ~Assets();
    bool isLocal() const { return !local.empty(); }
    bool overridden();
    fs::path root();
    Json plan(const Json &body, const Authorize &check);
    void upload(const string &hash, string_view contents, const Authorize &check);
    void commit(const Json &body, const Authorize &check);
};
const Json &boardProfile(const Json &binding);
void validateRobot(const fs::path &root);
void validateRelative(string_view path);
} // namespace sm
