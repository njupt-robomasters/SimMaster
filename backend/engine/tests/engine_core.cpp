#include "arena_coordinate_frame.hpp"
#include "camera_link.hpp"
#include "cli/cli.hpp"
#include "cli/launch.hpp"
#include "core/log.hpp"
#include "core/socket.hpp"
#include "core/system.hpp"
#include "mcu/drive.hpp"
#include "openocd/emberprobe.hpp"
#include "openocd/probe.hpp"
#include "physics/pose.hpp"
#include "physics/world.hpp"
#include "precision_timer.hpp"
#include "server/origin.hpp"
#include "sha1.hpp"
#include <atomic>
#include <cmath>
#include <iostream>
#include <sstream>
#include <thread>
#ifdef _WIN32
#include <windows.h>
#endif

using namespace sm;

namespace {
struct TempDir {
    fs::path path;
    explicit TempDir(const string &tag) {
        path = fs::temp_directory_path() / ("simmaster-core-test-" + tag + "-" + randomToken().substr(0, 12));
        fs::create_directories(path);
    }
    ~TempDir() {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

void testArenaCoordinateFrame() {
    const auto f7 = sm::coords::getArenaCoordinateFrame("rmuc2027_7v7");
    require(f7.originMode == sm::coords::ArenaOriginMode::RedBottomLeft &&
            f7.bounds.minX == 0.f && f7.bounds.maxX == 28.f && f7.bounds.minY == 0.f && f7.bounds.maxY == 15.f,
            "7V7 ArenaCoordinateFrame mismatch");
    const auto f3 = sm::coords::getArenaCoordinateFrame("rmul2027_3v3");
    require(f3.originMode == sm::coords::ArenaOriginMode::RedBottomLeft &&
            f3.bounds.maxX == 12.f && f3.bounds.maxY == 8.f,
            "3V3 ArenaCoordinateFrame mismatch");
    const auto f1 = sm::coords::getArenaCoordinateFrame("rmul2027_1v1");
    require(f1.originMode == sm::coords::ArenaOriginMode::RedBottomLeft &&
            f1.bounds.maxX == 5.f && f1.bounds.maxY == 5.f,
            "1V1 ArenaCoordinateFrame mismatch");
    const auto lab = sm::coords::getArenaCoordinateFrame("lab_flat");
    require(lab.originMode == sm::coords::ArenaOriginMode::Center &&
            lab.bounds.minX == -16.f && lab.bounds.maxX == 16.f,
            "lab_flat ArenaCoordinateFrame mismatch");
    require(std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(sm::coords::kPi * 0.5) - 0.0) < 1e-6 &&
            std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(0.0) - 90.0) < 1e-6 &&
            std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(-sm::coords::kPi * 0.5) - 180.0) < 1e-6 &&
            std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(sm::coords::kPi) - 270.0) < 1e-6,
            "0x0203 unified heading mismatch");
    const auto pos = sm::coords::worldPosToReferee0x0203(2.389, 7.5);
    require(std::abs(pos[0] - 2.389f) < 1e-5f && std::abs(pos[1] - 7.5f) < 1e-5f,
            "0x0203 world passthrough mismatch");
}

void testPrecisionTimer() {
    auto t0 = std::chrono::steady_clock::now();
    sm::waitUntil(t0 + 15ms);
    auto elapsedMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    require(elapsedMs >= 13.0 && elapsedMs < 1000.0, "precision_timer 15ms sleep out of range: " + to_string(elapsedMs));

    auto t1 = std::chrono::steady_clock::now();
    sm::waitUntil(t1 + 2ms, 200us);
    auto shortMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t1).count();
    require(shortMs >= 1.5 && shortMs < 500.0, "precision_timer 2ms sleep out of range");
}

