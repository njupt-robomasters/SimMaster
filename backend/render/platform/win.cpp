#include "host.hpp"
#include "logger.hpp"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <timeapi.h>
#include <shellapi.h>
#include "win_utf8.hpp"

#include <algorithm>
#include <cstdio>
#include <memory>
#include <stdexcept>
#include <thread>

namespace fs = std::filesystem;

namespace render::platform {

std::vector<std::string> commandLine(int, char **) {
    int count = 0;
    auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) throw std::runtime_error("Cannot parse Windows command line");
    std::unique_ptr<void, decltype(&LocalFree)> owner(args, LocalFree);
    std::vector<std::string> result;
    for (int i = 0; i < count; ++i) result.push_back(fs::path(args[i]).u8string());
    return result;
}

bool createExclusiveFile(const fs::path &path) {
    const auto handle = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                                    CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;
    CloseHandle(handle);
    return true;
}

namespace {

LONG WINAPI renderUnhandledExceptionFilter(EXCEPTION_POINTERS *ep) {
    char msg[512]{};
    if (ep && ep->ExceptionRecord) {
        const DWORD code = ep->ExceptionRecord->ExceptionCode;
        void *addr = ep->ExceptionRecord->ExceptionAddress;
        char modName[260] = "<unknown>";
        unsigned long long offset = 0;
        HMODULE hMod = nullptr;
        if (addr && GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                       reinterpret_cast<LPCWSTR>(addr), &hMod) && hMod) {
            offset = static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(addr) - reinterpret_cast<uintptr_t>(hMod));
            wchar_t wpath[MAX_PATH]{};
            const DWORD n = GetModuleFileNameW(hMod, wpath, MAX_PATH);
            if (n > 0 && n < MAX_PATH) {
                const wchar_t *base = wpath;
                for (DWORD i = 0; i < n; ++i) {
                    if (wpath[i] == L'\\' || wpath[i] == L'/') base = wpath + i + 1;
                }
                WideCharToMultiByte(CP_UTF8, 0, base, -1, modName, static_cast<int>(sizeof(modName)), nullptr, nullptr);
            }
        }
        std::snprintf(msg, sizeof(msg), "Unhandled Win32 exception 0x%08lX at %s+0x%llX (addr=0x%p)",
                      static_cast<unsigned long>(code), modName, offset, addr);
    } else {
        std::snprintf(msg, sizeof(msg), "Unhandled Win32 exception (no exception record)");
    }
    logger().writeCrashSync(msg);
    return EXCEPTION_CONTINUE_SEARCH;
}

} // namespace

void installCrashHandler() {
    SetUnhandledExceptionFilter(&renderUnhandledExceptionFilter);
}

// ---------------- SharedFramebuffer (Windows File Mapping) ----------------

void cleanupSharedFramebuffersOnExit() noexcept {}

void *SharedFramebuffer::map(const std::string &name, size_t totalBytes) {
    const std::wstring wname = detail::utf8ToWide(name);
    const DWORD hi = static_cast<DWORD>(static_cast<uint64_t>(totalBytes) >> 32);
    const DWORD lo = static_cast<DWORD>(totalBytes & 0xFFFFFFFFull);
    HANDLE mapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, hi, lo, wname.c_str());
    if (!mapping) return nullptr;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(mapping);
        return nullptr;
    }

    void *view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, totalBytes);
    if (!view) {
        CloseHandle(mapping);
        return nullptr;
    }
    osHandle_ = mapping;
    return view;
}

void SharedFramebuffer::unmap() {
    UnmapViewOfFile(header_);
    CloseHandle(static_cast<HANDLE>(osHandle_));
}

// ---------------- TcpClient (Winsock2) ----------------

namespace {

struct WinsockInit {
    WinsockInit() {
        WSADATA data{};
        WSAStartup(MAKEWORD(2, 2), &data);
    }
    ~WinsockInit() { WSACleanup(); }
};

void ensureWinsock() {
    static WinsockInit init;
    (void)init;
}

} // namespace

