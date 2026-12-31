#pragma once
#include "core/base.hpp"

namespace sm {
#ifdef _WIN32
fs::path wsl();
#endif
namespace sensors {
int runUsbip(const Strings &args);
#ifdef _WIN32
Strings wslDistros();
#endif
} // namespace sensors
} // namespace sm
