#include "host.hpp"
#include "logger.hpp"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstring>
#include <vector>

namespace render::platform {

namespace {

constexpr size_t kMaxTrackedShm = 16;
constexpr size_t kMaxShmNameLen = 128;

struct TrackedShmSlot {
    // 0 = empty, 1 = transitioning, 2 = active
    std::atomic<uint8_t> state{0};
    char name[kMaxShmNameLen]{};
};

TrackedShmSlot gTrackedShm[kMaxTrackedShm];

void trackShmName(const std::string &shmName) noexcept {
    if (shmName.empty() || shmName.size() >= kMaxShmNameLen) return;
    for (auto &slot : gTrackedShm) {
        uint8_t expected = 0;
        if (slot.state.compare_exchange_strong(expected, 1, std::memory_order_acq_rel)) {
            std::memcpy(slot.name, shmName.c_str(), shmName.size() + 1);
            slot.state.store(2, std::memory_order_release);
            return;
        }
    }
}

void untrackShmName(const std::string &shmName) noexcept {
    if (shmName.empty() || shmName.size() >= kMaxShmNameLen) return;
    for (auto &slot : gTrackedShm) {
        if (slot.state.load(std::memory_order_acquire) != 2) continue;
        uint8_t expected = 2;
        if (slot.state.compare_exchange_strong(expected, 1, std::memory_order_acq_rel)) {
            if (std::strcmp(slot.name, shmName.c_str()) == 0) {
                slot.name[0] = '\0';
                slot.state.store(0, std::memory_order_release);
                return;
            }
            slot.state.store(2, std::memory_order_release);
        }
    }
}

const char *signalLabel(int sig) noexcept {
    switch (sig) {
    case SIGSEGV: return "Fatal signal SIGSEGV";
    case SIGABRT: return "Fatal signal SIGABRT";
    case SIGBUS:  return "Fatal signal SIGBUS";
    case SIGFPE:  return "Fatal signal SIGFPE";
    case SIGILL:  return "Fatal signal SIGILL";
    case SIGTERM: return "Received SIGTERM";
    case SIGINT:  return "Received SIGINT";
    default:      return "Fatal POSIX signal";
    }
}

void posixCrashHandler(int sig) noexcept {
    cleanupSharedFramebuffersOnExit();
    if (sig != SIGTERM && sig != SIGINT) {
        logger().writeCrashSync(signalLabel(sig));
    }
    ::raise(sig);
}

bool socketFailure(const char *operation, int error) {
    logMsg(LogLevel::Error, "TCP ", operation, " failed, errno=", error);
    return false;
}

} // namespace

std::vector<std::string> commandLine(int argc, char **argv) {
    return {argv, argv + argc};
}

bool createExclusiveFile(const std::filesystem::path &path) {
    const int fd = ::open(path.c_str(), O_CREAT | O_WRONLY | O_EXCL, 0644);
    if (fd < 0) return false;
    ::close(fd);
    return true;
}

void installCrashHandler() {
    struct sigaction sa{};
    sa.sa_handler = &posixCrashHandler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESETHAND;
    for (int sig : {SIGSEGV, SIGABRT, SIGBUS, SIGFPE, SIGILL, SIGTERM, SIGINT}) {
        ::sigaction(sig, &sa, nullptr);
    }
}

void cleanupSharedFramebuffersOnExit() noexcept {
    for (auto &slot : gTrackedShm) {
        uint8_t expected = 2;
        if (slot.state.compare_exchange_strong(expected, 1, std::memory_order_acq_rel)) {
            if (slot.name[0] != '\0') {
                ::shm_unlink(slot.name);
                slot.name[0] = '\0';
            }
            slot.state.store(0, std::memory_order_release);
        }
    }
}

void *SharedFramebuffer::map(const std::string &name, size_t totalBytes) {
    const std::string shmName = (name[0] == '/') ? name : ("/" + name);
    const int fd = shm_open(shmName.c_str(), O_CREAT | O_RDWR | O_EXCL, 0600);
    if (fd < 0) return nullptr;
    if (ftruncate(fd, static_cast<off_t>(totalBytes)) != 0) {
        ::close(fd);
        shm_unlink(shmName.c_str());
        return nullptr;
    }
    void *view = mmap(nullptr, totalBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    ::close(fd);
    if (view == MAP_FAILED) {
        shm_unlink(shmName.c_str());
        return nullptr;
    }
    trackShmName(shmName);
    return view;
}

void SharedFramebuffer::unmap() {
    munmap(header_, totalBytes_);
    const std::string shmName = name_.front() == '/' ? name_ : "/" + name_;
    untrackShmName(shmName);
    shm_unlink(shmName.c_str());
}

// ---------------- Unified POSIX TcpClient (Linux + macOS) ----------------

TcpClient::~TcpClient() { close(); }

bool TcpClient::connectLoopback(uint16_t port, int timeoutMs) {
    close();
    const int s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s < 0) return socketFailure("socket", errno);
    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
#ifdef SO_NOSIGPIPE
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &nodelay, sizeof(nodelay));
#endif
    const int clamped = std::max(100, timeoutMs);
    timeval tv{clamped / 1000, (clamped % 1000) * 1000};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int rc = 0;
    do {
        rc = ::connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr));
    } while (rc != 0 && errno == EINTR);
    if (rc != 0) {
        socketFailure("connectLoopback", errno);
        ::close(s);
        return false;
    }
    sock_.store(static_cast<intptr_t>(s), std::memory_order_release);
    return true;
}

