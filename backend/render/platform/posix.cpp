#include "platform.hpp"

#include <atomic>
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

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

} // namespace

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
    const int fd = shm_open(shmName.c_str(), O_CREAT | O_RDWR | O_TRUNC, 0600);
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

void StdinEofWatcher::waitForEof() {
    char buf[64];
    for (;;) {
        const ssize_t count = ::read(STDIN_FILENO, buf, sizeof(buf));
        if (count == 0 || (count < 0 && errno != EINTR)) return;
    }
}

} // namespace render::platform
