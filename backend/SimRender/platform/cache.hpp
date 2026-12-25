#pragma once
#include <cstddef>
#include <cstdint>
#include <filesystem>

namespace simrender::platform {

class ManifestLock {
public:
    explicit ManifestLock(const std::filesystem::path &root);
    ~ManifestLock();
    ManifestLock(const ManifestLock &) = delete;
    ManifestLock &operator=(const ManifestLock &) = delete;
    explicit operator bool() const { return handle_ != -1; }
private:
    intptr_t handle_ = -1;
};

bool writeBinaryFileAtomic(const std::filesystem::path &path, const void *data, size_t size);

} // namespace simrender::platform
