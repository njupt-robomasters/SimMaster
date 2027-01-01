#pragma once
#include <csignal>

namespace sm::cli::peripheral {
class InterruptGuard {
    using Handler = void(*)(int);
    inline static volatile std::sig_atomic_t interrupted = 0;
    static void stop(int) { interrupted = 1; }
    Handler interrupt, terminate;
public:
    InterruptGuard() {
        interrupted = 0;
        interrupt = std::signal(SIGINT,stop);
        terminate = std::signal(SIGTERM,stop);
    }
    InterruptGuard(const InterruptGuard &) = delete;
    ~InterruptGuard() { std::signal(SIGINT,interrupt); std::signal(SIGTERM,terminate); }
    bool stopped() const { return interrupted != 0; }
};
} // namespace sm::cli::peripheral
