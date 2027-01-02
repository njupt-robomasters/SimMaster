#include "host.hpp"
#include "logger.hpp"

#include <sched.h>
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

    Impl(uint64_t, uint32_t sampleIntervalMs, bool processOnly)
        : intervalMs(std::clamp(sampleIntervalMs, 200u, 5000u)) {
        if (processOnly) return;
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

SystemMonitor::SystemMonitor(uint64_t luid, uint32_t intervalMs, bool processOnly)
    : impl_(std::make_unique<Impl>(luid, intervalMs, processOnly)) {}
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
