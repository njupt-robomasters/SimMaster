#include "host.hpp"
#include "logger.hpp"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sched.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <ctime>
#include <fstream>
#include <memory>
#include <mutex>
#include <sstream>
#include <thread>

namespace fs = std::filesystem;

namespace render::platform {

std::vector<std::string> commandLine(int argc, char **argv) {
    return {argv, argv + argc};
}

void installCrashHandler() {}

bool createExclusiveFile(const fs::path &path) {
    const int fd = ::open(path.c_str(), O_CREAT | O_WRONLY | O_EXCL, 0644);
    if (fd < 0) return false;
    ::close(fd);
    return true;
}

// ---------------- TcpClient (POSIX sockets) ----------------

static bool socketFailure(const char *operation, int error) {
    logMsg(LogLevel::Error, "TCP ", operation, " failed, errno=", error);
    return false;
}

TcpClient::~TcpClient() { close(); }

bool TcpClient::connectLoopback(uint16_t port, int timeoutMs) {
    close();
    const int s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s < 0) return socketFailure("socket", errno);
    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
    timeval tv{timeoutMs / 1000, (timeoutMs % 1000) * 1000};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr)) != 0) {
        socketFailure("connectLoopback", errno);
        ::close(s);
        return false;
    }
    sock_ = static_cast<intptr_t>(s);
    return true;
}

void TcpClient::close() {
    if (sock_ != -1) {
        ::close(static_cast<int>(sock_));
        sock_ = -1;
    }
}

bool TcpClient::isConnected() const { return sock_ != -1; }

int TcpClient::pollReadable(int timeoutMs) {
    if (sock_ == -1) return -1;
    pollfd pfd{};
    pfd.fd = static_cast<int>(sock_);
    pfd.events = POLLIN;
    const int r = ::poll(&pfd, 1, timeoutMs);
    if (r < 0) {
        socketFailure("poll", errno);
        return -1;
    }
    if (r == 0) return 0;
    if (pfd.revents & (POLLERR | POLLNVAL)) {
        int error = 0;
        socklen_t length = sizeof(error);
        getsockopt(pfd.fd, SOL_SOCKET, SO_ERROR, &error, &length);
        socketFailure("poll", error ? error : EBADF);
        return -1;
    }
    return 1;
}

bool TcpClient::readExact(void *dst, size_t bytes, int timeoutMs) {
    if (sock_ == -1) return socketFailure("readExact", EBADF);
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    while (got < bytes) {
        const int ready = pollReadable(timeoutMs);
        if (ready < 0) return false;
        if (ready == 0) return socketFailure("readExact", ETIMEDOUT);
        const ssize_t n = ::recv(static_cast<int>(sock_), p + got, bytes - got, 0);
        if (n == 0) return false; // orderly EOF
        if (n < 0) return socketFailure("readExact", errno);
        got += static_cast<size_t>(n);
    }
    return true;
}

bool TcpClient::writeAll(const void *src, size_t bytes) {
    if (sock_ == -1) return socketFailure("writeAll", EBADF);
    const auto *p = static_cast<const char *>(src);
    size_t sent = 0;
    while (sent < bytes) {
        const ssize_t n = ::send(static_cast<int>(sock_), p + sent, bytes - sent, MSG_NOSIGNAL);
        if (n <= 0) return socketFailure("writeAll", errno);
        sent += static_cast<size_t>(n);
    }
    return true;
}

// ---------------- SystemMonitor (Linux /proc) ----------------

struct SystemMonitor::Impl {
    std::mutex lock;
    std::condition_variable wake;
    bool stop = false;
    uint32_t intervalMs = 500;
    SystemLoad sample{};
    std::chrono::steady_clock::time_point sampled{};
    std::thread worker;

    static double pct(double x) { return std::round(std::clamp(x, 0.0, 100.0) * 10.0) / 10.0; }

