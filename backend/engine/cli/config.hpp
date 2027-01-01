#pragma once
#include "core/system.hpp"

namespace sm::cli {
void configure(const Strings &args, std::istream &in, std::ostream &out);
Json effectiveSettings(const Options &options);
} // namespace sm::cli
