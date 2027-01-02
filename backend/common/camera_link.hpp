#pragma once
#include "mapping.hpp"
#include <array>
#include <atomic>
#include <cstring>
#include <memory>
#include <optional>
#include <thread>

namespace sm {
inline void seqlockPause() {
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
inline constexpr uint64_t noPhysicalSample = uint64_t(1)<<63;
// Private to Engine and its render child. One writer for poses, one for pixels.
// Reading a slot pins it until the USB transfer (including short URBs) finishes.
struct CameraPose {
    uint64_t sampleNs = 0;
    std::array<float,3> eye{}, forward{}, up{};
    uint32_t robot = 0;
};
struct CameraControl {
    uint32_t width = 0, height = 0, fps = 0, bayer = 0;
    float exposureUs = 0, gainDb = 0;
};
template<class T> struct CameraSnapshot {
    static_assert(sizeof(T)%4 == 0 && std::atomic<uint32_t>::is_always_lock_free);
    std::atomic<uint32_t> version{};
    std::array<std::atomic<uint32_t>, sizeof(T)/4> words{};
    void publish(const T &value) {
        version.fetch_add(1, std::memory_order_acq_rel);
        std::array<uint32_t, sizeof(T)/4> bits;
        std::memcpy(bits.data(), &value, sizeof(value));
        for (size_t i = 0; i < bits.size(); ++i) words[i].store(bits[i], std::memory_order_relaxed);
        version.fetch_add(1, std::memory_order_release);
    }
    // Bounded seqlock read so a crashed cross-process writer holding an odd version
    // can never trap the peer in an infinite 100% CPU spin loop.
    std::optional<T> tryRead(unsigned maxSpins = 1024) const {
        T value;
        std::array<uint32_t, sizeof(T)/4> bits;
        for (unsigned attempt = 0; attempt < maxSpins; ++attempt) {
            const auto before = version.load(std::memory_order_acquire);
            if (before & 1u) {
                if ((attempt & 15u) == 15u) std::this_thread::yield();
                else seqlockPause();
                continue;
            }
            for (size_t i = 0; i < bits.size(); ++i) bits[i] = words[i].load(std::memory_order_relaxed);
            std::atomic_thread_fence(std::memory_order_acquire);
            if (version.load(std::memory_order_relaxed) == before) {
                std::memcpy(&value, bits.data(), sizeof(value));
                return value;
            }
            seqlockPause();
        }
        return std::nullopt;
    }
    T read() const {
        return tryRead().value_or(T{});
    }
};
struct alignas(64) CameraSlot {
    enum : uint32_t { Free, Writing, Ready, Reading };
    std::atomic<uint32_t> state;
    uint32_t width, height, bayer;
    uint64_t sampleNs;
    alignas(64) uint8_t pixels[1440*1080*4];
};
struct CameraLink {
    CameraSnapshot<CameraControl> control;
    CameraSnapshot<CameraPose> pose;
    // Exchange ownership of the latest unread image. A slow consumer drops
    // intermediate frames without delaying the GPU or overwriting its own read.
    std::atomic<int> latest{-1};
    CameraSlot slots[3];
    int reserve() {
        for (int i = 0; i < 3; ++i) {
            uint32_t expected = CameraSlot::Free;
            if (slots[i].state.compare_exchange_strong(expected,CameraSlot::Writing)) return i;
        }
        return -1;
    }
    void commit(int index) {
        slots[index].state = CameraSlot::Ready;
        int old = latest.exchange(index);
        if (old >= 0) slots[old].state = CameraSlot::Free;
    }
    CameraSlot *take() {
        int index = latest.exchange(-1);
        if (index < 0) return nullptr;
        auto &slot = slots[index];
        slot.state = CameraSlot::Reading;
        return &slot;
    }
};
struct CameraMapping : Mapping {
    CameraMapping(std::string name, bool create) : Mapping(std::move(name), sizeof(CameraLink), create) {
        if (create) {
            auto *link = new (get<CameraLink>()) CameraLink;
            for (auto &slot : link->slots) slot.state = CameraSlot::Free;
        }
    }
};
} // namespace sm
