#include "genicam.hpp"
#include <miniz.h>
#include <pugixml.hpp>
#include <sstream>

namespace sm {
namespace {
Bytes manifest(const fs::path &path, const string &model) {
    pugi::xml_document document;
    auto input = readFile(path);
    require(document.load_buffer(input.data(),input.size()) && document.document_element().attribute("ModelName").set_value(model.c_str()),
            "Missing GenICam feature graph");
    std::ostringstream output;
    document.save(output,"  ");
    string text = output.str(), name = model;
    for (auto &c : name) if (!std::isalnum(uint8_t(c)) && c != '-' && c != '_') c = '_';
    name += ".xml";
    mz_zip_archive archive{};
    void *bytes = nullptr;
    size_t length = 0;
    // GenTL consumers can read the local header before reaching the ZIP directory.
    auto read = [](void *source, mz_uint64 offset, void *dest, size_t n) -> size_t {
        const auto &data = *static_cast<string *>(source);
        if (offset >= data.size()) return 0;
        n = std::min(n,data.size()-size_t(offset));
        std::memcpy(dest,data.data()+offset,n);
        return n;
    };
    bool ok = mz_zip_writer_init_heap(&archive,0,0) &&
        mz_zip_writer_add_read_buf_callback(&archive,name.c_str(),read,&text,text.size(),nullptr,nullptr,0,
            6 | MZ_ZIP_FLAG_WRITE_HEADER_SET_SIZE,nullptr,0,nullptr,0) &&
        mz_zip_writer_finalize_heap_archive(&archive,&bytes,&length);
    mz_zip_writer_end(&archive);
    require(ok,"GenICam XML compression failed");
    std::unique_ptr<uint8_t,decltype(&mz_free)> buffer(static_cast<uint8_t *>(bytes),mz_free);
    return {buffer.get(),buffer.get()+length};
}
}
Genicam::Genicam(const UsbId &id, CameraStream &stream, const fs::path &path) : camera(stream) {
    auto archive = manifest(path,id.product);
    memory.resize(xml+archive.size());
    auto text = [&](int address, string_view s){ std::memcpy(memory.data()+address,s.data(),std::min<size_t>(63,s.size())); };
    set(0,0x00010002);
    text(4,id.vendor); text(0x44,id.product); text(0x84,"SimMaster"); text(0xc4,"1.0.0");
    text(0x104,"SimMaster virtual industrial camera"); text(0x144,id.serial); text(0x184,id.user);
    set(0x1c4,0xf0d); set(0x1cc,500); set(0x1d0,0x3000); set(0x1d8,0x1000);
    set(0x1e8,3000); set(0x1fc,1); set(0x208,-1); set(0x20c,-1);
    set(0x1000,0x00010002); set(0x1004,3); set(0x1014,maxTransfer); set(0x1018,maxTransfer); set(0x101c,1);
    set(0x1020,0x2000); set(0x1028,0x30); set(0x102c,0x2100); set(0x1034,12); set(0x1040,8);
    set(0x2000,10<<24); set(0x2010,52); set(0x2014,32); set(0x2018,1024); set(0x202c,1024); set(0x2104,1024);
    set(0x3000,1); set(0x3008,0x01000000); set(0x300c,0x01010400);
    set(0x3010,xml); set<uint64_t>(0x3018,archive.size());
    auto hash = sha1(archive);
    std::copy(hash.begin(),hash.end(),memory.begin()+0x3020);
    std::copy(archive.begin(),archive.end(),memory.begin()+xml);
    set(Format,Pixels::Bayer); set(RateEnable,1);
    refresh();
}
void Genicam::refresh() {
    auto config = camera.settings();
    set(Width,config.width); set(Height,config.height);
    if (get(RateEnable)) set(Rate,float(config.fps));
    set(Exposure,float(config.exposureUs)); set(Gain,float(config.gainDb));
    set(Measured,streaming() ? rate : 0.f);
    if (bool(get(AutoExposure)) != config.automatic) set(AutoExposure,config.automatic ? 2 : 0);
    int bytes = config.width*config.height*((get(Format)>>16)&255)/8;
    set(0x2008,bytes); set(Payload,bytes);
}
uint16_t Genicam::read(uint64_t address, std::span<uint8_t> result) {
    if (address > memory.size()-result.size()) return 0x8003;
    if (address < xml) refresh();
    std::copy_n(memory.data()+address,result.size(),result.data());
    return 0;
}
uint16_t Genicam::write(uint64_t address, View data) {
    if (address > memory.size()-data.size()) return 0x8003;
    if (data.empty()) return 0x8002;
    auto within = [&](int start, int end){ return address >= start && address+data.size() <= end; };
    if (within(0x184,0x1c4) || within(0x1e0,0x1ec) || within(0x100c,0x1014) || within(0x2018,0x2030)) {
        std::copy(data.begin(),data.end(),memory.data()+address);
        return 0;
    }
    if (data.size() != 4) return 0x8002;
    int value = load<int>(data.data());
    auto number = load<float>(data.data());
    auto config = camera.settings();
    switch (address) {
    case 0x1f8: if (value&1) set(0x1f0,timestamp); return 0;
    case 0x204: break;
    case Stream: case Acquisition: case Events: case Test:
        if (unsigned(value)>1) return 0x8002;
        break;
    case Format:
        if (Pixels(value) != Pixels::Bayer && Pixels(value) != Pixels::Mono &&
            Pixels(value) != Pixels::Rgb && Pixels(value) != Pixels::Bgr) return 0x8002;
        config.bayer = Pixels(value) == Pixels::Bayer;
        break;
    case Width: config.width = value; break;
    case Height: config.height = value; break;
    case Exposure: config.exposureUs = number; break;
    case Gain: config.gainDb = number; break;
    case Rate:
        if (!(number>=10 && number<=240)) return 0x8002;
        if (get(RateEnable)) config.fps = int(std::round(number));
        break;
    case RateEnable:
        if (unsigned(value)>1) return 0x8002;
        config.fps = value ? int(std::round(load<float>(&memory[Rate]))) : 240;
        break;
    case AutoExposure: case AutoGain: case BalanceWhite:
        if (unsigned(value)>2) return 0x8002;
        if (address == AutoExposure) config.automatic = value != 0;
        lastAdjustment = 0;
        break;
    default: return 0x8004;
    }
    if (!config.valid()) return 0x8002;
    set(int(address),value);
    config.streaming = streaming();
    camera.configure(config);
    return 0;
}
bool Genicam::event() {
    if (!get(Events) || !get(Test)) return false;
    set(Test,0);
    return true;
}
void Genicam::reset() {
    set(Stream,0); set(Acquisition,0); set(Events,0); set(Test,0); set(0x204,0);
    window = lastAdjustment = frames = 0;
    rate = 0;
    auto config = camera.settings();
    config.streaming = false;
    camera.configure(config);
}
void Genicam::meter(const Image &image) {
    auto now = nowNs();
    if (!window) window = now;
    ++frames;
    if (now-window >= 500000000) {
        rate = float(frames*1.e9/(now-window));
        frames = 0; window = now;
    }
    timestamp = image.stamp;
    int exposure = get(AutoExposure), gain = get(AutoGain);
    if ((!exposure && !gain) || now-lastAdjustment<100000000 || image.type == Pixels::Mjpeg) return;
    lastAdjustment = now;
    int w = image.width, h = image.height, sum = 0, count = 0;
    for (int y=0; y<h; y+=2*((h+127)/128)) for (int x=0; x<w; x+=2*((w+127)/128)) {
        auto p = image.data.data();
        if (image.type == Pixels::Bayer) {
            p += y*w+x;
            sum += 77*p[0]+75*(p[1]+p[w])+29*p[w+1];
        } else {
            p += (y*w+x)*4;
            int red = image.type == Pixels::Rgba ? 0 : 2;
            sum += 77*p[red]+150*p[1]+29*p[2-red];
        }
        ++count;
    }
    auto config = camera.settings();
    double correction = std::clamp(96./std::max(1.,sum/(256.*count)),.5,2.);
    if (std::abs(1-correction)>.03) {
        auto previous = config.exposureUs;
        if (exposure) config.exposureUs = std::clamp(previous*correction,10.,1.e6);
        if (gain) config.gainDb = std::clamp(config.gainDb+20*std::log10(correction*previous/config.exposureUs),0.,48.);
    }
    if (exposure == 1) { set(AutoExposure,0); config.automatic = false; }
    if (gain == 1) set(AutoGain,0);
    camera.configure(config);
}
} // namespace sm
