#pragma once

namespace sm::cli {
// These operations apply only to the current user's simmaster-engine handler.
void registerEngine();
void unregisterEngine();
bool engineRegistered();
} // namespace sm::cli
