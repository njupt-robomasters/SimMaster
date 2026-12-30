#pragma once
#include "encoder.hpp"
#include <dlfcn.h>
#include <stdexcept>

namespace render::video {
// Load only the selected driver. Missing video drivers must not block Vulkan or SHM.
class Library {
    void *handle;
public:
    explicit Library(const char *name) : handle(dlopen(name, RTLD_NOW | RTLD_LOCAL)) {
        if (!handle) throw std::runtime_error(dlerror());
    }
    ~Library() { dlclose(handle); }
    Library(const Library &) = delete;
    Library &operator=(const Library &) = delete;
    template<typename T> T *load(const char *symbol) {
        auto *address = dlsym(handle, symbol);
        if (!address) throw std::runtime_error(dlerror());
        return reinterpret_cast<T *>(address);
    }
};
std::unique_ptr<Encoder> nvenc(const Config &config);
std::unique_ptr<Encoder> vaapi(const Config &config);
} // namespace render::video
