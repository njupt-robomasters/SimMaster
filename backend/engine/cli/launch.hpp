#pragma once
#include <string_view>

namespace sm::cli {
inline constexpr char launchUri[] = "simmaster-engine://launch";
inline constexpr char webPage[] = "https://simmaster.app/";

// Never interpret the URL as options. Browsers may append an empty root path.
constexpr bool isLaunchUri(std::string_view uri) {
    if (uri.ends_with('/')) uri.remove_suffix(1);
    return uri == launchUri;
}

// desktopLaunch is only meaningful for an invocation without arguments.
bool desktopLaunch();
void backgroundLaunch();
void openWebPage();
} // namespace sm::cli
