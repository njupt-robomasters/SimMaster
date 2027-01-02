#pragma once
#include <string_view>

namespace sm::cli {
inline constexpr char launchUri[] = "simmaster-engine://launch";
inline constexpr char webPage[] = "https://simmaster.app/";

// Never interpret the URL as options. Browsers may append an empty root path
// and normalize scheme/host case.
constexpr bool isLaunchUri(std::string_view uri) {
    if (uri.ends_with('/')) uri.remove_suffix(1);
    constexpr std::string_view target{launchUri};
    if (uri.size() != target.size()) return false;
    for (size_t i = 0; i < target.size(); ++i) {
        char c = uri[i];
        if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
        if (c != target[i]) return false;
    }
    return true;
}

// desktopLaunch is only meaningful for an invocation without arguments.
bool desktopLaunch();
void backgroundLaunch();
void openWebPage();
} // namespace sm::cli