void testCameraSnapshotBoundedRetry() {
    sm::CameraSnapshot<sm::CameraControl> snap;
    sm::CameraControl ctrl{1440, 1080, 120, 0, 2000.f, 0.f};
    snap.publish(ctrl);
    auto ok = snap.tryRead();
    require(ok.has_value() && ok->width == 1440 && ok->fps == 120, "CameraSnapshot valid read failed");
    require(snap.read().height == 1080, "CameraSnapshot read() mismatch");

    // Simulate a crashed writer leaving version stuck odd.
    snap.version.store(1, std::memory_order_release);
    auto stuck = snap.tryRead(32);
    require(!stuck.has_value(), "CameraSnapshot must return nullopt when writer stuck odd");
    require(snap.read().width == 0, "CameraSnapshot read() must not spin forever on stuck odd version");
}

void testSha1AndReadFile() {
    auto sha1Hex = [](string_view s) {
        auto digest = sha1(View(reinterpret_cast<const uint8_t *>(s.data()), s.size()));
        return hexBytes(string_view(reinterpret_cast<const char *>(digest.data()), digest.size()));
    };
    // RFC 6455 WebSocket Sec-WebSocket-Accept SHA-1 digest vector.
    require(sha1Hex("dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11") ==
            "b37a4f2cc0624f1690f64606cf385945b2bec4ea", "RFC 6455 SHA-1 vector mismatch");
    require(sha1Hex("") == "da39a3ee5e6b4b0d3255bfef95601890afd80709", "SHA-1 empty vector mismatch");
    require(sha1Hex("abc") == "a9993e364706816aba3e25717850c26c9cd0d89d", "SHA-1 abc vector mismatch");

    // readFile() on a directory must fail cleanly without std::bad_alloc.
    TempDir dir("readfile");
    bool threw = false;
    try { (void)readFile(dir.path); }
    catch (const std::runtime_error &) { threw = true; }
    require(threw, "readFile(directory) must throw runtime_error");
}

void testPoseShmAcquireRelease(const fs::path &assetsRoot, const fs::path &cacheRoot) {
    auto ecu = readJson(assetsRoot / "robots/wheel_leg/local/ecu.json");
    World world(assetsRoot, cacheRoot, "lab_flat", "wheel_leg", 3, ecu, Json::object());
    PosePublisher pub(world);
    pub.publish(world, 1000);
    PosePublisher::Slot sample{};
    uint64_t seq = 0;
    require(PosePublisher::readLatest(pub.raw(), sample, seq), "PosePublisher readLatest failed");
    require(seq == 1 && sample.us == 1000 && sample.robot == 3, "PosePublisher metadata mismatch");

    // Concurrent stress test verifying zero torn snapshots across all joints.
    int freeJoint = mj_name2id(world.model.get(), mjOBJ_JOINT, "r0_root_free");
    require(freeJoint >= 0, "Missing r0_root_free");
    int qp = world.model->jnt_qposadr[freeJoint];
    PosePublisher stressPub(world);
    std::atomic<bool> stop{false};
    std::atomic<unsigned> reads{0};
    std::jthread writer([&] {
        for (uint64_t tick = 1; tick <= 200000 && (!stop.load(std::memory_order_relaxed) || tick <= 2000); ++tick) {
            world.data->qpos[qp + 0] = double(tick);
            world.data->qpos[qp + 1] = double(tick) * 2.0;
            world.data->qpos[qp + 2] = double(tick) * 3.0;
            stressPub.publish(world, tick * 1000);
            if (tick >= 2000 && reads.load(std::memory_order_relaxed) >= 50) break;
        }
        stop.store(true, std::memory_order_release);
    });
    for (;;) {
        PosePublisher::Slot s{};
        uint64_t sSeq = 0;
        if (PosePublisher::readLatest(stressPub.raw(), s, sSeq)) {
            require(s.us >= 1000 && s.us % 1000 == 0, "PoseSample timestamp torn");
            float expected = float(s.us / 1000);
            require(s.position[0] == expected && s.position[1] == expected * 2.f && s.position[2] == expected * 3.f,
                    "PoseSample position torn across sequence");
            reads.fetch_add(1, std::memory_order_relaxed);
        }
        if (stop.load(std::memory_order_acquire)) {
            if (reads.load(std::memory_order_relaxed) > 0) break;
            PosePublisher::Slot finalSlot{};
            uint64_t finalSeq = 0;
            require(PosePublisher::readLatest(stressPub.raw(), finalSlot, finalSeq),
                    "PosePublisher final readLatest failed");
            float expected = float(finalSlot.us / 1000);
            require(finalSlot.position[0] == expected && finalSlot.position[1] == expected * 2.f && finalSlot.position[2] == expected * 3.f,
                    "PoseSample final position torn");
            reads.fetch_add(1, std::memory_order_relaxed);
            break;
        }
    }
    writer.join();
    require(reads.load() > 0, "PosePublisher stress test performed no reads");
}

