#pragma once
#include "world.hpp"
#include "mapping.hpp"

namespace sm {
class PosePublisher {
public:
    struct Slot {
        double time;
        uint64_t us;
        int32_t robot;
        uint32_t flags;
        float position[3], orientation[4], linear[3], angular[3], yaw, pitch;
        alignas(8) double joints[32];
        uint8_t reserved[40];
    };
    struct Buffer {
        uint32_t magic, version, slotBytes, count, reserved[3];
        std::atomic<uint32_t> begin;
        std::atomic<uint64_t> sequence;
        uint64_t unused[3];
        Slot slots[2];
    };
    static_assert(std::atomic<uint32_t>::is_always_lock_free && std::atomic<uint64_t>::is_always_lock_free);
    static_assert(sizeof(Buffer) == 832 && sizeof(Slot) == 384 && offsetof(Slot, joints) == 88);
    static_assert(offsetof(Buffer, begin) == 28 && offsetof(Buffer, sequence) == 32 && offsetof(Buffer, slots) == 64);
private:
    Mapping mapping{"simmaster-pose-" + randomToken(16), sizeof(Buffer), true};
    Buffer *buffer = new (mapping.get<Buffer>()) Buffer{};
    uint64_t seq = 0;
public:
    explicit PosePublisher(const World &world) {
        require(world.names.size() <= 32, "SMP1 supports 32 joints");
        buffer->magic = 0x31504d53; buffer->version = 1;
        buffer->slotBytes = sizeof(Slot); buffer->count = uint32_t(world.names.size());
    }
    Json descriptor(const World &world) const { return {{"name", mapping.name}, {"version", 1}, {"joints", world.names}}; }
    const Buffer *raw() const { return buffer; }
    void publish(const World &world, uint64_t us) {
        const auto *p = world.position(), *v = world.velocity();
        auto &slot = buffer->slots[++seq & 1];
        // Store-release fence guarantees ARM64/weak-memory readers observe begin != sequence
        // before any slot field overwrite becomes visible.
        buffer->begin.store(uint32_t(seq), std::memory_order_relaxed);
        std::atomic_thread_fence(std::memory_order_release);
        slot.us = us; slot.time = us*1e-6; slot.robot = world.robotId; slot.flags = world.grounded;
        for (int k = 0; k < 3; ++k) {
            slot.position[k] = float(p[k]); slot.orientation[k] = float(p[k+4]);
            slot.linear[k] = float(v[k]); slot.angular[k] = float(v[k+3]);
        }
        slot.orientation[3] = float(p[3]); slot.yaw = float(world.yaw); slot.pitch = float(world.pitch);
        for (size_t i = 0; i < world.names.size(); ++i) slot.joints[i] = world.jointPosition(i);
        buffer->sequence.store(seq, std::memory_order_release);
    }
    // Acquire-ordered cross-process reader matching the writer fence on ARM64 & x86-64.
    static bool readLatest(const Buffer *buf, Slot &out, uint64_t &outSeq) {
        if (!buf || buf->magic != 0x31504d53u || buf->version != 1u || buf->slotBytes != sizeof(Slot)) return false;
        for (int attempt = 0; attempt < 4; ++attempt) {
            const uint64_t seqBefore = buf->sequence.load(std::memory_order_acquire);
            if (!seqBefore) return false;
            const uint32_t beginBefore = buf->begin.load(std::memory_order_acquire);
            if (beginBefore != uint32_t(seqBefore)) continue;
            std::memcpy(&out, &buf->slots[seqBefore & 1u], sizeof(Slot));
            std::atomic_thread_fence(std::memory_order_acquire);
            const uint32_t beginAfter = buf->begin.load(std::memory_order_relaxed);
            const uint64_t seqAfter = buf->sequence.load(std::memory_order_relaxed);
            if (beginAfter == uint32_t(seqBefore) && seqAfter == seqBefore) {
                outSeq = seqBefore;
                return true;
            }
        }
        return false;
    }
};
} // namespace sm
