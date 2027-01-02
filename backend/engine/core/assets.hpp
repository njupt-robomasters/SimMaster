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
    struct Plan {
        Json files = Json::array();
        std::set<string> localRobotIds;
        string key() const;
    };
    Plan validate(const Json &body) const;
    fs::path assemble(const Plan &plan);
    void pruneUnusedViewsLocked();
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
// Body-only validation never opens the optional subtree. HIL requests the
// validated ECU explicitly so binding and programming use the same manifest.
Json validateRobot(const fs::path &root, bool withLocal);
bool isFactoryPath(string_view relative);
fs::path factoryFirmware(const fs::path &root, const Json &binding);
bool driverPath(string_view name);
fs::path driverFile(const fs::path &root, const string &name);
void validateRelative(string_view path);
} // namespace sm
