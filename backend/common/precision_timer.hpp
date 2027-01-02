#pragma once
#include <chrono>
#include <thread>
#ifdef _WIN32
#include <windows.h>
#endif

namespace sm {
// Windows timed socket/condition waits can round a sub-ms deadline to 15.6 ms
// when all windows are hidden. A thread-local waitable timer does not change the
// system timer resolution. Keep the final spin only for the 1 kHz clock.
inline void waitUntil(std::chrono::steady_clock::time_point target, std::chrono::microseconds spin = {}) {
    using namespace std::chrono;
    const auto wake = target - spin;
#ifdef _WIN32
    struct Timer {
        HANDLE handle = CreateWaitableTimerExW(nullptr,nullptr,CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,TIMER_ALL_ACCESS);
        ~Timer() { if (handle) CloseHandle(handle); }
    };
    thread_local Timer timer;
    for (;;) {
        const auto slack = wake - steady_clock::now();
        if (slack <= 70us) break;
        LARGE_INTEGER due;
        due.QuadPart = -duration_cast<nanoseconds>(slack).count() / 100;
        if (due.QuadPart >= 0) break;
        if (timer.handle && SetWaitableTimer(timer.handle, &due, 0, nullptr, nullptr, FALSE)) {
            // Compute timeout from actual remaining slack so >5 ms deadlines (e.g. 10 Hz LiDAR)
            // neither wake early nor fall into a 100% CPU busy-wait loop.
            const auto ms = duration_cast<milliseconds>(slack).count();
            const DWORD timeout = ms > 60000 ? 60000u : static_cast<DWORD>(ms + 10);
            WaitForSingleObject(timer.handle, timeout);
        } else {
            std::this_thread::sleep_until(wake);
            break;
        }
    }
#else
    if (wake > steady_clock::now()) std::this_thread::sleep_until(wake);
#endif
    if (spin.count()) while (steady_clock::now() < target) {
#ifdef _WIN32
        YieldProcessor();
#elif defined(__x86_64__)
        __builtin_ia32_pause();
#elif defined(__aarch64__)
        asm volatile("yield" ::: "memory");
#else
        std::this_thread::yield();
#endif
    }
}
} // namespace sm
