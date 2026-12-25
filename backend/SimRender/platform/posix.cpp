#include "platform.hpp"

#include <cerrno>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

namespace simrender::platform {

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
    return view;
}

void SharedFramebuffer::unmap() {
    munmap(header_, totalBytes_);
    const std::string shmName = name_.front() == '/' ? name_ : "/" + name_;
    shm_unlink(shmName.c_str());
}

void StdinEofWatcher::waitForEof() {
    char buf[64];
    for (;;) {
        const ssize_t count = ::read(STDIN_FILENO, buf, sizeof(buf));
        if (count == 0 || (count < 0 && errno != EINTR)) return;
    }
}

} // namespace simrender::platform
