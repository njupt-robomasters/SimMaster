#include "payload.hpp"
#include "assets/robot_rubber.hpp"
#include "assets/armor.hpp"
#include "file_io.hpp"
#include <array>
#include <cmath>
#include <iostream>
#include <limits>
#include <stdexcept>

namespace {
static_assert(render::rig::robotRubber("rubber") == &render::rig::tireRubber);
static_assert(render::rig::robotRubber("friction_rubber") == &render::rig::frictionRubber);
static_assert(render::rig::robotRubber("armor_screen") == nullptr);
static_assert(render::rig::frictionRubber[0] == .8f && render::rig::tireRubber[0] == .015f);

void check(bool good, const char *message) {
    if (!good) throw std::runtime_error(message);
}
void closeTo(float value, float expected, const char *message) {
    check(std::abs(value - expected) < 1.e-5f, message);
}
struct Packet {
    std::string bytes;
    template <class T> void add(T value) {
        bytes.append(reinterpret_cast<const char *>(&value), sizeof(T));
    }
    void text(std::string_view s) {
        add<uint16_t>(static_cast<uint16_t>(s.size()));
        bytes.append(s);
    }
    void vector(float x, float y, float z) { add(x); add(y); add(z); }
    void camera(float roll) {
        vector(0, 0, 1);
        vector(0, -4, 1);
        vector(0, 0, roll);
        add(56.f);
        add(.02f);
        add(250.f);
    }
    void robot() {
        add<uint16_t>(107);
        add<uint8_t>(13 | 16); // Blue, alive, viewed by a spectator, heat locked.
        add<uint8_t>(7);
        add<uint8_t>(2);
        text("wheel_leg");
        vector(1, 2, 3);
        vector(0, 0, .70710678f);
        add(.70710678f);
        add(150.f); add(200.f); add(.75f); add(0.f);
        add(.375f);
        add(.12f); add(.25f);
        add<uint8_t>(3);
        text("gimbal_pitch_joint"); add(.43f);
        text("left_hip_joint"); add(-.25f);
        text("right_knee_joint"); add(.11f);
    }
    Packet(uint32_t seq, bool full, uint8_t restingFlags = 0, uint8_t flightFlags = 33) {
        add(0x32465253u); add(5u); add(seq);
        add<uint8_t>(1); add<uint8_t>(full ? 1 : 0);
        add<uint16_t>(full ? 1 : 0);
        add(4321.0);
        camera(1);
        if (full) {
            camera(-1);
            robot();
        }
        add<uint16_t>(1);
        add<uint16_t>(full ? 3 : 0);
        if (full) {
            add<uint16_t>(0); add<uint8_t>(42); add(restingFlags);
            vector(4, 2, 3);
            for (uint8_t caliber : std::array<uint8_t, 2>{17, 42}) {
                add<uint16_t>(65535); add(caliber); add<uint8_t>(caliber == 17 ? 1 : flightFlags);
                vector(1, 2, 3); vector(4, -5, 6);
            }
        }
        text(full ? R"({"authoritative":true,"redBaseOpening":0.45})" : "");
    }
};
} // namespace

