#include "driver.hpp"
#include "logger.hpp"

namespace render::video {

std::unique_ptr<Encoder> vaapi(const Config &config) {
    // Non-NVIDIA Linux adapters fall back safely to BGRA8 until VA-API packed
    // SPS/PPS/IDR framing is verified on Intel/AMD hardware.
    logMsg(LogLevel::Info, "VA-API hardware encoding disabled for ", config.codec, "; falling back to BGRA8");
    throw std::runtime_error("VA-API hardware encoding unavailable; falling back to BGRA8");
}

} // namespace render::video
