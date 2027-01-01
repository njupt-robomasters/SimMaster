#pragma once
#include "usb.hpp"
#include "usbip.hpp"

namespace sm {
class Mounts {
    const Options &opts;
    Log &log;
    std::unique_ptr<Child> keepAlive;
#ifdef __linux__
    usbip::Session session{opts.data/"usbip.json"};
#endif
    struct Mount { string distro; int port = -1; string id; Strings nodes; };
    std::array<Mount,9> mounts;
    Json helper(const string &distro, Strings args, UsbServer *server, bool closing = false);
    void applyEntry(const Json &entry, const string &distro);
public:
    struct SerialSpec {
        uint8_t bus = 2;
        Strings symlinks;
    };
    explicit Mounts(const Options &opts, Log &log) : opts(opts), log(log) {}
    ~Mounts();
    void allowRetry(Clock::time_point requestedAt = Clock::now());
    void close();
    bool interactive() const;
    Strings distros();
    bool hold(const string &distro, bool enabled);
    void attach(UsbServer &server, const string &distro, int bus, const string &protocol, const string &link);
    void attachSerial(UsbServer &server, const string &distro, const std::vector<SerialSpec> &specs);
    void detach(int bus, bool closing = false);
    void detachMany(const std::vector<int> &buses, bool closing = false);
#ifdef __linux__
    void loopbackAliases(const Strings &cidrs, bool add, bool closing = false);
#endif
    const Strings &nodes(int bus) const { return mounts.at(size_t(bus)).nodes; }
};
} // namespace sm
