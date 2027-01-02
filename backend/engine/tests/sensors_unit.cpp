#include "sensors/camera.hpp"
#include "sensors/genicam.hpp"
#include "sensors/livox.hpp"
#include "sensors/sensor_config.hpp"
#include "sensors/usb.hpp"
#include "sensors/usb_manager.hpp"
#include "core/log.hpp"
#include <cmath>
#include <iostream>
#include <limits>
#include <type_traits>

using namespace sm;

namespace {
int checks = 0;
void check(bool ok, const string &label) {
    ++checks;
    if (!ok) throw std::runtime_error("FAIL: " + label);
}
template<class F> void rejects(F f, const string &label) {
    try { f(); }
    catch (const std::exception &) { check(true, label); return; }
    check(false, "expected exception: " + label);
}

void testImageRuleOfFiveAndConverterBounds() {
    static_assert(!std::is_copy_constructible_v<Image>);
    static_assert(!std::is_copy_assignable_v<Image>);
    static_assert(std::is_move_constructible_v<Image>);
    static_assert(std::is_move_assignable_v<Image>);

    // Verify move transfers SHM slot ownership cleanly without double-free.
    auto fakeSlot = std::make_unique<CameraSlot>();
    fakeSlot->state = CameraSlot::Reading;
    {
        Image a;
        a.slot = fakeSlot.get();
        a.width = 4;
        a.height = 4;
        Image b(std::move(a));
        check(a.slot == nullptr && b.slot == fakeSlot.get(), "Image move ctor transfers slot");
        check(fakeSlot->state.load() == CameraSlot::Reading, "Moved-from Image does not release slot");
        Image c;
        c = std::move(b);
        check(b.slot == nullptr && c.slot == fakeSlot.get(), "Image move assign transfers slot");
        check(fakeSlot->state.load() == CameraSlot::Reading, "Move assign keeps slot alive");
    }
    check(fakeSlot->state.load() == CameraSlot::Free, "Destructor releases slot once");

    // Verify Converter handles BGRA/RGBA targets without 2x heap overflow and rejects invalid enum values.
    constexpr int w = 8, h = 6;
    Bytes rgbaBuf(size_t(w) * h * 4);
    for (size_t i = 0; i < size_t(w) * h; ++i) {
        rgbaBuf[4 * i + 0] = uint8_t((i * 7) & 255);
        rgbaBuf[4 * i + 1] = uint8_t((i * 13) & 255);
        rgbaBuf[4 * i + 2] = uint8_t((i * 29) & 255);
        rgbaBuf[4 * i + 3] = 200;
    }
    Image src;
    src.width = w;
    src.height = h;
    src.type = Pixels::Rgba;
    src.data = rgbaBuf;

    Converter conv;
    auto bgra = conv.convert(src, Pixels::Bgra);
    check(bgra.size() == size_t(w) * h * 4, "RGBA -> BGRA exact 4x pixel size");
    check(bgra[0] == rgbaBuf[2] && bgra[1] == rgbaBuf[1] && bgra[2] == rgbaBuf[0] && bgra[3] == 200,
          "RGBA -> BGRA channel swap");

    auto yuy2 = conv.convert(src, Pixels::Yuy2);
    check(yuy2.size() == size_t(w) * h * 2, "RGBA -> YUY2 exact 2x size");
    auto bayer = conv.convert(src, Pixels::Bayer);
    check(bayer.size() == size_t(w) * h, "RGBA -> Bayer exact 1x size");
    auto mono = conv.convert(src, Pixels::Mono);
    check(mono.size() == size_t(w) * h, "RGBA -> Mono exact 1x size");
    auto rgb = conv.convert(src, Pixels::Rgb);
    check(rgb.size() == size_t(w) * h * 3, "RGBA -> RGB exact 3x size");
    auto bgr = conv.convert(src, Pixels::Bgr);
    check(bgr.size() == size_t(w) * h * 3, "RGBA -> BGR exact 3x size");

    Image bayerImg;
    bayerImg.width = w;
    bayerImg.height = h;
    bayerImg.type = Pixels::Bayer;
    bayerImg.data = bayer;
    auto fromBayerToBgra = conv.convert(bayerImg, Pixels::Bgra);
    check(fromBayerToBgra.size() == size_t(w) * h * 4, "Bayer -> BGRA exact 4x size");

    rejects([&] { (void)conv.convert(src, static_cast<Pixels>(0xdeadbeefu)); }, "unknown target pixel format rejected");
}

void testSensorSettingsConflictsAndZeroLegacy() {
    auto ch1 = std::make_shared<Cdc>("main", 1);
    auto ch2 = std::make_shared<Cdc>("main", 2);
    Channels channels{ch1, ch2};

    SensorSettings s;
    SensorSettings::UpdateContext ctx;
    ctx.initialized = true;
    ctx.currentCamera = CameraSettings{};

    // 1. Seed main:CDC1 symlink while channels are empty (before HIL starts).
    auto r1 = s.applyPatch({{"serialConfigs", {{"main:CDC1", {{"symlink", "/dev/aim_mcu"}}}}}}, ctx);
    s = r1.next;

    // 2. Patching main:CDC2 with same symlink MUST be rejected even when channels.empty()!
    rejects([&] {
        (void)s.applyPatch({{"serialConfigs", {{"main:CDC2", {{"symlink", "/dev/aim_mcu"}}}}}}, ctx);
    }, "cross-channel symlink conflict detected without active channels");

    // 3. Setting cameraSymlink to collide with existing serial symlink MUST be rejected!
    rejects([&] {
        (void)s.applyPatch({{"cameraSymlink", "/dev/aim_mcu"}}, ctx);
    }, "cameraSymlink vs existing serialConfigs conflict rejected");

    // 4. Setting serial symlink to collide with existing cameraSymlink MUST be rejected!
    auto rCam = s.applyPatch({{"cameraSymlink", "/dev/sim_cam"}}, ctx);
    s = rCam.next;
    rejects([&] {
        (void)s.applyPatch({{"serialConfigs", {{"main:CDC2", {{"symlink", "/dev/sim_cam"}}}}}}, ctx);
    }, "serialConfigs vs existing cameraSymlink conflict rejected");

    // 5. Legacy single-serial fields are stripped/ignored (zero backward compatibility dual-track).
    SensorSettings legacy;
    legacy.data = {
        {"serialSymlink", "/dev/legacy_tty"},
        {"serialVendorProduct", "1234:5678"},
        {"serialDeviceName", "Legacy"},
        {"serialSerialNumber", "OLD1"},
    };
    auto cleaned = legacy.applyPatch({}, ctx).next;
    check(!cleaned.data.contains("serialSymlink") && !cleaned.data.contains("serialVendorProduct"),
          "legacy single-serial keys stripped on load");
    check(cleaned.serialLinkFor(*ch1).empty(), "no legacy serialSymlink fallback");
    check(cleaned.serialIdentity(ch1.get()).vidPid == "0483:5740", "no legacy serialVendorProduct fallback");

    // 6. Distinct per-channel identities split across buses 1-2 and 1-3; matching identities stay composite 1-2.
    auto rSplit = s.applyPatch({{"serialConfigs", {
        {"main:CDC1", {{"vendorProduct", "0483:5740"}, {"deviceName", "Aim"}, {"symlink", "/dev/aim_mcu"}}},
        {"main:CDC2", {{"vendorProduct", "1a86:7523"}, {"deviceName", "Nav"}, {"symlink", "/dev/nav_mcu"}}},
    }}}, ctx);
    auto plan = rSplit.next.planSerial(channels);
    check(plan.size() == 2 && plan[0].bus == 2 && plan[1].bus == 3, "distinct serial identities split across 1-2/1-3");
    auto unified = cleaned.planSerial(channels);
    check(unified.size() == 1 && unified[0].bus == 2 && unified[0].channels.size() == 2,
          "matching serial identities share composite 1-2");
}

void testTrafficNonUnderflow() {
    UsbBridge::Traffic t;
    // First sample establishes baseline without dividing by uptime.
    t.sample(1000, 500, 123456.0);
    check(t.tx == 0.0 && t.rx == 0.0 && t.sent == 1000 && t.received == 500, "Traffic first sample sets baseline");
    t.sample(1500, 750, 0.5);
    check(std::abs(t.tx - 1000.0) < 1e-6 && std::abs(t.rx - 500.0) < 1e-6, "Traffic normal rate");
    // Counter reset / lower value never underflows uint64_t to ~1.84e19!
    t.sample(10, 5, 0.5);
    check(t.tx == 0.0 && t.rx == 0.0, "Traffic guards against uint64_t underflow");
}

void testGenicamBalanceWhiteAndHotImaging(const fs::path &genicamXml) {
    CameraStream stream;
    CameraSettings cfg;
    cfg.width = 128;
    cfg.height = 96;
    cfg.streaming = true;
    cfg.bayer = true;
    stream.configure(cfg, /*urgent=*/true);

    UsbId id{"2bdf:0001", "Hikrobot", "MV-CS016-10UC", "DA0000001", ""};
    Genicam gen(id, stream, genicamXml);

    auto writeU32 = [&](uint64_t addr, uint32_t v) {
        std::array<uint8_t, 4> bytes{};
        store(bytes.data(), v);
        return gen.write(addr, bytes);
    };
    auto readU32 = [&](uint64_t addr) {
        std::array<uint8_t, 4> bytes{};
        check(gen.read(addr, bytes) == 0, "GenICam read ok");
        return load<uint32_t>(bytes.data());
    };

    // Enable streaming and AutoExposure=Continuous.
    check(writeU32(Genicam::Stream, 1) == 0, "Stream=1");
    check(writeU32(Genicam::Acquisition, 1) == 0, "Acquisition=1");
    check(writeU32(Genicam::AutoExposure, 2) == 0, "AutoExposure=Continuous");

    // Ingest a dark SMIC Bayer frame into mailbox, then run meter() to start AE timer.
    auto makeSmic = [&](uint8_t fill) {
        const size_t payload = size_t(128) * 96;
        string pkt(32 + payload, char(fill));
        store<uint32_t>(pkt.data() + 0, 0x534d4943u);
        store<uint32_t>(pkt.data() + 4, 4u); // BayerRG8
        store<uint32_t>(pkt.data() + 8, 128u);
        store<uint32_t>(pkt.data() + 12, 96u);
        store<uint64_t>(pkt.data() + 16, nowNs());
        store<uint32_t>(pkt.data() + 28, uint32_t(payload));
        return pkt;
    };

    // First meter() adjusts exposure and sets lastAdjustment = now.
    stream.ingest(makeSmic(16));
    Image img;
    check(stream.acquire(img), "acquire initial frame");
    uint64_t revBefore = 0, urgentBefore = 0;
    stream.settings(&revBefore, &urgentBefore);
    // Queue another frame in mailbox BEFORE meter() runs to verify meter() does NOT drop it!
    stream.ingest(makeSmic(16));
    gen.meter(img);
    uint64_t revAfter = 0, urgentAfter = 0;
    const auto afterMeter = stream.settings(&revAfter, &urgentAfter);
    check(afterMeter.exposureUs > 2000.0, "meter() increased exposure on dark frame");
    check(revAfter > revBefore, "meter() bumped revision for periodic sync");
    check(urgentAfter == urgentBefore, "meter() must NOT bump urgentRevision (no 10 Hz WS storm)");
    Image nextImg;
    check(stream.acquire(nextImg), "meter() hot imaging update must NOT drop mailbox frame");

    // Write BalanceWhiteAuto=2 (Continuous) right after meter(): must succeed, read back 2,
    // NOT clear AE timer (so an immediate second meter() within 100ms does NOT re-adjust exposure!),
    // and NOT drop a queued mailbox frame!
    stream.ingest(makeSmic(16));
    check(writeU32(Genicam::BalanceWhite, 2) == 0, "BalanceWhiteAuto=Continuous accepted");
    check(readU32(Genicam::BalanceWhite) == 2, "BalanceWhiteAuto reads back 2");
    check(writeU32(Genicam::BalanceWhite, 3) == 0x8002, "BalanceWhiteAuto rejects out-of-range");
    const double expBeforeSecondMeter = stream.settings().exposureUs;
    gen.meter(nextImg);
    check(stream.settings().exposureUs == expBeforeSecondMeter,
          "BalanceWhiteAuto write must NOT reset auto-exposure timer");
    Image thirdImg;
    check(stream.acquire(thirdImg), "BalanceWhiteAuto write must NOT drop mailbox frame");
}

void testScanParseAndTimingIsolation() {
    // Degenerate / zero-byte decoded smldBase64 must throw cleanly without n-1 underflow.
    rejects([] { (void)Scan::parse(Json{{"smldBase64", "===="}}); }, "zero-byte decoded smldBase64");
    rejects([] { (void)Scan::parse(Json{{"smldBase64", "AA=="}}); }, "truncated decoded smldBase64");
    // NaN / Inf coordinates and IMU values rejected cleanly.
    const double nanVal = std::numeric_limits<double>::quiet_NaN();
    const double infVal = std::numeric_limits<double>::infinity();
    rejects([&] {
        Json p = {{"points", Json::array({Json::array({nanVal, 0.0, 1.0})})}};
        (void)Scan::parse(p);
    }, "NaN point array rejected");
    rejects([&] {
        Json p = {{"points", Json::array({{{"x", infVal}, {"y", 0.0}, {"z", 1.0}}})}};
        (void)Scan::parse(p);
    }, "Inf point object rejected");
    rejects([&] {
        Json p = {{"imu", {{"angularVelocity", {nanVal, 0.0, 0.0}}, {"specificForce", {0.0, 0.0, 9.81}}}}};
        (void)Scan::parse(p);
    }, "NaN IMU gyro rejected");

    // Timing::snapshot() is completely decoupled from JSON layout and isolates multi-serial channels.
    Timing timing;
    const uint64_t now = nowNs();
    timing.sentImage(now - 5'000'000ULL, 1000);
    timing.sentSerial("gimbal:CDC1", now - 2'000'000ULL, 64);
    timing.sentSerial("chassis:CDC1", now - 50'000'000ULL, 64);
    auto rep = timing.snapshot(true, {"gimbal:CDC1", "chassis:CDC1"});
    check(rep.cameraLatencyMs.has_value() && *rep.cameraLatencyMs >= 4.0 && *rep.cameraLatencyMs < 50.0,
          "camera latency measured");
    check(rep.imuLatencyMs.has_value() && *rep.imuLatencyMs >= 1.5 && *rep.imuLatencyMs < 15.0,
          "primary serial channel latency isolated from slow secondary channel");
    check(rep.imageImuDeltaMs.has_value(), "delta computed");
    auto stopped = timing.snapshot(false, {});
    check(!stopped.cameraLatencyMs.has_value() && !stopped.imuLatencyMs.has_value() && stopped.cameraMeasuredFps == 0.0,
          "stopped stream clears metrics");
}

void testImportEventWakeup() {
    auto tmpDir = fs::temp_directory_path() / ("simmaster-sensors-unit-" + randomToken(6));
    fs::create_directories(tmpDir);
    struct DirGuard {
        fs::path p;
        ~DirGuard() { std::error_code ec; fs::remove_all(p, ec); }
    } cleanup{tmpDir};

    Log log(tmpDir);
    Timing timing;
    UsbServer server(log, timing, 0);
    auto cdc = std::make_shared<Cdc>("main", 1);
    UsbId id{"0483:5740", "STMicroelectronics", "STM32 Virtual ComPort", "WAKEUP01", ""};
    auto dev = makeSerial(id, {cdc}, 2);
    server.replace(2, dev);

    Socket sock = connectTo(server.port(), 2s);
    sock.set_option(Tcp::no_delay(true));
    // Send USB/IP OP_REQ_IMPORT for bus 1-2.
    Bytes req(40, 0);
    req[0] = 1; req[1] = 0x11; req[2] = 0x80; req[3] = 3;
    std::memcpy(req.data() + 8, "1-2", 3);
    send(sock, req);
    Bytes ack(8 + 312);
    receive(sock, ack.data(), ack.size());
    check(ack[7] == 0, "USB/IP import succeeded");

    auto sendUrb = [&](int seq, int dir, int ep, int len, std::array<uint8_t, 8> setup = {}) {
        std::array<uint8_t, 48> h{};
        auto put = [&](int at, int v) { store(&h[at], htonl(uint32_t(v))); };
        put(0, 1); put(4, seq); put(8, 0x00010002); put(12, dir); put(16, ep); put(24, len);
        std::copy(setup.begin(), setup.end(), h.data() + 40);
        send(sock, h.data(), h.size());
    };
    auto recvUrb = [&](int expectedSeq) {
        std::array<uint8_t, 48> h{};
        receive(sock, h.data(), h.size());
        const int seq = int(ntohl(load<uint32_t>(&h[4])));
        const int len = int(ntohl(load<uint32_t>(&h[24])));
        check(seq == expectedSeq, "URB sequence matches");
        Bytes payload(size_t(std::max(0, len)));
        if (len > 0) receive(sock, payload.data(), size_t(len));
        return payload;
    };

    // SET_CONTROL_LINE_STATE (DTR=1) to connect CDC.
    sendUrb(1, 0, 0, 0, {0x21, 0x22, 1, 0, 0, 0, 0, 0});
    (void)recvUrb(1);

    // Submit Bulk IN URB on ep 2 (0x82) and let Import go idle on condition_variable wait_for(20ms).
    sendUrb(2, 1, 2, 64);
    std::this_thread::sleep_for(35ms);

    // Push data from MCU side via Cdc::reply() and measure wakeup latency!
    Packet pkt;
    cdc->request(pkt); // advances sent = generation
    Packet replyPkt;
    replyPkt.put<uint16_t>(0); // consumed
    replyPkt.put<uint16_t>(4); // length
    replyPkt.put<uint64_t>(1'000'000ULL);
    replyPkt.append(View(reinterpret_cast<const uint8_t *>("PING"), 4));
    Cursor cur{replyPkt.bytes};
    std::array<uint64_t, 4> stamps{nowNs(), nowNs(), nowNs(), nowNs()};

    const auto t0 = Clock::now();
    cdc->reply(cur, 1, stamps);
    auto received = recvUrb(2);
    const auto elapsedMs = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
    check(received.size() == 4 && std::memcmp(received.data(), "PING", 4) == 0, "Bulk IN payload received");
    check(elapsedMs < 15.0, "Import::notify() woke Bulk IN promptly (" + to_string(elapsedMs) + " ms)");

    interrupt(sock);
    server.replace(2, {});
}
} // namespace

int main(int argc, char **argv) {
    try {
        require(argc >= 2, "Usage: sensors_unit_test <genicam.xml>");
        testImageRuleOfFiveAndConverterBounds();
        testSensorSettingsConflictsAndZeroLegacy();
        testTrafficNonUnderflow();
        testGenicamBalanceWhiteAndHotImaging(pathOf(argv[1]));
        testScanParseAndTimingIsolation();
        testImportEventWakeup();
        std::cout << "OK  sensors_unit_test (" << checks << " checks)\n";
        return 0;
    } catch (const std::exception &e) {
        std::cerr << "FAIL sensors_unit_test: " << e.what() << '\n';
        return 1;
    }
}
