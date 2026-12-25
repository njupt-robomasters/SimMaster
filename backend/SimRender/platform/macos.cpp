#include "platform.hpp"
#include "logger.hpp"

#include <arpa/inet.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstring>
#include <stdexcept>
#include <thread>

// macOS platform adapter (Metal + Cocoa window interface reserved for future macOS activation).
namespace simrender::platform {

struct NativeWindow::Impl {
    Diligent::NativeWindow native{};
    unsigned w = 1280, h = 720;
};

NativeWindow::NativeWindow(unsigned width, unsigned height, bool, bool, bool) : impl_(std::make_unique<Impl>()) {
    impl_->w = width;
    impl_->h = height;
    throw std::runtime_error("macOS Cocoa window host is reserved and not yet implemented");
}
NativeWindow::~NativeWindow() = default;
bool NativeWindow::poll() { return false; }
void NativeWindow::showAfterFirstFrame(bool) {}
InputState NativeWindow::consumeInput() { return {}; }
std::pair<unsigned, unsigned> NativeWindow::size() const { return {impl_->w, impl_->h}; }
float NativeWindow::dpiScale() const { return 1.f; }
double NativeWindow::displayRefreshHz() { return 60.0; }
void NativeWindow::setTitle(const std::string &) {}
void NativeWindow::setUiEnabled(bool) {}
void NativeWindow::setUiScale(unsigned, unsigned, unsigned, unsigned) {}
void NativeWindow::setUiPanelRects(UiRect, UiRect) {}
void NativeWindow::cancelInput() {}
const Diligent::NativeWindow &NativeWindow::nativeHandle() const { return impl_->native; }

std::string driverVersion(Diligent::IRenderDevice *) { return "unknown"; }

std::vector<AdapterInfo> enumerateAdapters(bool, bool) {
    throw std::runtime_error("macOS Metal backend is reserved and not yet implemented");
}
void createGraphicsDevice(const AdapterInfo &, bool, GraphicsContext &) {
    throw std::runtime_error("macOS Metal backend is reserved and not yet implemented");
}
void createWindowSwapChain(GraphicsContext &, const NativeWindow &) {
    throw std::runtime_error("macOS Metal swap chain is reserved and not yet implemented");
}
void presentWindowSwapChain(GraphicsContext &, bool) {}
const char *graphicsBackendLabel() { return "Metal"; }
FenceWaitResult waitForFence(Diligent::IFence *fence, uint64_t value, uint32_t) {
    if (!fence) return FenceWaitResult::Completed;
    fence->Wait(value);
    const uint64_t completed = fence->GetCompletedValue();
    if (completed == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
    return completed >= value ? FenceWaitResult::Completed : FenceWaitResult::Timeout;
}
std::string describeDeviceRemovedReason(Diligent::IRenderDevice *) { return {}; }
void installCrashHandler() {}

bool createExclusiveFile(const std::filesystem::path &path) {
    const int fd = ::open(path.c_str(), O_CREAT | O_WRONLY | O_EXCL, 0644);
    if (fd < 0) return false;
    ::close(fd);
    return true;
}

TcpClient::~TcpClient() { close(); }
bool TcpClient::connectLoopback(uint16_t port, int) {
    close();
    const int s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s < 0) return false;
    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr)) != 0) { ::close(s); return false; }
    sock_ = static_cast<intptr_t>(s);
    return true;
}
void TcpClient::close() { if (sock_ != -1) { ::close(static_cast<int>(sock_)); sock_ = -1; } }
bool TcpClient::isConnected() const { return sock_ != -1; }
int TcpClient::pollReadable(int timeoutMs) {
    if (sock_ == -1) return -1;
    pollfd pfd{static_cast<int>(sock_), POLLIN, 0};
    return ::poll(&pfd, 1, timeoutMs);
}
bool TcpClient::readExact(void *dst, size_t bytes, int timeoutMs) {
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    while (got < bytes) {
        if (pollReadable(timeoutMs) <= 0) return false;
        const ssize_t n = ::recv(static_cast<int>(sock_), p + got, bytes - got, 0);
        if (n <= 0) return false;
        got += static_cast<size_t>(n);
    }
    return true;
}
bool TcpClient::writeAll(const void *src, size_t bytes) {
    const auto *p = static_cast<const char *>(src);
    size_t sent = 0;
    while (sent < bytes) {
        const ssize_t n = ::send(static_cast<int>(sock_), p + sent, bytes - sent, 0);
        if (n <= 0) return false;
        sent += static_cast<size_t>(n);
    }
    return true;
}

struct SystemMonitor::Impl {};
SystemMonitor::SystemMonitor(uint64_t, uint32_t) : impl_(std::make_unique<Impl>()) {}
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

} // namespace simrender::platform