int main(int argc, char **argv) try {
    check(argc == 2, "Specify the asset root");
    const auto root = render::pathFromUtf8(argv[1]);
    const auto arena = root / "arenas" / "rmul2027_3v3";
    const auto plate = render::armor::mount(render::json::parse(R"({
        "id":2, "parentLink":"test_link", "localPosMj":[0.1,0.2,0.3], "outwardNormalMj":[0,4,3]
    })"));
    check(plate.link == "test_link" && plate.id == 2, "Missing armor parent");
    check(plate.center == render::armor::Point{.1f,.3f,-.2f}, "Armor center must use the MJCF frame");
    closeTo(plate.normal[1], .6f, "Armor normal not normalized");
    closeTo(plate.normal[2], -.8f, "Armor normal facing inward");
    closeTo(plate.right[0], -1.f, "Mirrored armor digits");
    closeTo(plate.up[1], .8f, "Inverted armor digits");
    const auto legacy = render::armor::rearLedMount(render::json::parse(R"({
        "mountLink":"rear", "localPosMm":[-200,0,70], "tilt":1, "inverted":true, "clearanceM":0.002
    })"));
    const auto rear = render::armor::rearLedMount(render::json::parse(R"({
        "mountLink":"rear", "localPose":{"xyz":[-0.2,0,0.07], "rpyDeg":[180,-45,180]}, "clearanceM":0.002
    })"));
    for (int i = 0; i < 3; ++i) {
        closeTo(legacy.center[i], rear.center[i], "Rear LED origin drift");
        closeTo(legacy.normal[i], rear.normal[i], "Rear LED normal drift");
        closeTo(legacy.right[i], rear.right[i], "Rear LED lateral drift");
        closeTo(legacy.up[i], rear.up[i], "Rear LED inversion drift");
    }
    RobotRenderState led;
    const int units[] = {1, 3, 4, 7};
    for (int i = 0; i < 4; ++i) {
        led.unitNumber = units[i];
        for (const auto state : {RobotLedState::Normal, RobotLedState::Buff, RobotLedState::Invulnerable,
                                 RobotLedState::Warning, RobotLedState::Healing, RobotLedState::Penalty}) {
            led.ledState = state;
            check(render::armor::robotTile(led) == i + 1, "Wrong live armor symbol");
        }
        for (const auto state : {RobotLedState::Off, RobotLedState::Offline, RobotLedState::Respawning}) {
            led.ledState = state;
            check(render::armor::robotTile(led) == 0, "Inactive armor emitted light");
        }
    }
    led.ledState = RobotLedState::Normal;
    led.hp = 0;
    check(render::armor::robotTile(led) == 0, "Destroyed armor emitted light");
    led.hp = 1;
    led.lightsOn = false;
    check(render::armor::robotTile(led) == 0, "Dead SRF2 robot emitted light");
    check(render::assetUri(root,arena,"../shared/led-emission.png") ==
          root / "arenas" / "shared" / "led-emission.png", "Shared texture lookup");
    for (const char *uri : {"../../../outside", "/absolute", "file:asset", "https://invalid/texture", "\\network\\path"}) {
        try { (void)render::assetUri(root,arena,uri); }
        catch (const std::runtime_error &) { continue; }
        throw std::runtime_error("Texture path outside the supplied view accepted");
    }
    render::SessionSettings settings;
    using render::json::Object;
    render::json::Value cfg = Object{
        {"quality", Object{{"preset", "ultra"}, {"maxFps", 0}, {"rayTracing", true}, {"bloom", true},
                           {"msaa", true}, {"shadows", true}, {"planarReflections", true}}},
        {"mainImaging", Object{{"ispProfile", "clean"}, {"device", 55},
                               {"targetFps", 30}, {"delayMs", 17}, {"gainDb", 12}}},
        {"aimbotImaging", Object{{"ispProfile", "hikvision-low-exp"}, {"exposureMs", .7}}},
        {"industrial", Object{{"enabled", true}, {"width", 1281}, {"height", 721}, {"targetFps", 100}}}
    };
    const auto &main = settings.primary;
    settings.apply(cfg, {true, false});
    check(main.targetFps == 0 && main.delayMs == 17 && main.quality.samples == 4, "Hosted pacing changed by GUI defaults");
    check(main.rt == 0 && main.requestedRt == 3 && main.planarReflections,
          "Hardware fallback must leave the requested planar switch intact");
    check(main.imaging.bloom && main.imaging.gainDb == 12, "Imaging settings must apply independently");
    check(!Imaging::preset(2).bloom, "Industrial preset must disable bloom");
    check(main.venueId == render::DefaultVenue && settings.sensor.venueId == main.venueId,
          "Both views should default to the competition venue");
    const render::json::Value noHall = Object{{"venue", "none"}};
    check(render::standaloneVenue("", noHall) == "none" &&
          render::standaloneVenue(render::DefaultVenue, noHall) == render::DefaultVenue,
          "Standalone capture must use the saved venue unless --venue overrides it");
    auto change = cfg;
    for (auto alias : {"basic_studio", "classic_studio", "default_studio", "stadium"}) {
        check(render::standaloneVenue("", Object{{"venue", alias}}) == render::DefaultVenue,
              "Legacy standalone venue not migrated");
        change["venueId"] = alias;
        settings.apply(change, {true, false});
        check(main.venueId == render::DefaultVenue && settings.sensor.venueId == main.venueId,
              "Legacy venue not migrated");
    }
    for (auto id : {"none", "shenzhen_bay_sports_center_gymnasium"}) {
        change["venueId"] = id;
        settings.apply(change, {true, false});
        check(main.venueId == id && settings.sensor.venueId == id, "Venue lost on settings.apply");
        const auto paths = render::venueFiles(root, id);
        const auto folder = root / "environments" / (main.venueId == "none" ? render::DefaultVenue : id);
        check(paths.environment == folder / "env.hdr", "Wrong venue probe");
        check(main.venueId == "none" ? paths.geometry.empty() : paths.geometry == folder / "stadium.glb",
              "Wrong venue geometry");
    }
    check(render::effectiveVenue("lab_flat", render::DefaultVenue) == "none", "Lab loaded a venue");
    check(render::hiddenVenueLayers(0,7.49f,0,0) == 0 &&
          render::hiddenVenueLayers(0,7.5f,0,0) == render::venueLayer("Venue_Overhead_Scoreboard"),
          "Wrong ceiling clearance");
    // Stadium is rotated 180 deg around Y and mounted at arenaCenterXZ.
    check((render::hiddenVenueLayers(-18,9,17,0) & 0xffu) ==
          (render::venueLayer("Venue_Bowl_7") | render::venueLayer("Venue_Bowl_6")), "Wrong near stands hidden");
    const auto endView = render::hiddenVenueLayers(-35,9,0,1);
    check((endView & render::venueLayer("Venue_Sideline_0")) &&
          !(endView & render::venueLayer("Venue_Sideline_4")), "Wrong booth hidden");
    const auto sideView = render::hiddenVenueLayers(0,9,35,0);
    check((sideView & render::venueLayer("Venue_Sideline_6")) &&
          !(sideView & render::venueLayer("Venue_Sideline_2")), "Bridge blocks lens");
    // Verify arena-center offset mounting (7v7 centered at (14, -7.5)).
    check((render::hiddenVenueLayers(14.f - 18.f, 9.f, -7.5f + 17.f, 0.f, 0u, 14.f, -7.5f) & 0xffu) ==
          (render::venueLayer("Venue_Bowl_7") | render::venueLayer("Venue_Bowl_6")), "Wrong 7v7 centered stands hidden");
    for (float side : {-1.f, 1.f}) {
        const auto radar = render::venueLayer(side > 0 ? "Venue_Radar_0" : "Venue_Radar_4");
        check(radar && render::hiddenVenueLayers(-side * 14.41f, 3.5f, 0, side) == radar,
              "Near radar platform must be independent from the booth");
        check(!render::hiddenVenueLayers(-side * 14.4f, 3.f, 0, side) &&
              !render::hiddenVenueLayers(-side * 14.5f, 4.3f, 0, side), "Radar platform hidden above sightline");
        check(!render::hiddenVenueLayers(-side * 15.f, 1.f, 0, .35f * side) &&
              !render::hiddenVenueLayers(-side * 15.f, 1.f, 0, -side), "Radar platform missing in inspection view");
        check((render::hiddenVenueLayers(-side * 18.2f, 23.52f, 0, 0) & radar) &&
              (render::hiddenVenueLayers(-side * 15.6f, 5.36f, 27.f, .1f * side) & radar),
              "Panned top-down or distant camera blocked by radar platform");
    }
    change["venueId"] = "../outside";
    bool invalidVenue = false;
    try { settings.apply(change, {true, false}); } catch (const std::invalid_argument &) { invalidVenue = true; }
    check(invalidVenue && main.venueId == render::DefaultVenue, "Invalid venue accepted");
    check(!settings.sensor.imaging.bloom && !settings.sensor.imaging.automatic && settings.sensor.exposureMs == .7f &&
          settings.sensor.imaging.gainDb == 0 && settings.sensorFps == 0, "Only USB acquisition may enable a sensor");
    check(settings.sensor.rt == main.rt && settings.sensor.quality.samples == main.quality.samples &&
          settings.sensor.quality.shadow == main.quality.shadow && !settings.sensor.planarReflections &&
          !settings.sensor.imaging.white,
          "Industrial view must disable planar reflections and white core while sharing quality");
    check(auxFlashOn(RobotLedState::Buff, 4783000000ull) &&
          auxFlashOn(RobotLedState::Buff, 137499999ull) &&
          !auxFlashOn(RobotLedState::Buff, 137500000ull) &&
          auxFlashOn(RobotLedState::Buff, 250000000ull), "4 Hz auxiliary LED phase");
    check(auxFlashOn(RobotLedState::Invulnerable, 68749999ull) &&
          !auxFlashOn(RobotLedState::Invulnerable, 68750000ull) &&
          auxFlashOn(RobotLedState::Invulnerable, 125000000ull), "8 Hz auxiliary LED phase");
    // Both shader paths use the same shutter and gain. The 30 ms camera cap
    // limits motion blur, never the total exposure requested through EV.
    const auto manual = settings.sensor.exposure();
    closeTo(manual.shutterMs, .7f, "Industrial shutter time");
    closeTo(manual.gain, 1.f, "Industrial unity gain");
    auto lowLight = cfg;
    lowLight["aimbotImaging"] = Object{{"ispProfile", "hikvision-low-exp"}, {"exposureEv", -4}};
    settings.apply(lowLight, {true, false});
    closeTo(settings.sensor.exposure().shutterMs, 1.f, "Industrial -4 EV");
    check(!settings.sensor.imaging.bloom, "Industrial image contains bloom");
    auto camera = main;
    camera.imaging.ev = 3.f;
    const auto highEv = camera.exposure();
    closeTo(highEv.shutterMs, 30.f, "EV shutter cap");
    closeTo(highEv.shutterMs * highEv.gain, 80.f, "EV must survive shutter clipping");
    camera.imaging.automatic = false;
    const auto compensated = camera.exposure();
    closeTo(compensated.gain, std::pow(10.f, .6f), "Manual dB gain");
    settings.apply(cfg, {false, false});
    check(main.rt == 0 && !main.planarReflections, "Unsupported features reported as enabled");
    cfg["quality"]["planarReflections"] = false;
    cfg["quality"]["maxFps"] = 144;
    cfg["mainImaging"] = Object{{"ispProfile", "custom"}};
    settings.apply(cfg, {true, true});
    check(main.rt == 3 && !main.planarReflections && main.targetFps == 144 && main.delayMs == 0 &&
          main.imaging.gainDb == 0 && main.rays.gi, "Stale settings across a hot update");
    cfg["quality"]["rayTracing"] = false;
    cfg["quality"]["planarReflections"] = true;
    settings.apply(cfg, {true, true});
    check(main.rt == 0 && main.planarReflections && !main.rays.gi,
          "Switching to planar reflection must clear ray tracing");
    cfg["quality"]["rayTracing"] = true;
    cfg["quality"]["preset"] = "low";
    cfg["previewAimbotCamera"] = true;
    settings.apply(cfg, {true, true});
    check(!main.quality.pbr && main.rt == 0 && main.exposureMs == .7f, "Low-tier or preview ray settings");
    cfg["quality"]["maxFps"] = "144";
    bool bad = false;
    try { settings.apply(cfg, {true, true}); } catch (const std::invalid_argument &) { bad = true; }
    check(bad, "Rejected type accepted through panel coercion");
    render::FrameDecoder decoder(root);
    render::FrameState frame;
    const Packet first(11, true), next(12, false);
    decoder.decode(first.bytes, 5, frame);
    check(frame.stamp() == (5ull << 32 | 11) && frame.simulationNs == 4321000000ull, "Lost camera or simulation stamp");
    closeTo(float(frame.props.time), 4.321f, "Hosted core scale clock");
    check(frame.main.view.forward[2] == 1 && frame.main.view.up[1] == 1 && frame.main.view.right[0] == -1, "Wrong Z-up basis");
    check(frame.main.nearM == .02f && frame.main.farM == 250.f && frame.main.fov == 56.f, "Lost frustum");
    check(frame.sensor && frame.sensor->view.owner == "b107" && frame.sensor->view.right[0] == 1 &&
          frame.sensor->view.up[1] == -1, "Inverted camera or sensor owner lost");
    const auto &r = frame.robots.at(0);
    check(r.team == 1 && r.id == "b107" && r.unitNumber == 7 && r.lightsOn && r.hidePitchInFpv &&
          r.ledState == RobotLedState::Invulnerable, "Wrong robot lights or FPV mask");
    check(r.isHeatLocked && r.heatRatio == .375f, "Wrong heat lock or cooling ratio");
    check(r.chassisPos == std::array<float,3>{1,3,-2}, "Wrong Z-up position");
    closeTo(r.chassisQuat[0], 0.f, "Wrong quaternion x");
    closeTo(r.chassisQuat[1], .70710678f, "Wrong quaternion y");
    closeTo(r.chassisQuat[2], 0.f, "Wrong quaternion z");
    closeTo(r.chassisQuat[3], .70710678f, "Wrong quaternion w");
    check(r.jointPositions.at(0) == -.25f && r.jointPositions.at(4) == .11f &&
          r.jointPositions.at(6) == .12f && r.jointPositions.at(7) == .43f, "Missing named joints or yaw fallback");
    check(frame.resting.at(0).sleeping && !frame.resting[0].luminous && frame.resting[0].radius == .02125f, "White ball lost");
    check(frame.flying.at(0).radius == .0084f && frame.flying[0].luminous &&
          frame.flying.at(1).radius == .02125f && frame.flying[1].luminous, "Caliber or phosphor lost");
    check(frame.flying[1].velocity == std::array<float,3>{4,6,5}, "Wrong Z-up projectile velocity");
    closeTo(frame.flying[0].ageSeconds, 0.f, "First muzzle frame has no trail");
    closeTo(frame.flying[1].ageSeconds, .016f, "Trail duration from simulated flight");
    decoder.decode(next.bytes, 5, frame);
    check(frame.restingRevision == 11 && frame.resting.size() == 1 && frame.resting[0].position[0] == 4.f && frame.flying.empty(), "Delta cleared the sleeping slot");
    check(!frame.sensor && frame.robots.empty() && frame.props.base[0].opening == .45, "Delta lost props or retained stale camera");
    render::FrameState cameras;
    for (int mode : {5, 3, 4, 5, 1, 2}) {
        Packet packet(cameras.cameraSeq + 1, true);
        packet.bytes[12] = static_cast<char>(mode);
        decoder.decode(packet.bytes, 5, cameras);
        const auto mask = [](const IndustrialView &v) { return render::hiddenVenueLayers(38, 15, 24, -1, v.cameraMode); };
        check((mask(cameras.main.view) == 0) == (mode == 5), "Wrong SRF2 main venue mask");
        check(cameras.sensor && mask(cameras.sensor->view) != 0, "Sensor inherited free flight");
    }
    auto rejects = [&](const Packet &packet, uint32_t epoch, render::FrameState copy) {
        try { decoder.decode(packet.bytes, epoch, copy); }
        catch (const std::invalid_argument &) { return; }
        throw std::runtime_error("Invalid SRF2 frame accepted");
    };
    rejects(next, 5, frame); // Duplicate camera sequence.
    rejects(first, 6, {});
    rejects(Packet(11, true, 2), 5, {}); // Resting slots cannot carry flight time.
    rejects(Packet(11, true, 0, 102), 5, {}); // Above the 50 ms exposure budget.
    rejects(next, 5, {}); // A new resting slot requires its initial value.
    Packet broken = first;
    broken.bytes.pop_back();
    {
        render::FrameState intact = frame;
        bool threw = false;
        try { decoder.decode(broken.bytes, 5, intact); }
        catch (const std::invalid_argument &) { threw = true; }
        check(threw, "Truncated SRF2 frame accepted");
        check(intact.cameraSeq == frame.cameraSeq && intact.resting.size() == frame.resting.size() &&
              intact.robots.size() == frame.robots.size(), "Failed decode mutated FrameState");
    }

    // 64 robots (7V7 + full limit), +-90 deg pitch gimbal-lock quaternion, missing robot.json cache, 57-year timestamp.
    {
        Packet big(1, false);
        big.bytes.clear();
        big.add(0x32465253u); big.add(7u); big.add(100u);
        big.add<uint8_t>(2); big.add<uint8_t>(0);
        big.add<uint16_t>(64);
        big.add(1800000000000.0); // ~57-year epoch timestamp in ms
        big.camera(1);
        for (uint16_t i = 0; i < 64; ++i) {
            big.add<uint16_t>(i + 1);
            big.add<uint8_t>(uint8_t((i & 1u) | 4u));
            big.add<uint8_t>(uint8_t((i % 7) + 1));
            big.add<uint8_t>(0);
            big.text(i == 0 ? "nonexistent_profile_test" : "wheel_leg");
            big.vector(float(i), 0.f, 0.2f);
            // Pure +90 deg pitch around Z-up Y (maps to -Z in Y-up, gimbal-lock singularity for Euler).
            big.vector(0.f, .70710678f, 0.f);
            big.add(.70710678f);
            big.add(200.f); big.add(200.f); big.add(1.f); big.add(0.f); big.add(0.f);
            big.add(0.f); big.add(0.f);
            big.add<uint8_t>(0);
        }
        big.add<uint16_t>(1); big.add<uint16_t>(1);
        big.add<uint16_t>(0); big.add<uint8_t>(42); big.add<uint8_t>(1);
        big.vector(0.f, 0.f, 0.1f);
        big.text("");
        render::FrameState large;
        decoder.decode(big.bytes, 7, large);
        check(large.robots.size() == 64, "Failed to decode 64 robots");
        closeTo(large.robots[0].chassisQuat[2], -.70710678f, "Gimbal-lock quaternion lost");
        closeTo(large.robots[0].chassisQuat[3], .70710678f, "Gimbal-lock quaternion w lost");
        check(std::abs(large.resting[0].spawnClockSec - (1800000000.0 - 0.5)) < 1e-6,
              "57-year resting projectile clock lost double precision");
    }

    // Degenerate / NaN camera basis rejected safely.
    {
        IndustrialView out{};
        const float nan = std::numeric_limits<float>::quiet_NaN();
        check(!render::makeCameraBasis({0, 0, 0}, {0, 0, 0}, {0, 1, 0}, out), "Zero forward accepted");
        check(!render::makeCameraBasis({nan, 0, 0}, {0, 0, 1}, {0, 1, 0}, out), "NaN eye accepted");
        check(!render::makeCameraBasis({0, 0, 0}, {0, 1, 0}, {0, 1, 0}, out), "Collinear up accepted");
        check(render::makeCameraBasis({1, 2, 3}, {0, 0, 5}, {0, 2, 0}, out), "Valid camera basis rejected");
        closeTo(out.forward[2], 1.f, "Basis forward not normalized");
        closeTo(out.right[0], -1.f, "Basis right wrong");
        closeTo(out.up[1], 1.f, "Basis up wrong");
    }

    check(!render::validAssetId("../outside") && !render::validAssetId("dir/robot") && render::validAssetId("sample_1"), "Unsafe asset ID");
    return 0;
} catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
}
