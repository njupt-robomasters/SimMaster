#include "cache.hpp"
#include "platform.hpp"
#include <chrono>
#include <thread>
#ifdef _WIN32
#include <windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;
namespace simrender::platform {

ManifestLock::ManifestLock(const fs::path &root) {
    const auto path = root / ".manifest.lock";
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
    do {
#ifdef _WIN32
        // Sharing mode zero pairs with FileShare.None even before either side writes a byte.
        HANDLE file = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                                  OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file != INVALID_HANDLE_VALUE) {
            handle_ = reinterpret_cast<intptr_t>(file);
            return;
        }
        if (GetLastError() != ERROR_SHARING_VIOLATION) return;
#else
        int fd = open(path.c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
        if (fd < 0) return;
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            handle_ = fd;
            return;
        }
        const int error = errno;
        close(fd);
        if (error != EWOULDBLOCK && error != EINTR) return;
#endif
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    } while (std::chrono::steady_clock::now() < deadline);
}

ManifestLock::~ManifestLock() {
    if (handle_ == -1) return;
#ifdef _WIN32
    CloseHandle(reinterpret_cast<HANDLE>(handle_));
#else
    close(static_cast<int>(handle_));
#endif
}

bool writeBinaryFileAtomic(const fs::path &path, const void *data, size_t size) {
    if (!data || !size) return false;
    auto tmp = path;
    tmp += "." + std::to_string(processId()) + ".tmp";
#ifdef _WIN32
    if (size > MAXDWORD) return false;
    HANDLE file = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    const bool flushed = WriteFile(file, data, static_cast<DWORD>(size), &written, nullptr)
        && written == size && FlushFileBuffers(file);
    if (CloseHandle(file) && flushed && MoveFileExW(tmp.c_str(), path.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
#else
    int fd = open(tmp.c_str(), O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    size_t written = 0;
    while (written < size) {
        const auto count = write(fd, static_cast<const char *>(data) + written, size - written);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        written += static_cast<size_t>(count);
    }
    const bool flushed = written == size && fsync(fd) == 0;
    if (close(fd) == 0 && flushed && rename(tmp.c_str(), path.c_str()) == 0) return true;
#endif
    std::error_code ignored;
    fs::remove(tmp, ignored);
    return false;
}

} // namespace simrender::platform
