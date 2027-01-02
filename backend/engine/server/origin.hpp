#pragma once
#include "core/system.hpp"

namespace sm {
inline bool validPort(string_view v) {
    if (v.empty() || v.front() == '0') return false;
    unsigned port = 0;
    const auto result = std::from_chars(v.data(), v.data() + v.size(), port);
    return result.ec == std::errc{} && result.ptr == v.data() + v.size() && port >= 1 && port <= 65535;
}

inline bool trustedOrigin(string origin, const Options &opts, bool validateOnly = false) {
    if (origin == "null" || origin == "file://") return opts.embedded && !validateOnly;
    origin = lower(origin);
    const bool https = origin.starts_with("https://");
    if (!https && !origin.starts_with("http://")) return false;
    auto host = origin.substr(https ? 8 : 7);
    auto colon = host.rfind(':');
    string port;
    if (colon != string::npos && !host.ends_with(']')) {
        port = host.substr(colon + 1);
        if (!validPort(port)) return false;
        host.resize(colon);
    }
    if (host == "[::1]" || host == "localhost" || host == "127.0.0.1") return true;
    if (host.empty() || host.size() > 253) return false;
    for (const auto &label : split(host, '.')) {
        if (label.empty() || label.size() > 63 || label.front() == '-' || label.back() == '-' ||
            label.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") != label.npos) return false;
    }
    return validateOnly || opts.origins.contains(origin) || (https && (port.empty() || port == "443") &&
           (host == "simmaster.app" || host == "preview.simmaster.app" || host == "canary.simmaster.app" ||
            host == "simmaster.pages.dev" || host.ends_with(".simmaster.pages.dev")));
}
} // namespace sm