void testWorldResetAndSyncRemoteAndFeeder(const fs::path &assetsRoot, const fs::path &cacheRoot) {
    auto ecu = readJson(assetsRoot / "robots/wheel_leg/local/ecu.json");
    World world(assetsRoot, cacheRoot, "lab_flat", "wheel_leg", 3, ecu, Json::object());

    // Simulate rapid motion so BoardSensor caches high velocity.
    int freeJoint = mj_name2id(world.model.get(), mjOBJ_JOINT, "r0_root_free");
    require(freeJoint >= 0, "Missing r0_root_free");
    int qv = world.model->jnt_dofadr[freeJoint];
    world.data->qvel[qv + 0] = 8.0;
    world.data->qvel[qv + 1] = -6.0;
    mj_kinematics(world.model.get(), world.data.get());
    mj_comPos(world.model.get(), world.data.get());
    mj_comVel(world.model.get(), world.data.get());
    world.sample();
    world.torque.assign(world.torque.size(), 9.5);

    // Reset must clear BoardSensor history (no ±6G artificial acceleration impulse on next sample) and torque.
    world.reset(Json::object(), false);
    for (double t : world.torque) require(t == 0.0, "World::reset did not clear actuator torque");
    world.sample();
    for (const auto &imu : world.samples) {
        double mag = std::sqrt(imu.force[0] * imu.force[0] + imu.force[1] * imu.force[1] + imu.force[2] * imu.force[2]);
        require(std::isfinite(mag) && std::abs(mag - 9.81) < 2.0,
                "World::reset left stale BoardSensor velocity causing accel spike: " + to_string(mag));
    }

    // World::syncRemote must ignore NaN/Inf poses cleanly without poisoning mocap_pos/quat.
    Json remotePayload = {
        {"robots", {
            {{"robotId", 103}, {"position", {{"x", std::numeric_limits<double>::quiet_NaN()}, {"y", 0.0}, {"z", 0.5}}}},
            {{"robotId", 104}, {"position", {{"x", 3.0}, {"y", 1.0}, {"z", 0.3}}},
             {"orientation", {{"x", std::numeric_limits<double>::infinity()}, {"y", 0.0}, {"z", 0.0}, {"w", 1.0}}}},
        }}
    };
    world.syncRemote(remotePayload);
    require(world.activeRemote == 1, "syncRemote must skip non-finite position and keep valid robot");
    for (int i = 0; i < world.model->nmocap * 3; ++i) require(std::isfinite(world.data->mocap_pos[i]), "Non-finite mocap_pos");
    for (int i = 0; i < world.model->nmocap * 4; ++i) require(std::isfinite(world.data->mocap_quat[i]), "Non-finite mocap_quat");

    // Drive::fire() reverse feeder must not accumulate negative backlog!
    // Spin flywheels via VESC CAN set-current and feeder via DJI M3508 CAN 0x200.
    Drive drive(assetsRoot / "robots/wheel_leg", ecu, world);
    Supply supply{};
    supply.shooter = true;
    auto sendVescCurrent = [&](uint32_t id, int32_t mA, uint64_t tUs) {
        Frame f{"gimbal.can2", tUs, (1u << 8) | id, true, 4, {}};
        f.data[0] = uint8_t((mA >> 24) & 0xff);
        f.data[1] = uint8_t((mA >> 16) & 0xff);
        f.data[2] = uint8_t((mA >> 8) & 0xff);
        f.data[3] = uint8_t(mA & 0xff);
        return f;
    };
    auto sendFeederCurrent = [&](int16_t raw, uint64_t tUs) {
        Frame f{"gimbal.can2", tUs, 0x200, false, 8, {}};
        f.data[0] = uint8_t((raw >> 8) & 0xff);
        f.data[1] = uint8_t(raw & 0xff);
        return f;
    };
    // Spin flywheels up and drive feeder backward for 1000 ms (1000 ticks).
    Json events = Json::array();
    uint64_t tUs = 0;
    for (int i = 0; i < 1000; ++i) {
        tUs += 1000;
        Frames out, in;
        drive.prepare(world, supply, tUs, out);
        in.push_back(sendVescCurrent(48, 30000, tUs));
        in.push_back(sendVescCurrent(49, -30000, tUs));
        in.push_back(sendFeederCurrent(-10000, tUs));
        drive.apply(world, in);
        drive.fire(world, events);
    }
    require(events.empty() && drive.shots == 0, "Reverse feeder must not fire");
    // Now reverse feeder forward: must fire promptly (NOT delayed by 1000 ticks of negative backlog!).
    int ticksToFirstShot = 0;
    for (int i = 1; i <= 350 && drive.shots == 0; ++i) {
        tUs += 1000;
        Frames out, in;
        drive.prepare(world, supply, tUs, out);
        in.push_back(sendVescCurrent(48, 30000, tUs));
        in.push_back(sendVescCurrent(49, -30000, tUs));
        in.push_back(sendFeederCurrent(10000, tUs));
        drive.apply(world, in);
        drive.fire(world, events);
        if (drive.shots > 0) ticksToFirstShot = i;
    }
    require(drive.shots >= 1 && ticksToFirstShot > 0 && ticksToFirstShot <= 350,
            "Feeder stayed jammed after 1 s reverse spin (ticks=" + to_string(ticksToFirstShot) + ")");
}

