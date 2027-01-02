#include "mcu/referee.hpp"
#include "core/assets.hpp"

using namespace sm;

namespace {
Bytes interaction(uint16_t command, uint16_t target, const Bytes &payload) {
    Bytes packet(payload.size() + 15);
    packet[0] = 0xa5;
    store(packet.data() + 1, uint16_t(payload.size() + 6));
    uint8_t check = 0xff;
    for (auto byte : View(packet).first(4)) {
        check ^= byte;
        for (int i = 0; i < 8; ++i) check = uint8_t((check >> 1) ^ ((check & 1) * 0x8c));
    }
    packet[4] = check;
    store(packet.data() + 5, uint16_t(0x301));
    store(packet.data() + 7, command);
    store(packet.data() + 9, uint16_t(3));
    store(packet.data() + 11, target);
    std::copy(payload.begin(), payload.end(), packet.begin() + 13);
    store(packet.data() + packet.size() - 2, crc16(View(packet).first(packet.size() - 2)));
    return packet;
}

Bytes graphic(uint8_t name, unsigned type, unsigned start, unsigned end) {
    Bytes payload(type == 7 ? 45 : 15);
    payload[0] = name;
    store(payload.data() + 3, 1u | type << 3 | start << 14 | end << 23);
    payload[7] = 2;
    if (type == 7) std::memcpy(payload.data() + 15, "HUD\0garbage", 11);
    return interaction(type == 7 ? 0x110 : 0x101, 0x103, payload);
}

void drawings() {
    const std::atomic<bool> capture{false};
    Referee peer({}, {{"type","uart"}, {"boardId","test"}, {"peripheral","USART1"}}, "lab_flat", 3, capture);
    auto feed = [&](const Bytes &bytes, uint64_t start) {
        Uarts outgoing;
        Frames frames;
        double origin[3]{};
        peer.receive({{"test.usart1", bytes, start * 1000}}, {});
        peer.update(start + 6000, {origin, 0, 60, peer.ports}, outgoing, frames);
    };
    feed(graphic(1, 7, 18, 11), 0);
    require(peer.customUi().at(0).at("text") == "HUD", "NUL did not terminate the text");
    feed(graphic(2, 7, 18, 11), 32000);
    require(peer.customUi().size() == 1, "Accepted a 32 ms frame");
    feed(graphic(3, 7, 18, 11), 66000);
    feed(graphic(4, 7, 18, 11), 99000);
    require(peer.customUi().size() == 3, "Rejected a 33 ms frame");
    feed(graphic(5, 4, 361, 1), 140000);
    feed(graphic(6, 4, 1, 361), 150000);
    feed(interaction(0x200, 4, Bytes{1}), 160000);
    feed(graphic(7, 4, 0, 360), 170000);
    auto ui = peer.customUi();
    require(ui.size() == 4 && ui.back().at("name") == 7, "Bad arc angles or lost draw quota");
    peer.sync({{"resetSequence", 1}});
    require(peer.customUi().empty(), "Previous match graphics retained");
    auto packet = graphic(8, 4, 15, 90);
    feed(packet, 180000);
    require(peer.customUi().size() == 1, "Match reset did not release the quota");
    feed(Bytes(packet.begin(), packet.begin() + 9), 220000);
    peer.resetInput();
    feed(Bytes(packet.begin() + 9, packet.end()), 230000);
    require(peer.customUi().empty(), "Board reset retained partial input or graphics");
}

void devices(const fs::path &root) {
    auto ecu = readJson(root / "local/ecu.json");
    Json motor = ecu.at("actuators").at(0);
    motor["params"] = {{"id", 3}, {"maxTorqueNm", 4}};
    Motor wheel(root, motor);
    Frame frame{wheel.bus, 0, 0x200};
    frame.data[4] = 0x20;
    wheel.sample(0, 0, {});
    wheel.receive(frame);
    wheel.resolve();
    require(std::abs(wheel.target) == 2, "Motor instance parameters ignored");
    Frames out;
    wheel.advance(1000, out);
    require(out.size() == 1 && out[0].id == 0x203, "Wrong DJI feedback ID");
    out.clear();
    // Default DJI feedback is 100 Hz (10000 us period), active-only.
    wheel.advance(10000, out);
    require(out.empty(), "Default DJI motor should wait 10 ms between periodic frames");
    wheel.advance(11000, out);
    require(out.size() == 1 && out[0].id == 0x203, "Default DJI motor must emit at 100 Hz");
    wheel.sample(0, 0, {.chassis = false});
    wheel.receive(frame);
    wheel.resolve();
    require(!wheel.powered && wheel.target == 0, "Unpowered motor supplied torque");
    auto binding = ecu.at("superCap");
    Driver cap(root, binding);
    require(!cap.converter(frame), "Capacitor accepted motor command");
    frame.id = 0x61;
    frame.data = {1, 0x17, 0x70};
    auto power = cap.converter(frame);
    require(power && power->first && power->second == 60, "Capacitor command decode");
    auto reply = cap.feedback(wheel.bus, 0, {24, 1, 20, -2});
    require(reply.id == 0x51 && reply.data[0] == 0x5d && reply.data[1] == 0xc0 && reply.data[6] == 0xf8,
            "Capacitor feedback encoding");
    // Birdfly supercap is strictly request-response (no periodic broadcast without 0x61).
    PowerBus powerBus(root, ecu);
    Supply ports{};
    Frames capOut;
    powerBus.prepare(ports, 0, capOut);
    powerBus.prepare(ports, 10000, capOut);
    require(capOut.empty(), "Request-response supercap emitted unsolicited feedback");
    Frame capCmd{"gimbal.can1", 10000, 0x61, false, 8, {1, 0x17, 0x70, 0, 0, 0, 0, 0}};
    powerBus.receive(capCmd);
    powerBus.prepare(ports, 11000, capOut);
    require(capOut.size() == 1 && capOut[0].id == 0x51, "Supercap did not reply to 0x61 command");
    capOut.clear();
    powerBus.prepare(ports, 12000, capOut);
    require(capOut.empty(), "Supercap emitted extra frame without another command");

    // Capacitor timeout boundary: at age == timeoutMs, converter must disable cleanly
    // in both energy exchange and telemetry (no off-by-one discrepancy).
    {
        const int capTimeoutMs = Driver(root, ecu.at("superCap")).spec().at("timeoutMs").get<int>();
        require(capTimeoutMs > 1, "Invalid superCap timeoutMs");
        PowerBus timeoutBus(root, ecu);
        Supply p{};
        Frames f;
        std::vector<Motor> noMotors;
        Tuning tuning{};
        timeoutBus.prepare(p, 0, f);
        Frame en{"gimbal.can1", 0, 0x61, false, 8, {1, 0x17, 0x70, 0, 0, 0, 0, 0}};
        timeoutBus.receive(en);
        Json descBefore = Json::object();
        timeoutBus.describe(descBefore, tuning, p);
        require(descBefore.at("capacitor").at("converterEnabled") == true &&
                descBefore.at("capacitor").at("targetPowerW") == 60.0,
                "Capacitor should be enabled right after command");
        for (int ms = 0; ms < capTimeoutMs - 1; ++ms) {
            f.clear();
            timeoutBus.prepare(p, uint64_t(ms) * 1000, f);
            timeoutBus.solve(tuning, p, noMotors);
        }
        Json descBeforeTimeout = Json::object();
        timeoutBus.describe(descBeforeTimeout, tuning, p);
        require(descBeforeTimeout.at("capacitor").at("converterEnabled") == true,
                "Capacitor must remain active at age == timeoutMs - 1");
        timeoutBus.prepare(p, uint64_t(capTimeoutMs - 1) * 1000, f);
        timeoutBus.solve(tuning, p, noMotors);
        Json descAtBoundary = Json::object();
        timeoutBus.describe(descAtBoundary, tuning, p);
        require(descAtBoundary.at("capacitor").at("converterEnabled") == false &&
                descAtBoundary.at("capacitor").at("targetPowerW") == 0.0,
                "Capacitor converter must turn off at age == timeoutMs");
    }

    // 65535 W real numeric power cap: clamp [1, 65535] W and execute real overpower settlement
    // (NEVER treat >= 65535 W as unlimited/bypass).
    {
        Json noCapEcu = ecu;
        noCapEcu.erase("superCap");
        PowerBus capBus(root, noCapEcu);
        Supply p{};
        p.limit = 999999.0;
        p.trip = true;
        Frames f;
        capBus.prepare(p, 0, f);
        require(capBus.limit == Supply::maxPowerLimitW && p.limit == Supply::maxPowerLimitW,
                "Power limit above 65535 W must clamp to 65535 W");
        Json desc = Json::object();
        capBus.describe(desc, Tuning{}, p);
        require(desc.at("energy").at("limitEnabled") == true &&
                desc.at("energy").at("limitW") == Supply::maxPowerLimitW,
                "65535 W must report real numeric limitEnabled=true");
        // Drive high chassis load exceeding 65535 W over one 100 ms settlement window to verify
        // real buffer drain and overpower circuit-breaker trip.
        std::vector<Motor> heavy;
        Json big = ecu.at("actuators").at(0);
        big["params"] = {{"id", 1}, {"maxTorqueNm", 5000.0}};
        heavy.emplace_back(root, big);
        heavy[0].supply = "chassis";
        heavy[0].maxCurrent = 5000.0;
        heavy[0].torqueConstant = 1.0;
        heavy[0].resistance = 0.01; // I = 4000 A -> I^2 * R = 160 kW > 65.535 kW
        heavy[0].speed = 0.0;
        heavy[0].target = 4000.0;
        heavy[0].powered = true;
        Tuning tuning{};
        tuning.resistance = 0.0;
        double startBuf = capBus.buffer;
        for (int ms = 0; ms < 100; ++ms) {
            capBus.prepare(p, uint64_t(ms) * 1000, f);
            capBus.solve(tuning, p, heavy);
        }
        require(capBus.buffer < startBuf && capBus.cut > 0,
                "Exceeding 65535 W must drain real chassis energy buffer and trip breaker");

        // Verify Referee downlink clamps chassisPowerLimitWatts to [1, 65535] W
        // and keeps overpower trip armed at 65535 W in match play.
        const std::atomic<bool> capture{false};
        Referee ref({}, {{"type","uart"}, {"boardId","test"}, {"peripheral","USART1"}}, "rmuc2027_7v7", 3, capture);
        ref.sync({{"stage", 4}, {"robots", {{{"robotId", 3}, {"chassisPowerLimitWatts", 65535}}}}});
        require(ref.ports.limit == 65535.0 && ref.ports.trip, "Referee must preserve 65535 W cap with trip enabled");
        ref.sync({{"stage", 4}, {"robots", {{{"robotId", 3}, {"chassisPowerLimitWatts", 200000}}}}});
        require(ref.ports.limit == 65535.0 && ref.ports.trip, "Referee must clamp >65535 W to 65535 W");
        ref.sync({{"stage", 4}, {"robots", {{{"robotId", 3}, {"chassisPowerLimitWatts", 0.25}}}}});
        require(ref.ports.limit == 1.0, "Referee must clamp <1 W to 1 W");
    }
    binding["params"] = {{"id", 42}};
    bool rejected = false;
    try { Driver invalid(root, binding); } catch (const std::invalid_argument &) { rejected = true; }
    require(rejected, "Capacitor exported a CAN ID");
    Driver linkage(root, ecu.at("transmissions").at(0));
    double angles[2]{0.1, 0.05}, rows[6], moved[6];
    linkage.sample(angles, rows);
    for (int i = 0; i < 2; ++i) {
        angles[i] += 1e-7;
        linkage.sample(angles, moved);
        angles[i] -= 1e-7;
        for (int j : {0, 3}) require(std::abs((moved[j]-rows[j])*1e7 - rows[j+1+i]) < 1e-5, "Invalid Jacobian");
    }
}

void feedbackPolicies(const fs::path &root) {
    auto ecu = readJson(root / "local/ecu.json");
    auto findActuator = [&](const string &name) -> Json {
        for (const auto &a : ecu.at("actuators")) if (field(a, "name") == name) return a;
        throw std::runtime_error("Missing actuator " + name);
    };

    // 1. Tunnel sentry chassis M3508 overridden to 500 Hz (2000 us).
    {
        Motor m(root, findActuator("wheel_fl"));
        m.sample(0, 0, {});
        Frames out;
        m.advance(10000, out);
        require(out.size() == 5 && out[0].id == 0x201, "Expected 500 Hz DJI chassis feedback");
    }

    // 2. DM motor (dm_j4310) is request-response only and rejects feedbackPeriodUs.
    {
        Json dmSpec = findActuator("yaw1");
        Motor dm(root, dmSpec);
        dm.sample(0, 0, {});
        Frames out;
        dm.advance(5000, out);
        require(out.empty(), "DM motor emitted unsolicited feedback");
        Frame enable{dm.bus, 5100, 17, false, 8, {0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfc}};
        dm.receive(enable);
        dm.advance(6000, out);
        require(out.size() == 1 && out[0].id == 16 && (out[0].data[0] >> 4) == 1, "DM motor did not reply to enable");
        out.clear();
        dm.advance(7000, out);
        require(out.empty(), "DM motor emitted extra frame without command");
        dmSpec["feedbackPeriodUs"] = 1000;
        bool rejected = false;
        try { Motor bad(root, dmSpec); } catch (const std::invalid_argument &) { rejected = true; }
        require(rejected, "Reply-only DM motor accepted feedbackPeriodUs");
    }

    // 3. RMD-L-7025 (yaw2) is request-response only and replies 1:1 to 0x94 and 0xA1 even in same tick.
    {
        Motor rmd(root, findActuator("yaw2"));
        rmd.sample(0, 0, {});
        Frames out;
        rmd.advance(5000, out);
        require(out.empty(), "RMD motor emitted unsolicited feedback");
        Frame q94{rmd.bus, 5100, 0x141, false, 8, {0x94, 0, 0, 0, 0, 0, 0, 0}};
        Frame qa1{rmd.bus, 5200, 0x141, false, 8, {0xa1, 0, 0, 0, 0x64, 0x00, 0, 0}};
        rmd.receive(q94);
        rmd.receive(qa1);
        rmd.advance(6000, out);
        require(out.size() == 2 && out[0].id == 0x241 && out[0].data[0] == 0x94 &&
                out[1].id == 0x241 && out[1].data[0] == 0xa1, "RMD motor did not preserve 1:1 opcode replies");
    }

    // 4. EL05 (feeder) is request-response only.
    {
        Motor el(root, findActuator("feeder"));
        el.sample(0, 0, {});
        Frames out;
        el.advance(5000, out);
        require(out.empty(), "EL05 motor emitted unsolicited feedback");
        Frame en{el.bus, 5100, (3u << 24) | (34u << 8) | 18u, true, 8, {}};
        el.receive(en);
        el.advance(6000, out);
        require(out.size() == 1 && out[0].extended && ((out[0].id >> 24) & 0x1f) == 2 && ((out[0].id >> 22) & 3) == 2,
                "EL05 did not reply to enable command");
    }

    // 5. VESC default asset pack emits 0 frames; sentry override emits Status 1, 4, 5 at 100 Hz.
    {
        Json vescDefault = findActuator("flywheel_left");
        vescDefault["params"] = {{"id", 33}};
        Motor silentVesc(root, vescDefault);
        silentVesc.sample(0, 0, {});
        Frames out;
        silentVesc.advance(100000, out);
        require(out.empty(), "Default VESC must not emit feedback frames");

        Motor activeVesc(root, findActuator("flywheel_left"));
        activeVesc.sample(0.5, 10.0, {});
        activeVesc.advance(10000, out, 24.5);
        require(out.size() == 3, "VESC 1/4/5 @ 100 Hz must emit 3 frames per 10 ms");
        std::set<uint32_t> statuses;
        for (const auto &f : out) {
            require(f.extended && (f.id & 0xff) == 33 && f.size == 8, "Invalid VESC status frame");
            statuses.insert(f.id >> 8);
            if ((f.id >> 8) == 27) {
                int16_t v10 = int16_t((f.data[4] << 8) | f.data[5]);
                require(v10 == 245, "VESC Status 5 voltage_in mismatch");
            }
        }
        require(statuses == (std::set<uint32_t>{9, 16, 27}), "Expected VESC status 1 (9), 4 (16), and 5 (27)");
    }
}

void relay(const fs::path &root) {
    Driver driver(root, readJson(root / "local/ecu.json").at("referee"));
    Frames frames;
    const auto packet = graphic(1, 7, 28, 3);
    driver.onRefereeTx(packet, "main.fdcan1", 1000, frames);
    require(frames.size() == 8 && frames.back().size == 4, "Unexpected relay fragmentation");
    Bytes result;
    for (auto &frame : frames) {
        require(frame.id == 0 && driver.onCanRx(frame).empty(), "Relay must ignore its own output");
        frame.id = 1;
        auto bytes = driver.onCanRx(frame);
        result.insert(result.end(), bytes.begin(), bytes.end());
    }
    require(result == packet, "Relay payload changed");
}
} // namespace

int main(int argc, char **argv) try {
    require(argc == 2, "Expected robot asset root");
    fs::path robots = argv[1];
    drawings();
    devices(robots / "wheel_leg");
    feedbackPolicies(robots / "tunnel_sentry");
    relay(robots / "tunnel_sentry");
    std::cout << "OK  referee 0x0301, QuickJS motor, birdfly, transmission and relay\n";
    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
