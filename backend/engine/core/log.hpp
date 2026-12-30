#pragma once
#include "system.hpp"

namespace sm {
class Log {
    fs::path dir, current;
    std::mutex mutex;
    size_t maxBytes = 10 << 20;
    int retention = 7;
    string level = "Info";
    std::map<string, string> recent;
    void rotate();
public:
    explicit Log(const fs::path &directory);
    void write(const string &section, const string &message, bool warning = false);
    void policy(const Json &p);
    Json bundle();
};
} // namespace sm
