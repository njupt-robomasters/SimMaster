#pragma once
#include <cstdint>
#include <filesystem>
#include <stdexcept>
#include <string>
#ifdef _WIN32
#include <windows.h>
#else
#include <cstdlib>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace sm {
#ifndef _WIN32
// Match Node os.tmpdir() on POSIX (TMPDIR fallback /tmp) so Electron's
// pose-shm-bridge.cjs and Engine always agree even when TMP/TEMP are set.
inline std::filesystem::path posixTempDir() {
    const char *env = std::getenv("TMPDIR");
    std::string dir = (env && *env) ? env : "/tmp";
    while (dir.size() > 1 && dir.back() == '/') dir.pop_back();
    return std::filesystem::path(dir);
}
#endif
// Windows names belong to the logon session. On Unix both processes use the
// same owner-only file so the Electron SMP1 reader can open it without FFI glue.
class Mapping {
    size_t length;
    void *ptr = nullptr;
#ifdef _WIN32
    HANDLE handle = nullptr;
#else
    std::filesystem::path path;
    bool owner = false;
#endif
public:
    const std::string name;
    Mapping(std::string name, size_t bytes, bool create) : length(bytes), name(std::move(name)) {
        if (this->name.empty() || this->name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") != std::string::npos)
            throw std::invalid_argument("Invalid shared memory name");
#ifdef _WIN32
        handle = create ? CreateFileMappingA(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, DWORD(bytes), this->name.c_str())
                        : OpenFileMappingA(FILE_MAP_ALL_ACCESS, FALSE, this->name.c_str());
        if (handle && (!create || GetLastError() != ERROR_ALREADY_EXISTS))
            ptr = MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, bytes);
        if (!ptr && handle) CloseHandle(handle);
#else
        path = posixTempDir() / this->name;
        int fd = open(path.c_str(), O_RDWR|O_CLOEXEC|O_NOFOLLOW|(create ? O_CREAT|O_EXCL : 0), 0600);
        if (fd >= 0) {
            owner = create;
            struct stat info{};
            if ((!create || ftruncate(fd, off_t(bytes)) == 0) && !fstat(fd, &info) && S_ISREG(info.st_mode) &&
                info.st_uid == geteuid() && size_t(info.st_size) == bytes) {
                ptr = mmap(nullptr, bytes, PROT_READ|PROT_WRITE, MAP_SHARED, fd, 0);
                if (ptr == MAP_FAILED) ptr = nullptr;
            }
            close(fd);
            if (!ptr && owner) unlink(path.c_str());
        }
#endif
        if (!ptr) throw std::runtime_error("Cannot map shared memory");
    }
    Mapping(const Mapping &) = delete;
    ~Mapping() {
#ifdef _WIN32
        UnmapViewOfFile(ptr);
        CloseHandle(handle);
#else
        munmap(ptr, length);
        if (owner) unlink(path.c_str());
#endif
    }
    template<class T> T *get() const { return static_cast<T *>(ptr); }
};
} // namespace sm
