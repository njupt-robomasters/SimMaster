#pragma once
#include "core/system.hpp"

namespace sm::cli {
enum class Launch { CommandLine, Desktop, Protocol };
int serve(Options options, Launch mode);
int dispatchEngine(const Strings &args);
} // namespace sm::cli