void testOriginAndLogAndCli() {
    Options opts({"--dry-run"});
    require(trustedOrigin("http://127.0.0.1:18740", opts), "Loopback origin valid");
    require(!trustedOrigin("http://127.0.0.1:0", opts), "Port 0 origin must be rejected");
    require(!trustedOrigin("http://127.0.0.1:00080", opts), "Leading-zero port origin must be rejected");
    require(!trustedOrigin("http://127.0.0.1:65536", opts), "Port >65535 origin must be rejected");

    // Log rotation, policy validation, and newline sanitization.
    {
        TempDir dir("log");
        Log log(dir.path);
        log.write("TEST", "line1\r\ninjected", false);
        bool badLevelRejected = false;
        try { log.policy({{"level", "Verbose"}}); }
        catch (const std::invalid_argument &) { badLevelRejected = true; }
        require(badLevelRejected, "Log::policy must reject unknown log level");
        log.policy({{"level", "Info"}, {"maxTotalBytes", 1024 * 1024}, {"retentionDays", 7}});
        auto bundle = log.bundle();
        auto text = bundle.at("engineLogText").get<string>();
        require(text.find("line1 injected") != string::npos || text.find("line1  injected") != string::npos,
                "Log must sanitize CR/LF in messages: " + text);
    }

    // CLI isLaunchUri case-insensitivity & --session-token-stdin & conflict checks.
    require(cli::isLaunchUri("simmaster-engine://launch"), "Canonical launch URI");
    require(cli::isLaunchUri("SIMMASTER-ENGINE://LAUNCH"), "Uppercase launch URI");
    require(cli::isLaunchUri("SimMaster-Engine://Launch/"), "Mixed-case launch URI with slash");
    require(!cli::isLaunchUri("simmaster-engine://launch/extra"), "Invalid launch URI path");

    const string validToken(64, 'a');
    {
        std::istringstream in(validToken + "\r\n");
        Options stdinOpts({"--session-token-stdin", "--port", "0", "--dry-run"}, in);
        require(stdinOpts.embedded && stdinOpts.token == validToken && stdinOpts.port == 0 && stdinOpts.keepAlive,
                "--session-token-stdin failed to parse token with CRLF");
    }
    auto expectReject = [&](const Strings &args, const string &stdinData, string_view expectedSubstr = {}) {
        std::istringstream in(stdinData);
        try {
            Options o(args, in);
            (void)o;
        } catch (const std::exception &e) {
            if (!expectedSubstr.empty()) {
                require(string_view(e.what()).find(expectedSubstr) != string_view::npos,
                        string("Unexpected error: ") + e.what());
            }
            return;
        }
        throw std::runtime_error("Expected CLI options rejection for: " + args.front());
    };
    expectReject({"--session-token", validToken, "--session-token-stdin"}, validToken + "\n");
    expectReject({"--session-token", validToken, "--port", "12345"}, "");
    expectReject({"--session-token-stdin", "--port", "12345"}, validToken + "\n");
    expectReject({"--session-token-stdin"}, "short\n");
    expectReject({"--session-token-stdin"}, "");
    expectReject({"--port", "bad"}, "", "0（随机）");
}

