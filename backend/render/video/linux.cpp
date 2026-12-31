#include "driver.hpp"
#include "logger.hpp"

namespace render::video {
std::unique_ptr<Encoder> open(const Config &config) {
    try {
        return nvenc(config);
    } catch (const std::exception &error) {
        logMsg(LogLevel::Info, "NVENC unavailable: ", error.what());
    }
    return vaapi(config);
}
} // namespace render::video
