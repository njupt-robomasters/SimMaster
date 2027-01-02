#include "host.hpp"

#include <mach-o/dyld.h>
#include <unistd.h>

#include <thread>

namespace render::platform {

struct SystemMonitor::Impl {};
SystemMonitor::SystemMonitor(uint64_t, uint32_t, bool) : impl_(std::make_unique<Impl>()) {}
SystemMonitor::~SystemMonitor() = default;
SystemLoad SystemMonitor::read() { return {}; }

struct FramePacer::Impl { Clock::time_point deadline{}; };
FramePacer::FramePacer() : impl_(std::make_unique<Impl>()) {}
FramePacer::~FramePacer() = default;
void FramePacer::reset() { impl_->deadline = {}; }
void FramePacer::wait(Clock::time_point frameStart, int targetFps) {
    if (targetFps <= 0) { impl_->deadline = {}; return; }
    const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1.0 / targetFps));
    if (impl_->deadline < frameStart - period || impl_->deadline > frameStart + period) impl_->deadline = frameStart;
    impl_->deadline += period;
    if (Clock::now() < impl_->deadline) std::this_thread::sleep_until(impl_->deadline);
}

std::filesystem::path executablePath() {
    uint32_t size = 0;
    _NSGetExecutablePath(nullptr, &size);
    std::string buf(size, '\0');
    _NSGetExecutablePath(buf.data(), &size);
    return std::filesystem::canonical(buf);
}
uint32_t processId() { return static_cast<uint32_t>(getpid()); }
void localTime(std::time_t tt, std::tm &out) { localtime_r(&tt, &out); }
std::vector<std::filesystem::path> candidateCjkFonts() {
    return {"/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc"};
}

} // namespace render::platform