void testOpenocdIsolationSandboxAndDualGdb(const fs::path &boardsDir) {
    // 1. EmberProbe describe isolation.
    std::ostringstream out;
    require(emberprobe::describe("puts EP_PROFILE_BEGIN", 12345, out), "EmberProbe describe did not trigger");
    require(out.str().find("EP_PROFILE_BEGIN\n") == 0 && out.str().find("EP_PROFILE_END\n") != string::npos,
            "EmberProbe profile output malformed");
    require(!emberprobe::describe("adapter list", 12345, out), "Non-EP command must not match describe()");

    // 2. Path sandbox for dump_image & network firmware commands.
    TempDir dir("openocd");
    auto goodDump = resolveDumpPath(dir.path, "ram.bin", true);
    require(goodDump.parent_path().filename() == "dumps", "Relative dump_image must resolve inside dumps/");
    bool blockedTraversal = false;
    try { (void)resolveDumpPath(dir.path, "../escape.bin", true); }
    catch (const std::exception &) { blockedTraversal = true; }
    require(blockedTraversal, "dump_image must block ../ path traversal");
    bool blockedAbsOutside = false;
    try { (void)resolveDumpPath(dir.path, utf8(dir.path / "outside.bin"), true); }
    catch (const std::exception &) { blockedAbsOutside = true; }
    require(blockedAbsOutside, "dump_image must block absolute path outside dumps/");

    auto nonElf = dir.path / "secret.txt";
    writeFile(nonElf, "not-an-elf");
    bool blockedNonElf = false;
    try { (void)resolveImagePath(dir.path, utf8(nonElf), true); }
    catch (const std::exception &) { blockedNonElf = true; }
    require(blockedNonElf, "Network program/verify_image must reject non-.elf files");
    auto realElf = dir.path / "app.elf";
    writeFile(realElf, "\x7f" "ELF");
    require(resolveImagePath(dir.path, utf8(realElf), true) == fs::absolute(realElf), "Valid .elf rejected");

    // 3. Live loopback mock SWD + mock GDB server:
    //    - Standard OpenOCD Tcl client gets "Error: ..." (not "EP_ERR:")
    //    - EmberProbe _ep_rc envelope still gets "EP_ERR:..." / "EP_OK:..."
    //    - Second concurrent GDB client is rejected WITHOUT sending opcode 12 (stop_gdb) to kill client A!
    Listener swdListener(io()), gdbStubListener(io());
    listen(swdListener);
    listen(gdbStubListener);
    const uint16_t swdPort = swdListener.local_endpoint().port();
    const uint16_t gdbStubPort = gdbStubListener.local_endpoint().port();

    std::atomic<int> startGdbCalls{0}, stopGdbCalls{0};
    std::atomic<bool> mockStop{false};

    std::jthread mockSwd([&] {
        try {
            Socket peer(io());
            while (!mockStop.load()) {
                asio::error_code ec;
                swdListener.accept(peer, ec);
                if (!ec) break;
                std::this_thread::sleep_for(2ms);
            }
            if (mockStop.load()) return;
            timeouts(peer, 2000);
            while (!mockStop.load()) {
                uint8_t op = 0;
                asio::error_code ec;
                size_t n = asio::read(peer, asio::buffer(&op, 1), ec);
                if (ec || n != 1) break;
                Packet reply;
                reply.put<uint8_t>(0);
                if (op == 14) {
                    reply.text(readFile(boardsDir / "board-stm32f407.json"));
                } else if (op == 3) {
                    reply.text("f407");
                    reply.put<uint8_t>(1); // halted
                    reply.put<uint64_t>(0);
                    reply.put<uint32_t>(0x08000100);
                } else if (op == 4) {
                    ++startGdbCalls;
                    reply.put<int32_t>(int32_t(gdbStubPort));
                } else if (op == 12) {
                    ++stopGdbCalls;
                }
                send(peer, string_view(reinterpret_cast<const char *>(reply.bytes.data()), reply.bytes.size()));
            }
        } catch (...) {}
    });

    auto makeRsp = [](string_view payload) {
        uint8_t sum = 0;
        for (char c : payload) sum += uint8_t(c);
        return "$" + string(payload) + "#" + hex(sum, 2);
    };

    std::jthread mockGdbStub([&] {
        try {
            Socket stub(io());
            while (!mockStop.load()) {
                asio::error_code ec;
                gdbStubListener.accept(stub, ec);
                if (!ec) break;
                std::this_thread::sleep_for(2ms);
            }
            if (mockStop.load()) return;
            timeouts(stub, 2000);
            std::array<char, 256> buf{};
            while (!mockStop.load()) {
                asio::error_code ec;
                size_t n = stub.read_some(asio::buffer(buf), ec);
                if (ec || !n) break;
                string_view incoming(buf.data(), n);
                if (incoming.find("qSupported") != string_view::npos) {
                    send(stub, "+" + makeRsp("PacketSize=1000"));
                }
            }
        } catch (...) {}
    });

    Probe probe(swdPort, boardsDir);
    Shell shell(probe, dir.path);

    // Verify Tcl error format isolation over a real loopback socket pair.
    {
        Listener tclListen(io());
        listen(tclListen);
        Socket client = connectTo(tclListen.local_endpoint().port());
        timeouts(client, 2000);
        Socket server(io());
        while (true) {
            asio::error_code ec;
            tclListen.accept(server, ec);
            if (!ec) break;
            std::this_thread::sleep_for(1ms);
        }
        std::jthread tclThread([&] {
            try { tclSession(server, shell); } catch (...) {}
        });
        auto askTcl = [&](const string &cmd) {
            send(client, cmd + '\x1a');
            string outStr;
            char ch = 0;
            while (true) {
                receive(client, &ch, 1);
                if (ch == 0x1a) break;
                outStr.push_back(ch);
            }
            return outStr;
        };
        auto stdErr = askTcl("bogus_standard_cmd");
        require(stdErr.starts_with("Error: "), "Standard Tcl client must receive 'Error: ', got: " + stdErr);
        auto epErr = askTcl("set _ep_rc [catch {bogus_ep_cmd} _ep_msg]; if {$_ep_rc} {set _ep_out \"EP_ERR:${_ep_msg}\"} else {set _ep_out \"EP_OK:${_ep_msg}\"}; return -code exit $_ep_out");
        require(epErr.starts_with("EP_ERR:"), "EmberProbe envelope must receive 'EP_ERR:', got: " + epErr);
        auto epOk = askTcl("set _ep_rc [catch {poll} _ep_msg]; if {$_ep_rc} {set _ep_out \"EP_ERR:${_ep_msg}\"} else {set _ep_out \"EP_OK:${_ep_msg}\"}; return -code exit $_ep_out");
        require(epOk == "EP_OK:halted", "EmberProbe poll mismatch: " + epOk);
        interrupt(client);
        tclThread.join();
    }

    // Verify dual-GDB non-kick: Client A attaches, Client B tries concurrently -> rejected without opcode 12!
    {
        Listener gdbListen(io());
        listen(gdbListen);
        uint16_t port = gdbListen.local_endpoint().port();
        Socket clientA = connectTo(port);
        timeouts(clientA, 2000);
        Socket serverA(io());
        while (true) {
            asio::error_code ec;
            gdbListen.accept(serverA, ec);
            if (!ec) break;
            std::this_thread::sleep_for(1ms);
        }
        std::jthread threadA([&] {
            try { gdbSession(serverA, shell); } catch (...) {}
        });

        // Verify corrupted RSP checksum gets NACKed with '-' cleanly without desyncing the session.
        send(clientA, "$qSupported#00");
        char nack = 0;
        receive(clientA, &nack, 1);
        require(nack == '-', "Corrupted RSP checksum must receive '-' NACK");

        // Perform valid qSupported handshake on Client A to prove Client A owns the session.
        send(clientA, makeRsp("qSupported"));
        string respA;
        char ch = 0;
        while (respA.find('#') == string::npos || respA.size() < respA.find('#') + 3) {
            receive(clientA, &ch, 1);
            respA.push_back(ch);
        }
        require(respA.find("qXfer:memory-map:read+") != string::npos, "GDB Client A handshake failed: " + respA);
        send(clientA, "+");
        require(startGdbCalls.load() == 1 && stopGdbCalls.load() == 0, "Client A should have started GDB once");

        // Now connect Client B while Client A is still active!
        Socket clientB = connectTo(port);
        Socket serverB(io());
        while (true) {
            asio::error_code ec;
            gdbListen.accept(serverB, ec);
            if (!ec) break;
            std::this_thread::sleep_for(1ms);
        }
        gdbSession(serverB, shell); // Must return immediately without kicking Client A!
        require(startGdbCalls.load() == 1 && stopGdbCalls.load() == 0,
                "Second GDB client must NOT call startGdb or stop_gdb(12) while first session is active!");

        // Disconnect Client A and verify clean single stop_gdb(12).
        interrupt(clientA);
        threadA.join();
        require(stopGdbCalls.load() == 1, "Closing Client A must call stop_gdb(12) exactly once");
    }

    mockStop.store(true);
}
} // namespace

