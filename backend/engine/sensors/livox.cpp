#include "livox.hpp"
#include <miniz.h>
#include <cstdio>

namespace sm {
namespace {
uint16_t crc16(View data) {
    uint16_t crc = 0xffff;
    for (auto byte : data) {
        crc ^= uint16_t(byte)<<8;
        for (int i=0; i<8; ++i) crc = uint16_t((crc<<1)^((crc&0x8000) ? 0x1021 : 0));
    }
    return crc;
}
uint32_t checksum(View data) { return uint32_t(mz_crc32(0,data.data(),data.size())); }
Bytes command(uint32_t seq, uint16_t id, uint8_t type, View data) {
    Bytes packet(24+data.size());
    packet[0] = 170;
    store<uint16_t>(&packet[2],uint16_t(packet.size()));
    store(&packet[4],seq); store(&packet[8],id);
    packet[10] = type; packet[11] = 1;
    store(&packet[18],crc16(View(packet).first(18)));
    store(&packet[20],checksum(data));
    std::copy(data.begin(),data.end(),packet.begin()+24);
    return packet;
}
void header(std::span<uint8_t> data, uint8_t format, uint8_t frame, uint16_t counter, uint16_t points, uint64_t ns) {
    std::fill_n(data.begin(),36,0);
    store<uint16_t>(&data[1],uint16_t(data.size()));
    store<uint16_t>(&data[3],uint16_t((points-1)*50));
    store(&data[5],points); store(&data[7],counter);
    data[9] = frame; data[10] = format; data[11] = 0;
    store(&data[28],ns);
}
}
Livox::Livox(unsigned index, const Json &mount, const std::array<Endpoint,5> &source,
             Address target, uint16_t point, uint16_t imu, uint16_t state)
    : destinations{Endpoint{target,state},Endpoint{target,point},Endpoint{target,imu}} {
    for (int i=0; i<5; ++i) ports[i] = source[i].port();
    identity[1] = 9;
    std::snprintf(reinterpret_cast<char *>(&identity[2]),16,"SIM360_%04u",index+1);
    auto address = source[1].address().to_v4().to_bytes();
    std::copy(address.begin(),address.end(),identity.begin()+18);
    store(&identity[22],ports[1]);
    values = {{0,{1}},{1,{0}},{2,{0}},{3,{1}},{0x12,Bytes(24)},{0x13,{50,0,0,0}},{0x14,{0}},
        {0x15,Bytes(20)},{0x16,Bytes(20)},{0x17,{0}},{0x18,{0}},{0x19,Bytes(4)},{0x1a,{1}},{0x1c,{1}},{0x1e,{0}},
        {0x8000,Bytes(identity.begin()+2,identity.begin()+18)},{0x8001,Bytes(64)},{0x8007,{0xac,13,0,0}},
        {0x800b,Bytes(8)},{0x800c,{1}},{0x800e,{0,0}},{0x8010,{1}},{0x8011,Bytes(32)}};
    for (int id : {0x8002,0x8003,0x8004,0x8008}) values[id] = {1,0,0,0};
    std::memcpy(values[0x8001].data(),"Mid-360 SimMaster",17);
    auto pose = field(mount,"localPose",Json::object());
    auto rpy = field(pose,"rpyDeg",Vec{}), xyz = field(pose,"xyz",Vec{});
    for (int i=0; i<3; ++i) {
        store<float>(&values[0x12][i*4],float(rpy[i]));
        store<int32_t>(&values[0x12][12+i*4],int32_t(std::round(xyz[i]*1000)));
    }
}
Bytes Livox::configure(View data) {
    if (data.size()<4) return {0x23,0,0};
    auto fields = values;
    auto next = destinations;
    int count = load<uint16_t>(data.data());
    data = data.subspan(4);
    for (int i=0; i<count; ++i) {
        if (data.size()<4) return {0x24,0,0};
        uint16_t key = load<uint16_t>(&data[0]), length = load<uint16_t>(&data[2]);
        auto fail = [&](uint8_t code){ return Bytes{code,uint8_t(key),uint8_t(key>>8)}; };
        if (!length || length+4u>data.size()) return fail(0x23);
        auto v = data.subspan(4,length);
        data = data.subspan(length+4);
        if (key>=5 && key<=9) {
            if (length!=8) return fail(0x23);
            Address ip(Address::bytes_type{v[0],v[1],v[2],v[3]});
            auto port = load<uint16_t>(&v[4]);
            if (!port || ip!=points().address()) return fail(3);
            if (key<=7) next[key-5] = {ip,port};
            continue;
        }
        if (!fields.contains(key) || key==2 || key==0x13 || key>0x1c) return fail(0x20);
        if (length!=fields[key].size()) return fail(0x23);
        switch (key) {
        case 0: if (v[0]!=1 && v[0]!=2) return fail(3); break;
        case 1: case 0x14: if (v[0]) return fail(3); break;
        case 3: case 0x18: case 0x1c: if (v[0]>1) return fail(3); break;
        case 0x17: if (v[0]>3) return fail(3); break;
        case 0x1a: if (v[0]!=1 && v[0]!=2 && v[0]!=9) return fail(3); break;
        case 0x12:
            for (int j=0; j<12; j+=4) if (!std::isfinite(load<float>(&v[j]))) return fail(3);
            break;
        }
        fields[key].assign(v.begin(),v.end());
    }
    if (!data.empty()) return {0x24,0,0};
    destinations = next;
    values = std::move(fields);
    return {0,0,0};
}
Bytes Livox::value(uint16_t key) {
    if (key == 4) return {identity[18],identity[19],identity[20],identity[21],255,255,255,0,0,0,0,0};
    if (key>=5 && key<=9) {
        auto source = key<=7 ? ports[key-3] : uint16_t(ports[1]+(key==8 ? 0 : 400));
        auto ep = key<=7 ? destinations[key-5] : Endpoint(points().address(),uint16_t(source+1));
        Bytes data(8);
        auto bytes = ep.address().to_v4().to_bytes();
        std::copy(bytes.begin(),bytes.end(),data.begin());
        store(&data[4],ep.port()); store(&data[6],source);
        return data;
    }
    if (key == 0x8005) return {2,0,identity[18],identity[19],identity[20],identity[21]};
    if (key == 0x8006) key = 0x1a;
    if (key == 0x8009 || key == 0x800a) {
        Bytes data(8); store(data.data(),timestamp); return data;
    }
    auto it = values.find(key);
    return it == values.end() ? Bytes{} : it->second;
}
Bytes Livox::query(std::span<const uint16_t> keys, bool push) {
    Packet packet;
    packet.bytes.resize(push ? 4 : 3);
    uint16_t count = 0;
    for (auto key : keys) {
        auto bytes = value(key);
        if (bytes.empty()) continue;
        if (packet.bytes.size()+4+bytes.size()>1400) return {0x23,0,0};
        packet.put(key); packet.put<uint16_t>(uint16_t(bytes.size())); packet.append(bytes);
        ++count;
    }
    if (!count) return {0x20,0,0};
    store(&packet.bytes[push ? 0 : 1],count);
    return std::move(packet.bytes);
}
Bytes Livox::respond(View data, bool discovery) {
    if (data.size()<24 || data[0]!=170 || data[1] || data[10] || data[11] || load<uint16_t>(&data[2])!=data.size() ||
        crc16(data.first(18))!=load<uint16_t>(&data[18]) || checksum(data.subspan(24))!=load<uint32_t>(&data[20])) return {};
    auto seq = load<uint32_t>(&data[4]);
    auto id = load<uint16_t>(&data[8]);
    if (discovery && id) return {};
    auto payload = data.subspan(24);
    Bytes reply{0x20,0,0};
    if (!id && payload.empty()) reply = identity;
    if (id==0x100) reply = configure(payload);
    if (id==0x101) {
        if (payload.size()<4 || payload.size()!=4u+2u*load<uint16_t>(payload.data())) reply[0] = 0x24;
        else {
            std::vector<uint16_t> keys((payload.size()-4)/2);
            if (!keys.empty()) std::memcpy(keys.data(),payload.data()+4,keys.size()*2);
            reply = query(keys,false);
        }
    }
    return command(seq,id,1,reply);
}
Bytes Livox::announcement() { return command(0,0,1,identity); }
Bytes Livox::push() {
    constexpr uint16_t keys[]{0x8006,0x8007,0x800c,0x800e,0x8011};
    return command(++stateSequence,0x102,2,query(keys,true));
}
View Livox::encode(std::span<uint8_t> packet, const Imu &sample, uint64_t stamp) {
    timestamp = stamp;
    packet = packet.first(60);
    header(packet,0,0,imuSequence++,1,stamp);
    for (int i=0; i<3; ++i) {
        store<float>(&packet[36+4*i],float(sample.gyro[i]));
        store<float>(&packet[48+4*i],float(sample.force[i]/9.81));
    }
    store(&packet[24],checksum(packet.subspan(28)));
    return packet;
}
View Livox::encode(std::span<uint8_t> packet, std::span<const ReturnPoint> points, uint64_t stamp, uint8_t frame, uint16_t counter) {
    timestamp = stamp;
    auto format = values.at(0)[0];
    int stride = format == 1 ? 14 : 8;
    packet = packet.first(36+points.size()*stride);
    header(packet,format,frame,counter,uint16_t(points.size()),stamp);
    auto entry = packet.data()+36;
    for (auto &p : points) {
        for (int i=0; i<3; ++i) {
            auto v = std::clamp(p.position[i],-1.e5,1.e5);
            if (format == 1) store<int32_t>(entry+4*i,int32_t(std::round(v*1000)));
            else store<int16_t>(entry+2*i,int16_t(std::clamp(std::round(v*100),-32768.,32767.)));
        }
        entry[stride-2] = p.position == Vec{} ? 0 : p.intensity;
        entry[stride-1] = p.tag;
        entry += stride;
    }
    store(&packet[24],checksum(packet.subspan(28)));
    return packet;
}
} // namespace sm
