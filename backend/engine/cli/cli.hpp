#pragma once
#include "core/system.hpp"

namespace sm::cli {
enum class Launch { CommandLine, Desktop, Protocol };

int serve(Options options, Launch mode);
int dispatchEngine(const Strings &args);

void configure(const Strings &args, std::istream &in, std::ostream &out);
Json effectiveSettings(const Options &options);

int runDoctor(const Strings &args);

// These operations apply only to the current user's simmaster-engine handler.
void registerEngine();
void unregisterEngine();
bool engineRegistered();
} // namespace sm::cli
