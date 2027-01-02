#pragma once
#include "probe.hpp"
#include <ostream>

namespace sm::emberprobe {

// Emits EmberProbe's discovery profile block during `noinit` probing.
bool describe(const string &command, int port, std::ostream &out);

// Handles EmberProbe-specific Tcl wrappers and target-identity/flash-check scripts.
// Returns std::nullopt for standard OpenOCD Tcl scripts.
std::optional<string> intercept(Shell &shell, const string &script, bool network);

// Emits EmberProbe sync markers from `set _ep_sync EP_SYNC_*` without leaking EP_* into core commands.
bool interceptSet(const Strings &args, std::ostream &out);

// Executes `emberprobe_read_scatter` (version or scatter region list).
string readScatter(Probe &probe, const Strings &args);

} // namespace sm::emberprobe
