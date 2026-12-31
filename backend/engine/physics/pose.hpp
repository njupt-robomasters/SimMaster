#pragma once
#include "world.hpp"
#include "mapping.hpp"

namespace sm {
class PosePublisher {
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
    static_assert(sizeof(Buffer) == 832 && sizeof(Slot) == 384 && offsetof(Slot, joints) == 88);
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
    void publish(const World &world, uint64_t us) {
        const auto *p = world.position(), *v = world.velocity();
        auto &slot = buffer->slots[++seq & 1];
        buffer->begin.exchange(uint32_t(seq));
        slot.us = us; slot.time = us*1e-6; slot.robot = world.robotId; slot.flags = world.grounded;
        for (int k = 0; k < 3; ++k) {
            slot.position[k] = float(p[k]); slot.orientation[k] = float(p[k+4]);
            slot.linear[k] = float(v[k]); slot.angular[k] = float(v[k+3]);
        }
        slot.orientation[3] = float(p[3]); slot.yaw = float(world.yaw); slot.pitch = float(world.pitch);
        for (size_t i = 0; i < world.names.size(); ++i) slot.joints[i] = world.jointPosition(i);
        buffer->sequence.store(seq, std::memory_order_release);
    }
};
} // namespace sm
