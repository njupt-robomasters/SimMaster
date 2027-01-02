#include "usb.hpp"

namespace sm {
namespace {
// Linux uvcvideo chooses URB size from dwMaxPayloadTransferSize and its host
// limits. Payloads can span multiple URBs, with a single header per payload.
constexpr int payload = 512*1024;
int interval(int fps) { return int(std::round(10000000./fps)); }
class Uvc final : public Device {
    CameraStream &camera;
    std::vector<std::pair<int,int>> sizes{{1440,1080},{1280,1024},{1280,720},{640,480}};
    Bytes probe, committed, header;
    Converter converter;
    Image image;
    View pixels;
    size_t left = 0;
    int fid = 0;
    Clock::time_point lastRead{};
    bool isImageEndpoint(int ep) const override { return ep == 0x81; }
    bool pollFast() const override { return camera.usesSharedMemory(); }
    void setWakeup(std::function<void()> callback) override { camera.setWakeup(std::move(callback)); }
    void clear(uint8_t ep) override {
        if (ep != 0x81) return;
        left = 0;
        pixels = {};
        image.release();
        markImageAbort();
    }
    void reset() override {
        clear(0x81);
        auto config = camera.settings();
        config.streaming = false;
        camera.configure(config);
    }
    void idle(bool pending) override {
        if (!pending && Clock::now()-lastRead > 250ms && camera.settings().streaming) reset();
    }
    Bytes negotiate(int format, int index, int fps) {
        auto [width,height] = sizes[index-1];
        Bytes data(34);
        data[0] = 1; data[2] = uint8_t(format); data[3] = uint8_t(index);
        store(&data[4],interval(fps));
        store(&data[18],width*height*2);
        store(&data[22],payload);
        store(&data[26],48000000);
        data[30] = 3; data[31] = data[32] = data[33] = 1;
        return data;
    }
    Reply video(int request, int selector, const Bytes &data) {
        switch (request) {
        case 0x85: return Bytes{34,0};
        case 0x86: return Bytes{3};
        case 0x81: return selector == 1 ? probe : committed;
        case 0x87: return negotiate(1,1,120);
        case 0x82: case 0x83: return negotiate(probe[2],probe[3],request == 0x82 ? 240 : 10);
        case 1: break;
        default: return {};
        }
        if (data.size()<26 || data[2]<1 || data[2]>2 || data[3]<1 || data[3]>sizes.size()) return {};
        auto time = load<uint32_t>(&data[4]);
        int fps = time ? std::clamp(int(std::round(10000000./time)),10,240) : 120;
        probe = negotiate(data[2],data[3],fps);
        if (selector == 2) {
            committed = probe;
            clear(0x81);
            auto config = camera.settings();
            std::tie(config.width,config.height) = sizes[data[3]-1];
            config.fps = fps;
            camera.configure(config);
        }
        return Bytes{};
    }
    Reply custom(Setup s, const Bytes &data) override {
        int selector = s.value>>8, unit = s.index>>8;
        if (s.index == 1 && (selector == 1 || selector == 2)) return video(s.request,selector,data);
        auto config = camera.settings();
        auto scalar = [&](int size, int lo, int hi, int initial, int current) -> Reply {
            int value;
            switch (s.request) {
            case 0x86: return Bytes{3};
            case 0x85: return Bytes{uint8_t(size),0};
            case 1:
                if (data.size() != size) return {};
                value = 0;
                std::memcpy(&value,data.data(),size);
                if (value < lo || value > hi) return {};
                if (size == 4) config.exposureUs = value*100.;
                if (size == 2) config.gainDb = value*.1;
                camera.configure(config);
                return Bytes{};
            case 0x81: value = std::clamp(current,lo,hi); break;
            case 0x82: value = lo; break;
            case 0x83: value = hi; break;
            case 0x84: value = 1; break;
            case 0x87: value = initial; break;
            default: return {};
            }
            Bytes bytes(size);
            std::memcpy(bytes.data(),&value,size);
            return bytes;
        };
        if (unit == 1 && selector == 2) return scalar(1,1,1,1,1);
        if (unit == 1 && selector == 4) return scalar(4,1,10000,20,int(std::round(config.exposureUs/100)));
        if (unit == 2 && selector == 4) return scalar(2,0,480,0,int(std::round(config.gainDb*10)));
        return {};
    }
    Transfer bulk(Request &r) override {
        if (r.ep != 0x81 || r.length < 1) return Transfer::Stall;
        lastRead = Clock::now();
        if (pixels.empty()) {
            auto config = camera.settings();
            if (!config.streaming) {
                config.streaming = true;
                config.bayer = false;
                camera.configure(config);
            }
            if (!camera.acquire(image)) return Transfer::Wait;
            pixels = converter.convert(image,committed[2] == 1 ? Pixels::Mjpeg : Pixels::Yuy2);
            if (pixels.empty()) return Transfer::Wait;
            fid ^= 1;
        }
        if (left) {
            auto n = std::min<size_t>(left,r.length);
            auto part = pixels.first(n);
            pixels = pixels.subspan(n);
            left -= n;
            return {part,pixels.empty(),image.sampleNs};
        }
        left = std::min<size_t>(payload-6,pixels.size());
        if (left < payload-6 && (left+6)%1024 == 0) --left;
        size_t n = std::min<size_t>(r.length,left+6);
        if (n <= 6) { left = 0; return Transfer::Stall; }
        header.resize(n);
        header[0] = 6;
        header[1] = uint8_t(0x84|fid|(left == pixels.size() ? 2 : 0));
        store<uint32_t>(&header[2],uint32_t(image.stamp/1000*48));
        std::memcpy(header.data()+6,pixels.data(),n-6);
        pixels = pixels.subspan(n-6);
        left -= n-6;
        return {header,pixels.empty(),image.sampleNs};
    }
public:
    Uvc(const UsbId &id, CameraStream &source) : Device(1,id), camera(source) {
        auto s = source.settings();
        std::pair size{s.width,s.height};
        auto found = std::find(sizes.begin(),sizes.end(),size);
        int index = int(found-sizes.begin())+1;
        if (found == sizes.end()) sizes.push_back(size);
        probe = committed = negotiate(1,index,s.fps);
        Bytes body{
            8,11,0,2,14,3,0,0, 9,4,0,0,0,14,1,0,0,
            13,36,1,16,1,52,0,0,108,220,2,1,1,
            18,36,2,1,1,2,0,0,0,0,0,0,0,0,3,10,0,0,
            12,36,5,2,1,0,0,2,0,2,0,0, 9,36,3,3,1,1,0,2,0,
            9,4,1,0,1,14,2,0,0};
        size_t start = body.size();
        body.insert(body.end(),{15,36,1,2,0,0,129,0,3,0,0,0,1,0,0});
        uint8_t count = uint8_t(sizes.size());
        for (int format : {1,2}) {
            if (format == 1) body.insert(body.end(),{11,36,6,1,count,0,1,0,0,0,0});
            else body.insert(body.end(),{27,36,4,2,count,89,85,89,50,0,0,16,0,128,0,0,170,0,56,155,113,16,1,0,0,0,0});
            for (uint8_t i=0; i<count; ++i) {
                auto [w,h] = sizes[i];
                Bytes frame(38);
                frame[0] = 38; frame[1] = 36; frame[2] = format == 1 ? 7 : 5; frame[3] = i+1;
                store<uint16_t>(&frame[5],w); store<uint16_t>(&frame[7],h);
                store(&frame[9],w*h*(format == 1 ? 8 : 160));
                store<uint32_t>(&frame[13],uint32_t(std::min<int64_t>(UINT32_MAX,w*h*3840LL)));
                store(&frame[17],w*h*2); store(&frame[21],interval(120));
                store(&frame[26],interval(240)); store(&frame[30],interval(10)); store(&frame[34],1);
                body.insert(body.end(),frame.begin(),frame.end());
            }
            body.insert(body.end(),{6,36,13,1,1,4});
        }
        store<uint16_t>(&body[start+4],uint16_t(body.size()-start));
        body.insert(body.end(),{7,5,129,2,0,4,0, 6,48,15,0,0,0});
        configure(2,body);
    }
    ~Uvc() override { camera.setWakeup({}); }
};
}
DevicePtr makeUvc(const UsbId &id, CameraStream &camera) { return std::make_shared<Uvc>(id,camera); }
} // namespace sm