int main(int argc, char **argv) try {
    require(argc == 4, "Usage: engine_core_test <assets_dir> <boards_dir> <mujoco_sdk>");
    fs::path assetsDir = argv[1];
    fs::path boardsDir = argv[2];
    fs::path mujocoSdk = argv[3];
#ifdef _WIN32
    const auto exeDir = executableDir();
    const std::array<fs::path, 3> candidates{
        exeDir / "mujoco.dll",
        exeDir.parent_path() / "engine" / "runtime" / "mujoco.dll",
        mujocoSdk / "mujoco.dll",
    };
    bool loaded = false;
    for (const auto &dll : candidates) {
        std::error_code ec;
        if (!fs::is_regular_file(dll, ec)) continue;
        if (LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)) {
            loaded = true;
            break;
        }
    }
    if (!loaded) {
        throw std::runtime_error("Failed to load MuJoCo DLL from exeDir, staged engine runtime, or " + utf8(mujocoSdk));
    }
#endif
    TempDir cache("mujoco-cache");
    testArenaCoordinateFrame();
    testPrecisionTimer();
    testCameraSnapshotBoundedRetry();
    testSha1AndReadFile();
    testPoseShmAcquireRelease(assetsDir, cache.path);
    testWorldResetAndSyncRemoteAndFeeder(assetsDir, cache.path);
    testOriginAndLogAndCli();
    testOpenocdIsolationSandboxAndDualGdb(boardsDir);
    std::cout << "OK  engine_core: timer, seqlock, sha1, pose-shm, world-reset, feeder, cli-stdin, openocd/dual-gdb\n";
    return 0;
} catch (const std::exception &e) {
    std::cerr << "FAIL engine_core: " << e.what() << '\n';
    return 1;
}
