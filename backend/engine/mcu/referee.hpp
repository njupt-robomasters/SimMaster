#pragma once
#include "drive.hpp"

namespace sm {
uint16_t crc16(View data);
Bytes vt13(const Json &remote);
class Referee {
    struct Stream {
        struct Block { Bytes bytes; size_t offset; uint64_t next; };
        std::deque<Block> queue;
        uint64_t tail = 0;
        void enqueue(View bytes, uint64_t time);
    } incoming, outgoing;
    string endpoint, team, other, arena;
    int robot, phase = 0;
    bool heavy, finished = false, warningChanged = false;
    int receiveId, transmitId;
    uint8_t seq = 0;
    uint16_t hits = 0;
    uint64_t acceptedTail = 0;
    Bytes buffered, warning = Bytes(3);
    std::map<uint32_t, Json> graphics;
    std::map<int,int> penalties;
    std::map<int, Vec> positions;
    Json match, self;
    void send(int command, View data, uint64_t us);
    Bytes payload(int command, const World &world, const Drive &drive);
    Bytes events() const;
    void receiveByte(uint8_t byte, uint64_t tail);
    void interaction(View data, uint64_t tail);
    void draw(View data);
public:
    Supply ports;
    Referee(const Json &binding, const World &world);
    void sync(const Json &snapshot);
    void remote(const Json &data);
    void update(uint64_t us, const World &world, const Drive &drive, Uarts &out, Frames &can);
    void receive(const Uarts &serial, const Frames &can);
    void hit(const Json &hit, uint64_t us);
    void shot(double speed, double rate, uint64_t us);
    void clear() { graphics.clear(); }
    Json customUi() const;
};
} // namespace sm