static bool socketFailure(const char *operation, int error) {
    logMsg(LogLevel::Error, "TCP ", operation, " failed, WSAGetLastError()=", error);
    return false;
}

TcpClient::~TcpClient() { close(); }

bool TcpClient::connectLoopback(uint16_t port, int timeoutMs) {
    // WSAPoll(1) otherwise sleeps for a whole system timer interval (~16 ms)
    // when the viewport is quiet, stalling an independent high-rate camera.
    struct Resolution {
        Resolution() { timeBeginPeriod(1); }
        ~Resolution() { timeEndPeriod(1); }
    };
    static Resolution resolution;
    close();
    ensureWinsock();
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return socketFailure("socket", WSAGetLastError());

    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&nodelay), sizeof(nodelay));
    DWORD tv = static_cast<DWORD>(std::max(100, timeoutMs));
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&tv), sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&tv), sizeof(tv));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr)) != 0) {
        socketFailure("connectLoopback", WSAGetLastError());
        closesocket(s);
        return false;
    }
    sock_.store(static_cast<intptr_t>(s), std::memory_order_release);
    return true;
}

void TcpClient::shutdown() {
    const intptr_t s = sock_.load(std::memory_order_acquire);
    if (s != -1) ::shutdown(static_cast<SOCKET>(s), SD_BOTH);
}

void TcpClient::close() {
    const intptr_t s = sock_.exchange(-1, std::memory_order_acq_rel);
    if (s != -1) closesocket(static_cast<SOCKET>(s));
}

bool TcpClient::isConnected() const { return sock_.load(std::memory_order_acquire) != -1; }

int TcpClient::pollReadable(int timeoutMs) {
    const intptr_t s = sock_.load(std::memory_order_acquire);
    if (s == -1) return -1;
    WSAPOLLFD pfd{};
    pfd.fd = static_cast<SOCKET>(s);
    pfd.events = POLLRDNORM;
    const int r = WSAPoll(&pfd, 1, timeoutMs);
    if (r < 0) {
        socketFailure("poll", WSAGetLastError());
        return -1;
    }
    if (r == 0) return 0;
    if (pfd.revents & (POLLERR | POLLNVAL)) {
        int error = 0;
        int length = sizeof(error);
        getsockopt(pfd.fd, SOL_SOCKET, SO_ERROR, reinterpret_cast<char *>(&error), &length);
        socketFailure("poll", error ? error : WSAENOTSOCK);
        return -1;
    }
    return 1;
}

bool TcpClient::readExact(void *dst, size_t bytes, int timeoutMs) {
    const intptr_t s = sock_.load(std::memory_order_acquire);
    if (s == -1) return socketFailure("readExact", WSAENOTSOCK);
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(1, timeoutMs));
    while (got < bytes) {
        const auto remain = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now()).count();
        if (remain <= 0) return socketFailure("readExact", WSAETIMEDOUT);
        const int ready = pollReadable(static_cast<int>(remain));
        if (ready < 0) return false;
        if (ready == 0) return socketFailure("readExact", WSAETIMEDOUT);
        const int chunk = static_cast<int>(std::min<size_t>(bytes - got, 1u << 24));
        const int n = recv(static_cast<SOCKET>(s), p + got, chunk, 0);
        if (n == 0) return false; // orderly EOF
        if (n < 0) return socketFailure("readExact", WSAGetLastError());
        got += static_cast<size_t>(n);
    }
    return true;
}

bool TcpClient::writeAll(const void *src, size_t bytes) {
    if (!bytes) return isConnected();
    const IoSlice slice{src, bytes};
    return writeAllV(&slice, 1);
}