    Impl(uint64_t, uint32_t sampleIntervalMs)
        : intervalMs(std::clamp(sampleIntervalMs, 200u, 5000u)) {
        const uint32_t sleepMs = intervalMs;
        worker = std::thread([this, sleepMs]() {
            struct T { uint64_t total = 0, idle = 0, proc = 0; };
            auto readCpu = []() -> T {
                std::ifstream sys("/proc/stat"), self("/proc/self/stat");
                std::string line, name;
                uint64_t u = 0, ni = 0, k = 0, id = 0, w = 0, ir = 0, s = 0, st = 0;
                if (!(sys >> name >> u >> ni >> k >> id >> w >> ir >> s >> st) || !std::getline(self, line)) return {};
                const auto end = line.rfind(')');
                if (end == std::string::npos) return {};
                std::istringstream proc(line.substr(end + 1));
                for (int f = 3; f < 14; ++f) proc >> name;
                uint64_t ut = 0, stt = 0;
                if (!(proc >> ut >> stt)) return {};
                return {u + ni + k + id + w + ir + s + st, id + w, ut + stt};
            };
            T prev = readCpu();
            T hist[4] = {prev, prev, prev, prev};
            unsigned cur = 0;
            for (;;) {
                std::unique_lock g(lock);
                if (wake.wait_for(g, std::chrono::milliseconds(sleepMs), [this] { return stop; })) break;
                g.unlock();
                SystemLoad next{};
                const T now = readCpu();
                if (prev.total && now.total > prev.total && now.proc >= prev.proc) {
                    const T first = hist[cur].total ? hist[cur] : prev;
                    const double scale = 100.0 / static_cast<double>(now.total - first.total);
                    next.processCpu = pct((now.proc - first.proc) * scale);
                    next.totalCpu = pct(100.0 - (now.idle - first.idle) * scale);
                }
                hist[cur] = now;
                cur = (cur + 1) % 4;
                prev = now;
                g.lock();
                sample = next;
                sampled = std::chrono::steady_clock::now();
            }
        });
    }
    ~Impl() {
        { std::lock_guard g(lock); stop = true; }
        wake.notify_one();
        if (worker.joinable()) worker.join();
    }
};

SystemMonitor::SystemMonitor(uint64_t luid, uint32_t intervalMs) : impl_(std::make_unique<Impl>(luid, intervalMs)) {}
SystemMonitor::~SystemMonitor() = default;
SystemLoad SystemMonitor::read() {
    std::lock_guard g(impl_->lock);
    const auto age = std::chrono::steady_clock::now() - impl_->sampled;
    const auto expire = std::chrono::milliseconds(impl_->intervalMs * 4u + 1500u);
    const auto staleThreshold = std::chrono::milliseconds(impl_->intervalMs * 2u + 500u);
    if (impl_->sampled == std::chrono::steady_clock::time_point{} || age > expire) return {};
    auto v = impl_->sample;
    v.stale = age > staleThreshold;
    return v;
}

// ---------------- FramePacer ----------------

struct FramePacer::Impl {
    Clock::time_point deadline{};
};
FramePacer::FramePacer() : impl_(std::make_unique<Impl>()) {}
FramePacer::~FramePacer() = default;
void FramePacer::reset() { impl_->deadline = {}; }

void FramePacer::wait(Clock::time_point frameStart, int targetFps) {
    if (targetFps <= 0) {
        impl_->deadline = {};
        return;
    }
    const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1.0 / targetFps));
    if (impl_->deadline == Clock::time_point{} ||
        frameStart > impl_->deadline + period * 2 ||
        impl_->deadline > frameStart + period * 2) {
        impl_->deadline = frameStart;
    }
    impl_->deadline += period;

    auto now = Clock::now();
    if (now >= impl_->deadline) {
        if (now - impl_->deadline > period) impl_->deadline = now;
        return;
    }

    constexpr auto kSpinMargin = std::chrono::microseconds(800);
    if (impl_->deadline - now > kSpinMargin) {
        const auto sleepDur = (impl_->deadline - now) - kSpinMargin;
        struct timespec ts{};
        if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) {
            const int64_t addNs = std::chrono::duration_cast<std::chrono::nanoseconds>(sleepDur).count();
            int64_t totalNs = static_cast<int64_t>(ts.tv_nsec) + addNs;
            ts.tv_sec += static_cast<time_t>(totalNs / 1000000000LL);
            ts.tv_nsec = static_cast<long>(totalNs % 1000000000LL);
            while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, nullptr) == EINTR) {}
        } else {
            std::this_thread::sleep_until(impl_->deadline - kSpinMargin);
        }
    }
    while (Clock::now() < impl_->deadline) {
        sched_yield();
    }
}

// ---------------- OS Utilities ----------------

std::filesystem::path executablePath() { return fs::read_symlink("/proc/self/exe"); }
uint32_t processId() { return static_cast<uint32_t>(getpid()); }
void localTime(std::time_t tt, std::tm &out) { localtime_r(&tt, &out); }

std::vector<std::filesystem::path> candidateCjkFonts() {
    std::vector<fs::path> fonts;
    auto addRoot = [&](const fs::path &root) {
        if (!root.is_absolute()) return;
        fonts.push_back(root / "fonts/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/opentype/noto/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/noto-cjk/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/truetype/wqy/wqy-zenhei.ttc");
    };
    const auto *dataHome = std::getenv("XDG_DATA_HOME");
    if (dataHome && fs::path(dataHome).is_absolute()) addRoot(dataHome);
    else if (const auto *home = std::getenv("HOME")) addRoot(fs::path(home) / ".local/share");
    const auto *dataDirs = std::getenv("XDG_DATA_DIRS");
    std::istringstream dirs(dataDirs && *dataDirs ? dataDirs : "/usr/local/share:/usr/share");
    std::string dir;
    while (std::getline(dirs, dir, ':')) addRoot(dir);
    return fonts;
}

} // namespace render::platform
