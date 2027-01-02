#include "usb.hpp"

namespace sm {
Device::Device(uint8_t number, const UsbId &id) : strings{id.vendor,id.product,id.serial}, bus(number) {
    uint16_t vid = uint16_t(std::stoul(id.vidPid.substr(0,4),nullptr,16));
    uint16_t pid = uint16_t(std::stoul(id.vidPid.substr(5),nullptr,16));
    descriptor = {18,1,0,uint8_t(bus == 1 ? 3 : 2),0xef,2,1,uint8_t(bus == 1 ? 9 : 64),
        uint8_t(vid),uint8_t(vid>>8),uint8_t(pid),uint8_t(pid>>8),0,1,1,2,3,1};
}
uint8_t Device::add(const string &name) {
    strings.push_back(name);
    return uint8_t(strings.size());
}
void Device::configure(uint8_t interfaces, const Bytes &body) {
    configuration = {9,2,0,0,interfaces,1,0,0x80,50};
    configuration.insert(configuration.end(),body.begin(),body.end());
    store<uint16_t>(&configuration[2],uint16_t(configuration.size()));
}
Bytes Device::describe(bool list) const {
    Bytes data(312+(list ? 4*configuration[4] : 0));
    auto id = "1-"+to_string(bus);
    auto path = "/sys/devices/virtual/usb1/"+id;
    std::copy(path.begin(),path.end(),data.begin());
    std::copy(id.begin(),id.end(),data.begin()+256);
    data[291] = 1; data[295] = bus; data[299] = bus == 1 ? 5 : 3;
    for (int i=0; i<6; ++i) data[300+i] = descriptor[8+(i^1)];
    std::copy_n(descriptor.data()+4,3,&data[306]);
    data[309] = data[310] = 1;
    data[311] = configuration[4];
    if (list) for (size_t i=9; i<configuration.size(); i+=configuration[i]) {
        if (configuration[i+1] == 4 && !configuration[i+3])
            std::copy_n(&configuration[i+5],3,&data[312+4*configuration[i+2]]);
    }
    return data;
}
Device::Reply Device::control(Setup s, const Bytes &data) {
    if (s.type & 0x60) return custom(s,data);
    switch (s.request) {
    case 0: return Bytes{0,0};
    case 1:
        if ((s.type & 31) == 2 && !s.value) clear(uint8_t(s.index));
        return Bytes{};
    case 3: case 0x30: case 0x31: return Bytes{};
    case 5: configured = 0; reset(); return Bytes{};
    case 6: {
        int type = s.value >> 8, index = s.value & 255;
        if (type == 1) return descriptor;
        if (type == 2) return configuration;
        if (type == 15 && bus == 1) return Bytes{5,15,22,0,2,7,16,2,2,0,0,0,10,16,3,0,14,0,1,10,255,7};
        if (type != 3 || index > strings.size()) return {};
        if (!index) return Bytes{4,3,9,4};
        auto &text = strings[index-1];
        Bytes result{uint8_t(2+text.size()*2),3};
        for (auto c : text) { result.push_back(c); result.push_back(0); }
        return result;
    }
    case 8: return Bytes{configured};
    case 9:
        if (s.value > 1) return {};
        if (!s.value || configured) reset();
        configured = uint8_t(s.value);
        return Bytes{};
    case 10: return Bytes{0};
    case 11: if (!s.value) return Bytes{};
    }
    return {};
}
Transfer Device::submit(Request &request) {
    if (request.ep & 15) return bulk(request);
    auto setup = load<Setup>(request.setup.data());
    auto value = control(setup,request.data);
    if (!value) return Transfer::Stall;
    answer = std::move(*value);
    return View(answer).first(std::min<size_t>(answer.size(),setup.length));
}
void Device::detach() {
    configured = 0;
    reset();
    attached = false;
}
namespace {
class SerialDevice final : public Device {
    Channels channels;
    std::vector<Bytes> lines;
    std::array<uint64_t,7> generation{1,1,1,1,1,1,1};
    std::optional<Cdc::Chunk> packet;
    void setWakeup(std::function<void()> callback) override {
        for (auto &c : channels) c->setWakeup(callback);
    }
    string serialChannelKey(int ep) const override {
        const int num = ep & 15;
        if (num < 2 || (num & 1)) return {};
        const size_t index = size_t((num - 1) / 2);
        if (index >= channels.size()) return {};
        return channels[index]->board + ":CDC" + to_string(channels[index]->endpoint);
    }
    void reset() override {
        for (size_t i=0; i<channels.size(); ++i) { ++generation[i]; channels[i]->connect(false); }
    }
    Reply custom(Setup s, const Bytes &data) override {
        size_t index = s.index/2;
        if (index >= channels.size() || (s.index&1)) return {};
        switch (s.request) {
        case 0x20: if (data.size() != 7) return {}; lines[index] = data; break;
        case 0x21: return lines[index];
        case 0x22:
            if (!(s.value&1)) ++generation[index];
            channels[index]->connect(s.value&1);
            break;
        case 0x23: break;
        default: return {};
        }
        return Bytes{};
    }
    Transfer bulk(Request &r) override {
        int ep = r.ep&15;
        size_t index = (ep-1)/2;
        if (index >= channels.size()) return Transfer::Stall;
        if (ep&1) return Transfer::Wait;
        if (!r.length) return {};
        auto &c = channels[index];
        if (!r.serialGeneration) r.serialGeneration = generation[index];
        if (r.serialGeneration != generation[index]) return {};
        if (r.ep < 128) {
            while (r.offset < r.data.size()) {
                auto n = std::min<size_t>(16384,r.data.size()-r.offset);
                if (!c->write(View(r.data).subspan(r.offset,n))) {
                    std::lock_guard guard(c->mutex);
                    return c->connected ? Transfer::Wait : Transfer::Done;
                }
                r.offset += n;
            }
            return {};
        }
        packet = c->read(r.length);
        if (!packet) return Transfer::Wait;
        return {packet->data,packet->complete,packet->sampleNs};
    }
public:
    SerialDevice(uint8_t bus, const UsbId &id, const Channels &list) : Device(bus,id), channels(list) {
        require(bus >= 2 && bus <= 8 && !channels.empty() && channels.size() <= 7,"Invalid CDC channel count");
        Bytes body;
        for (uint8_t i=0; i<channels.size(); ++i) {
            uint8_t ctrl = 2*i, data = ctrl+1, bulk = ctrl+2;
            auto label = add(channels[i]->board+" CDC"+to_string(channels[i]->endpoint));
            lines.push_back({0,0xc2,1,0,0,0,8});
            body.insert(body.end(),{
                8,11,ctrl,2,2,2,1,label, 9,4,ctrl,0,1,2,2,1,label,
                5,36,0,32,1, 5,36,1,0,data, 4,36,2,2, 5,36,6,ctrl,data,
                7,5,uint8_t(data|128),3,16,0,9, 9,4,data,0,2,10,0,0,label,
                7,5,bulk,2,0,2,0, 7,5,uint8_t(bulk|128),2,0,2,0});
        }
        configure(uint8_t(2*channels.size()),body);
    }
    ~SerialDevice() override { setWakeup({}); }
};
}
DevicePtr makeSerial(const UsbId &id, const Channels &channels, uint8_t bus) { return std::make_shared<SerialDevice>(bus,id,channels); }
} // namespace sm
