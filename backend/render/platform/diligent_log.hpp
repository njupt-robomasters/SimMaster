#pragma once
#include "platform.hpp"
#include "logger.hpp"

namespace render::platform::diligent_log {
using namespace Diligent;

inline void DILIGENT_CALL_TYPE messageCallback(DEBUG_MESSAGE_SEVERITY severity, const Char *message,
                                               const Char *, const Char *, int) {
    const LogLevel lvl = severity >= DEBUG_MESSAGE_SEVERITY_ERROR       ? LogLevel::Error
                       : severity >= DEBUG_MESSAGE_SEVERITY_WARNING     ? LogLevel::Warn
                                                                        : LogLevel::Debug;
    logMsg(lvl, severity >= DEBUG_MESSAGE_SEVERITY_FATAL_ERROR ? "[FATAL][Diligent] " : "[Diligent] ", message ? message : "");
}

} // namespace render::platform::diligent_log
