#pragma once
#include "system.hpp"

namespace sm {
class Log {
    enum class Severity { Info, Warn, Error };
    struct Window {
        std::deque<string> entries;
        size_t bytes = 0;
        bool truncated = false;
        void append(const string &entry);
        string text() const;
    };
    fs::path dir, current;
    std::ofstream stream;
    size_t currentBytes = 0;
    std::mutex mutex;
    size_t maxBytes = 10 << 20;
    size_t writeErrors = 0;
    int retention = 7;
    string level = "Info";
    std::map<string, Window> recent;
    void rotate();
    void record(const string &section, const string &message, Severity severity);
public:
    explicit Log(const fs::path &directory);
    void write(const string &section, const string &message, bool warning = false);
    void error(const string &section, const string &message);
    void policy(const Json &p);
    Json bundle();
};
} // namespace sm
