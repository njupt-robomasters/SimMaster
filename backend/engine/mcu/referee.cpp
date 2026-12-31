#include "referee.hpp"
#include <iomanip>

namespace sm {
namespace {
// 115200 baud, 8N1. Nine ticks/ns represents each stop bit exactly.
constexpr uint64_t byteTicks = 781250, usTicks = 9000;
unsigned crc(View bytes, unsigned initial, unsigned polynomial) {
    unsigned current = initial;
    for (auto byte : bytes) {
        current ^= byte;
        for (int i = 0; i < 8; ++i) current = (current >> 1) ^ ((current & 1)*polynomial);
    }
    return current;
}
uint8_t crc8(View data) { return uint8_t(crc(data, 0xff, 0x8c)); }
}
uint16_t crc16(View data) { return uint16_t(crc(data, 0xffff, 0x8408)); }
Bytes vt13(const Json &p) {
    Bytes data(21);
    data[0] = 0xa9; data[1] = 0x53;
    auto axis = [&](const char *key) { return uint64_t(std::nearbyint(1024 + 660*std::clamp(field(p, key, 0.), -1., 1.))); };
    auto bit = [&](const char *key, int shift) { return uint64_t(field(p,key,false)) << shift; };
    uint64_t sticks = axis("rightX") | axis("rightY") << 11 | axis("leftY") << 22 | axis("leftX") << 33 |
        uint64_t(std::clamp(field(p,"mode",0), 0, 2)) << 44 | bit("pause",46) | bit("fn1",47) | bit("fn2",48) |
        axis("wheel") << 49 | bit("trigger",60);
    store(data.data()+2, sticks);
    int offset = 10;
    for (auto key : {"mouseX", "mouseY", "mouseZ"}) {
        store(data.data()+offset, signed16(field(p,key,0.)));
        offset += 2;
    }
    data[16] = uint8_t(bit("mouseLeft",0) | bit("mouseRight",2) | bit("mouseMiddle",4));
    store(data.data()+17, field(p, "keys", uint16_t(0)));
    store(data.data()+19, crc16(View(data).first(19)));
    return data;
}
Referee::Referee(const Json &binding, string arenaId, int robotId, const std::atomic<bool> &capture)
    : endpoint(lower(field(binding,"boardId") + "." + field(binding,"peripheral"))),
      team(robotId < 100 ? "red" : "blue"), other(robotId < 100 ? "blue" : "red"),
      arena(std::move(arenaId)), robot(robotId), heavy(robot % 100 == 1), subscribed(capture) {
    const auto relay = field(binding,"type") == "can_relay";
    require(relay || field(binding,"type") == "uart", "Invalid referee binding");
    receiveId = relay ? field(binding,"rxId",0) : -1;
    transmitId = relay ? field(binding,"txId",1) : -1;
    require(!relay || (receiveId >= 0 && transmitId >= 0 && receiveId <= 2047 && transmitId <= 2047), "Invalid referee CAN ID");
}
void Referee::Stream::enqueue(View data, uint64_t time) {
    if (data.empty()) return;
    auto start = std::max(time, tail);
    tail = start + data.size()*byteTicks;
    queue.push_back({Bytes(data.begin(), data.end()), 0, start + byteTicks});
}
void Referee::send(int command, View data, uint64_t us) {
    Bytes frame(9+data.size());
    frame[0] = 0xa5;
    store(frame.data()+1, uint16_t(data.size()));
    frame[3] = seq++;
    frame[4] = crc8(View(frame).first(4));
    store(frame.data()+5, uint16_t(command));
    std::copy(data.begin(), data.end(), frame.begin()+7);
    store(frame.data()+frame.size()-2, crc16(View(frame).first(frame.size()-2)));
    outgoing.enqueue(frame, us*usTicks);
}
void Referee::hit(const Json &hit, uint64_t us) {
    Bytes data(7);
    auto reason = field(hit,"reason",0);
    if (reason != 0 && reason != 1 && reason != 2 && reason != 5) return;
    data[0] = uint8_t((reason & 15) << 4);
    if (reason == 0 || reason == 1 || reason == 5) data[0] |= field(hit,"armorId",0) & 15;
    store(data.data()+1, ++hits);
    store(data.data()+3, signed16(field(hit,"hitPosXMm",0.)));
    store(data.data()+5, signed16(field(hit,"hitPosYMm",0.)));
    send(0x206, data, us);
}
void Referee::shot(double speed, double rate, uint64_t us) {
    Bytes data(7);
    data[0] = heavy ? 2 : 1; data[1] = heavy ? 3 : 1;
    data[2] = uint8_t(std::clamp(std::round(rate), 0., 255.));
    store(data.data()+3, float(speed));
    send(0x207, data, us);
}
void Referee::update(uint64_t us, const RefereeReadings &readings, Uarts &out, Frames &can) {
    if (!finished && phase == 5) send(2, Bytes{field(match, "winnerTeam", uint8_t(0))}, us);
    finished = phase == 5;
    static constexpr std::pair<int,int> schedule[]{{1,1}, {3,3}, {0x101,1}, {0x104,1}, {0x105,1}, {0x201,10},
        {0x202,10}, {0x203,1}, {0x204,3}, {0x208,10}, {0x209,3}, {0x20b,1}, {0x20d,1}};
    for (auto [command, hz] : schedule) {
        if (command >= 0x20b && robot%100 != 7) continue;
        if (us && us*hz/1000000 == (us-1000)*hz/1000000 && !(command == 0x104 && warningChanged)) continue;
        send(command, payload(command, readings), us);
    }
    warningChanged = false;
    const auto now = us*usTicks;
    while (!incoming.queue.empty() && incoming.queue.front().next <= now) {
        auto &block = incoming.queue.front();
        receiveByte(block.bytes[block.offset++], block.next);
        block.next += byteTicks;
        if (block.offset == block.bytes.size()) incoming.queue.pop_front();
    }
    while (!outgoing.queue.empty() && outgoing.queue.front().next <= now) {
        auto &block = outgoing.queue.front();
        auto remain = block.bytes.size() - block.offset;
        auto ready = std::min<size_t>(remain, 1+(now-block.next)/byteTicks);
        auto start = block.bytes.begin()+block.offset;
        if (receiveId >= 0) {
            if (ready < std::min<size_t>(8, remain)) break;
            ready = std::min<size_t>(8, remain);
            uint64_t tail = block.next + (ready-1)*byteTicks;
            Frame frame{endpoint, (tail+usTicks-1)/usTicks, uint32_t(receiveId), false, uint8_t(ready)};
            std::copy_n(start,ready,frame.data.begin());
            can.push_back(frame);
        } else out.push_back({endpoint, Bytes(start,start+ready)});
        block.next += ready*byteTicks;
        block.offset += ready;
        if (block.offset == block.bytes.size()) {
            // Only report complete frames that made it onto the UART/CAN link.
            if (subscribed.load(std::memory_order_relaxed)) captured.push_back(std::move(block.bytes));
            outgoing.queue.pop_front();
        }
    }
}
void Referee::receive(const Uarts &serial, const Frames &can) {
    if (transmitId < 0) {
        for (auto &s : serial) if (s.endpoint == endpoint) incoming.enqueue(s.bytes, s.timeNs*9);
    } else for (auto &f : can) if (f.bus == endpoint && !f.extended && f.id == uint32_t(transmitId))
        incoming.enqueue(View(f.data.data(),f.size), f.timeUs*usTicks);
}
void Referee::receiveByte(uint8_t byte, uint64_t tail) {
    if (buffered.empty() && byte != 0xa5) return;
    buffered.push_back(byte);
    while (buffered.size() >= 5) {
        View frame(buffered);
        auto length = size_t(load<uint16_t>(frame.data()+1))+9;
        if (length <= 127 && crc8(frame.first(4)) == frame[4]) {
            if (frame.size() < length) return;
            if (crc16(frame.first(length-2)) == load<uint16_t>(frame.data()+length-2)) {
                if (load<uint16_t>(frame.data()+5) == 0x301) {
                    if (subscribed.load(std::memory_order_relaxed)) captured.emplace_back(frame.begin(), frame.begin()+length);
                    interaction(frame.subspan(7,length-9), tail);
                }
                buffered.erase(buffered.begin(), buffered.begin()+length);
                continue;
            }
        }
        buffered.erase(buffered.begin(), std::find(buffered.begin()+1, buffered.end(), 0xa5));
    }
}
void Referee::interaction(View data, uint64_t tail) {
    if (data.size() < 6 || load<uint16_t>(data.data()+2) != robot) return;
    auto command = load<uint16_t>(data.data()), receiver = load<uint16_t>(data.data()+4);
    data = data.subspan(6);
    bool drawText = command == 0x110;
    if (command == 0x120) {
        if (receiver != 0x8080 || robot%100 != 7 || data.size() != 4) return;
        // State-dependent operations, including invalid postures, execute low bits first on the host.
        if (load<uint32_t>(data.data()) >> 25) return;
    } else if (command >= 0x200 && command <= 0x2ff) {
        static const std::set<int> recipients{1,3,4,6,7,9};
        if (receiver/100 != robot/100 || !recipients.contains(receiver%100)) return;
    } else {
        if (receiver != robot+0x100) return;
        if (command == 0x100) {
            if (data.size() != 2 || data[0] > 2 || (data[0] == 1 && data[1] > 9)) return;
        } else {
            static const std::map<int,size_t> sizes{{0x101,15},{0x102,30},{0x103,75},{0x104,105},{0x110,45}};
            if (!sizes.contains(command) || sizes.at(command) != data.size()) return;
            for (size_t i = 0; i < data.size(); i += 15) {
                auto bits = load<uint32_t>(data.data()+i+3), op = bits & 7;
                if (op > 3) return;
                if ((op == 1 || op == 2) && ((bits >> 6 & 15) > 9 || (bits >> 10 & 15) > 8 ||
                    ((bits >> 3 & 7) == 7) != drawText || (drawText && bits >> 23 > 30))) return;
                if (drawText) break;
            }
        }
    }
    if (acceptedTail && tail-acceptedTail < usTicks*1000000/30) return;
    acceptedTail = tail;
    if (command == 0x120) sentryCommands.push_back(load<uint32_t>(data.data()));
    else if (command == 0x100) {
        if (data[0] == 2) clear();
        if (data[0] == 1) std::erase_if(graphics, [&](auto &item){return item.second.at("layer") == data[1];});
    } else if (drawText) draw(data);
    else if (command >= 0x101 && command <= 0x104)
        for (size_t i = 0; i < data.size(); i += 15) draw(data.subspan(i,15));
}
void Referee::draw(View d) {
    auto name = load<uint32_t>(d.data()) & 0xffffff;
    auto bits = load<uint32_t>(d.data()+3), start = load<uint32_t>(d.data()+7), end = load<uint32_t>(d.data()+11);
    auto op = bits & 7, type = bits >> 3 & 7, a = bits >> 14 & 511, b = bits >> 23;
    if (!op || (op == 2 && !graphics.contains(name))) return;
    if (op == 3) { graphics.erase(name); return; }
    string text;
    if (type == 5) {
        std::ostringstream decimal;
        decimal << std::fixed << std::setprecision(3) << int32_t(end)*.001;
        text = decimal.str();
    } else if (type == 6) text = to_string(int32_t(end));
    else if (type == 7) {
        text.assign(reinterpret_cast<const char *>(d.data()+15), b);
        while (!text.empty() && !text.back()) text.pop_back();
    }
    graphics[name] = {{"name", name}, {"type", type}, {"layer", bits>>6 & 15}, {"color", bits>>10 & 15},
        {"width", start & 1023}, {"x", start>>10 & 2047}, {"y", start>>21}, {"endX", end>>10 & 2047}, {"endY", end>>21},
        {"radius", end & 1023}, {"startAngle", a}, {"endAngle", b}, {"fontSize", a}, {"text", text}};
}
Json Referee::customUi() const {
    auto result = Json::array();
    for (const auto &[name, graphic] : graphics) result.push_back(graphic);
    std::stable_sort(result.begin(), result.end(), [](auto &a, auto &b){ return a.at("layer") < b.at("layer"); });
    return result;
}
} // namespace sm