bool TcpClient::writeAllV(const IoSlice *slices, size_t count) {
    const intptr_t s = sock_.load(std::memory_order_acquire);
    if (s == -1) return socketFailure("writeAllV", WSAENOTSOCK);
    if (!slices || !count) return true;
    std::vector<WSABUF> bufs;
    bufs.reserve(count);
    for (size_t i = 0; i < count; ++i) {
        const auto *ptr = static_cast<const char *>(slices[i].data);
        size_t rem = slices[i].size;
        while (rem > 0 && ptr) {
            const ULONG part = static_cast<ULONG>(std::min<size_t>(rem, 1u << 28));
            bufs.push_back({part, const_cast<CHAR *>(ptr)});
            ptr += part;
            rem -= part;
        }
    }
    size_t idx = 0;
    while (idx < bufs.size()) {
        DWORD sent = 0;
        const int rc = WSASend(static_cast<SOCKET>(s), bufs.data() + idx,
                               static_cast<DWORD>(bufs.size() - idx), &sent, 0, nullptr, nullptr);
        if (rc != 0 || sent == 0) return socketFailure("writeAllV", rc != 0 ? WSAGetLastError() : WSAECONNRESET);
        size_t advance = sent;
        while (idx < bufs.size() && advance > 0) {
            if (advance >= bufs[idx].len) {
                advance -= bufs[idx].len;
                ++idx;
            } else {
                bufs[idx].buf += advance;
                bufs[idx].len -= static_cast<ULONG>(advance);
                advance = 0;
            }
        }
    }
    return true;
}

// ---------------- StdinEofWatcher ----------------

void StdinEofWatcher::waitForEof() {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (!input || input == INVALID_HANDLE_VALUE) return;
    char buf[64];
    DWORD count = 0;
    while (ReadFile(input, buf, sizeof(buf), &count, nullptr) && count != 0) {}
}

// ---------------- FramePacer ----------------

struct FramePacer::Impl {
    Clock::time_point deadline{};
    HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
    ~Impl() { if (timer) CloseHandle(timer); }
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
        // Caught behind a slow frame: re-anchor cleanly so we don't burst-speedup subsequent frames.
        if (now - impl_->deadline > period) impl_->deadline = now;
        return;
    }

    // Sleep via high-resolution waitable timer until ~1.2 ms before deadline, then spin tightly
    // to eliminate Windows scheduler wake jitter (< 0.15 ms P99 jitter on 60/75/120/144/165 Hz).
    constexpr auto kSpinMargin = std::chrono::microseconds(1200);
    if (impl_->deadline - now > kSpinMargin) {
        const auto sleepDur = (impl_->deadline - now) - kSpinMargin;
        LARGE_INTEGER delay{};
        delay.QuadPart = -std::chrono::duration_cast<std::chrono::nanoseconds>(sleepDur).count() / 100;
        if (delay.QuadPart < 0) {
            if (impl_->timer && SetWaitableTimer(impl_->timer, &delay, 0, nullptr, nullptr, FALSE))
                WaitForSingleObject(impl_->timer, 100);
            else
                std::this_thread::sleep_until(impl_->deadline - kSpinMargin);
        }
    }
    while (Clock::now() < impl_->deadline) {
        YieldProcessor();
    }
}

// ---------------- OS Utilities ----------------

std::filesystem::path executablePath() {
    std::wstring buf(32768, L'\0');
    const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (!n || n >= buf.size()) throw std::runtime_error("Cannot resolve executable path");
    buf.resize(n);
    return fs::path(buf);
}

uint32_t processId() { return static_cast<uint32_t>(GetCurrentProcessId()); }

void localTime(std::time_t tt, std::tm &out) { localtime_s(&out, &tt); }

std::vector<std::filesystem::path> candidateCjkFonts() {
    std::vector<fs::path> result;
    wchar_t winDir[MAX_PATH]{};
    if (GetWindowsDirectoryW(winDir, MAX_PATH) > 0) {
        result.emplace_back(fs::path(winDir) / L"Fonts" / L"msyh.ttc");
        result.emplace_back(fs::path(winDir) / L"Fonts" / L"simhei.ttf");
    }
    return result;
}

} // namespace render::platform
