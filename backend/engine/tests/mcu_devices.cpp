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
    relay(robots / "tunnel_sentry");
    std::cout << "OK  referee 0x0301, QuickJS motor, birdfly, transmission and relay\n";
    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
