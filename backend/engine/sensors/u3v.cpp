#include "genicam.hpp"

namespace sm {
namespace {
struct PacketQueue {
    std::deque<Bytes> packets;
    Bytes current;
    size_t offset = 0;
    void clear() { packets.clear(); current.clear(); offset = 0; }
    Transfer read(size_t n) {
        if (offset == current.size()) {
            if (packets.empty()) return Transfer::Wait;
            current = std::move(packets.front());
            packets.pop_front();
            offset = 0;
        }
        auto data = View(current).subspan(offset,std::min(n,current.size()-offset));
        offset += data.size();
        return data;
    }
};
class U3v final : public Device {
    CameraStream &camera;
    Genicam registers;
    PacketQueue replies, events;
    Bytes command;
    uint16_t eventId = 0;
    uint64_t block = 0;
    Image image;
    Converter converter;
    std::array<uint8_t,52> leader{};
    std::array<uint8_t,32> trailer{};
    View pending, pixels;
    int index = 0, count = 0;
    std::array<int,3> sizes{};
    bool last = false;
    bool isImageEndpoint(int ep) const override { return ep == 0x83; }
    bool pollFast() const override { return camera.usesSharedMemory(); }
    void setWakeup(std::function<void()> callback) override { camera.setWakeup(std::move(callback)); }
    void discard() {
        image.release();
        pending = pixels = {};
        last = false;
        markImageAbort();
    }
    void clear(uint8_t ep) override {
        if (ep == 1) command.clear();
        if (ep == 0x81) replies.clear();
        if (ep == 0x82) events.clear();
        if (ep == 0x83) discard();
    }
    void reset() override {
        registers.reset();
        command.clear(); replies.clear(); events.clear();
        discard();
    }
    void sendEvent() {
        if (events.packets.size() >= 32) return;
        auto &packet = events.packets.emplace_back(24);
        std::memcpy(packet.data(),"U3VE",4);
        store<uint16_t>(&packet[6],0x0c00);
        store<uint16_t>(&packet[8],12);
        store(&packet[10],++eventId);
        store<uint16_t>(&packet[12],12);
        store<uint16_t>(&packet[14],0x4fff);
        store(&packet[16],registers.timestamp);
    }
    void execute() {
        uint16_t op = load<uint16_t>(&command[6]);
        int n = op == 0x800 && command.size() == 24 ? load<uint16_t>(&command[22]) : 4;
        if (n+12 > Genicam::maxTransfer) n = 0;
        auto &reply = replies.packets.emplace_back(n+12);
        std::memcpy(reply.data(),"U3VC",4);
        store<uint16_t>(&reply[6],op+1);
        std::memcpy(&reply[10],&command[10],2);
        uint16_t status;
        if (op != 0x800 && op != 0x802) status = 0x8001;
        else if (!n || command.size()<20 || (op == 0x800 && command.size()!=24)) status = 0x8002;
        else {
            auto address = load<uint64_t>(&command[12]);
            if (op == 0x800) status = registers.read(address,std::span(reply).subspan(12));
            else {
                auto active = registers.streaming();
                status = registers.write(address,View(command).subspan(20));
                store<uint16_t>(&reply[14],uint16_t(command.size()-20));
                if (active != registers.streaming()) discard();
                if (!status && registers.event()) sendEvent();
            }
        }
        store(&reply[4],status);
        if (status) reply.resize(12);
        else store<uint16_t>(&reply[8],uint16_t(n));
    }
    bool write(View data) {
        while (!data.empty()) {
            size_t needed = command.size()<12 ? 12 : 12+load<uint16_t>(&command[8]);
            if (needed > Genicam::maxTransfer) return false;
            auto n = std::min(data.size(),needed-command.size());
            command.insert(command.end(),data.begin(),data.begin()+n);
            data = data.subspan(n);
            if (command.size()<12) continue;
            if (std::memcmp(command.data(),"U3VC",4)) return false;
            if (command.size() != 12+load<uint16_t>(&command[8])) continue;
            if (replies.packets.size() >= 32) return false;
            execute();
            command.clear();
        }
        return true;
    }
    bool prepare() {
        if (!registers.streaming() || !camera.acquire(image)) return false;
        registers.meter(image);
        pixels = converter.convert(image,registers.format());
        if (pixels.empty()) return false;
        store(&leader[8],++block);
        store(&leader[20],image.stamp);
        store(&leader[28],registers.format());
        store(&leader[32],image.width);
        store(&leader[36],image.height);
        store(&trailer[8],block);
        store<uint64_t>(&trailer[20],pixels.size());
        store(&trailer[28],image.height);
        pending = leader;
        sizes = {registers.get(0x201c),registers.get(0x2024),registers.get(0x2028)};
        count = registers.get(0x2020);
        index = 0;
        last = false;
        return true;
    }
    Transfer read(size_t n) {
        if (pending.empty()) {
            if (pixels.empty()) {
                if (last || !block || image.data.empty()) {
                    if (!prepare()) return Transfer::Wait;
                } else {
                    pending = trailer;
                    last = true;
                }
            } else {
                auto size = sizes[index<count ? 0 : index == count ? 1 : 2];
                ++index;
                pending = pixels.first(size>0 ? std::min<size_t>(size,pixels.size()) : pixels.size());
                pixels = pixels.subspan(pending.size());
            }
        }
        auto chunk = pending.first(std::min(n,pending.size()));
        pending = pending.subspan(chunk.size());
        bool end = last && pending.empty();
        if (end) image.release();
        return {chunk,end,image.sampleNs};
    }
    Transfer bulk(Request &r) override {
        if (!r.length) return {};
        switch (r.ep) {
        case 1:
            if (write(r.data)) return {};
            command.clear();
            return Transfer::Stall;
        case 0x81: return replies.read(r.length);
        case 0x82: return events.read(r.length);
        case 0x83: return read(r.length);
        default: return Transfer::Stall;
        }
    }
public:
    U3v(const UsbId &id, CameraStream &stream, const fs::path &xml) : Device(1,id), camera(stream), registers(id,stream,xml) {
        uint8_t guid = add("2BDF"+id.serial), family = add("SimMaster"), version = add("1.0.0");
        uint8_t info = add("SimMaster virtual industrial camera"), user = id.user.empty() ? 0 : add(id.user);
        configure(3,{
            8,11,0,3,239,5,0,2, 9,4,0,0,2,239,5,0,0,
            20,36,1,2,0,1,0,2,0,1,0,guid,1,2,family,version,info,3,user,8,
            7,5,1,2,0,4,0, 6,48,0,0,0,0,
            7,5,129,2,0,4,0, 6,48,0,0,0,0,
            9,4,1,0,1,239,5,1,0, 7,5,130,2,0,4,0, 6,48,0,0,0,0,
            9,4,2,0,1,239,5,2,0, 7,5,131,2,0,4,0, 6,48,15,0,0,0});
        std::memcpy(leader.data(),"U3VL",4);
        leader[6] = uint8_t(leader.size()); leader[18] = 1;
        std::memcpy(trailer.data(),"U3VT",4);
        trailer[6] = uint8_t(trailer.size());
    }
    ~U3v() override { camera.setWakeup({}); }
};
}
DevicePtr makeU3v(const UsbId &id, CameraStream &camera, const fs::path &xml) {
    return std::make_shared<U3v>(id,camera,xml);
}
} // namespace sm