void TcpClient::shutdown() {
    const intptr_t fd = sock_.load(std::memory_order_acquire);
    if (fd != -1) ::shutdown(static_cast<int>(fd), SHUT_RDWR);
}

void TcpClient::close() {
    const intptr_t fd = sock_.exchange(-1, std::memory_order_acq_rel);
    if (fd != -1) ::close(static_cast<int>(fd));
}

bool TcpClient::isConnected() const { return sock_.load(std::memory_order_acquire) != -1; }

int TcpClient::pollReadable(int timeoutMs) {
    const intptr_t fd = sock_.load(std::memory_order_acquire);
    if (fd == -1) return -1;
    pollfd pfd{};
    pfd.fd = static_cast<int>(fd);
    pfd.events = POLLIN;
    int r = 0;
    do {
        r = ::poll(&pfd, 1, timeoutMs);
    } while (r < 0 && errno == EINTR);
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
    const intptr_t fd = sock_.load(std::memory_order_acquire);
    if (fd == -1) return socketFailure("readExact", EBADF);
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(1, timeoutMs));
    while (got < bytes) {
        const auto remain = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now()).count();
        if (remain <= 0) return socketFailure("readExact", ETIMEDOUT);
        const int ready = pollReadable(static_cast<int>(remain));
        if (ready < 0) return false;
        if (ready == 0) return socketFailure("readExact", ETIMEDOUT);
        ssize_t n = 0;
        do {
            n = ::recv(static_cast<int>(fd), p + got, bytes - got, 0);
        } while (n < 0 && errno == EINTR);
        if (n == 0) return false; // orderly EOF
        if (n < 0) return socketFailure("readExact", errno);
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
    const intptr_t fd = sock_.load(std::memory_order_acquire);
    if (fd == -1) return socketFailure("writeAllV", EBADF);
    if (!slices || !count) return true;
    std::vector<iovec> iov;
    iov.reserve(count);
    for (size_t i = 0; i < count; ++i) {
        if (slices[i].size && slices[i].data)
            iov.push_back({const_cast<void *>(slices[i].data), slices[i].size});
    }
    size_t idx = 0;
    while (idx < iov.size()) {
        msghdr msg{};
        msg.msg_iov = iov.data() + idx;
        msg.msg_iovlen = static_cast<decltype(msg.msg_iovlen)>(iov.size() - idx);
        int flags = 0;
#ifdef MSG_NOSIGNAL
        flags = MSG_NOSIGNAL;
#endif
        ssize_t n = 0;
        do {
            n = ::sendmsg(static_cast<int>(fd), &msg, flags);
        } while (n < 0 && errno == EINTR);
        if (n <= 0) return socketFailure("writeAllV", n < 0 ? errno : EPIPE);
        size_t sent = static_cast<size_t>(n);
        while (idx < iov.size() && sent > 0) {
            if (sent >= iov[idx].iov_len) {
                sent -= iov[idx].iov_len;
                ++idx;
            } else {
                iov[idx].iov_base = static_cast<char *>(iov[idx].iov_base) + sent;
                iov[idx].iov_len -= sent;
                sent = 0;
            }
        }
    }
    return true;
}

void StdinEofWatcher::waitForEof() {
    char buf[64];
    for (;;) {
        const ssize_t count = ::read(STDIN_FILENO, buf, sizeof(buf));
        if (count == 0 || (count < 0 && errno != EINTR)) return;
    }
}

} // namespace render::platform
