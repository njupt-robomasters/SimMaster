#pragma once
#include "usb.hpp"

namespace sm {
class Mounts {
    const Options &opts;
    Log &log;
    std::unique_ptr<Child> keepAlive;
    struct Mount { string distro; int port = -1; Strings nodes; };
    std::array<Mount,3> mounts;
    Json helper(const string &distro, Strings args, UsbServer *server);
public:
    explicit Mounts(const Options &opts, Log &log) : opts(opts), log(log) {}
    ~Mounts();
    Strings distros();
    bool hold(const string &distro, bool enabled);
    void attach(UsbServer &server, const string &distro, int bus, const string &protocol, const string &link);
    void detach(int bus);
    const Strings &nodes(int bus) const { return mounts[bus].nodes; }
};
#ifdef _WIN32
fs::path wsl();
#endif
} // namespace sm
