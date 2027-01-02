#pragma once
#include "platform/host.hpp"
#include "quality.hpp"
#include "venue.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <map>

struct IndustrialView;
struct Camera {
    const IndustrialView *pose = nullptr;
    float nearM = .045f, farM = 100.f;
    std::array<float, 3> pos{};
    float yaw = 0, pitch = 0, speed = 5, focal = 1.75f;
    void preset(int);
    void presetWithFov(int, float fovDeg);
    void setFovDeg(float fovDeg);
    void update(const render::platform::InputState &, float);
};

struct IndustrialView {
    std::array<float, 3> eye{}, right{}, up{}, forward{};
    std::string owner;
    unsigned cameraMode = 0; // SRF2 main view 1..5. Sensor views have their own sightlines.
};

struct CameraProfile {
    int preset = 0;
    float exposureMs = 2.f;
    std::string venueId = render::DefaultVenue;
    int inspection = 0;
    float illumination = 1.f;
    RaySettings rays;
    Imaging imaging;
    bool planarReflections = true;

    struct Exposure { float shutterMs, gain; };
    Exposure exposure() const {
        if (!imaging.automatic) return {exposureMs, std::pow(10.f, imaging.gainDb / 20.f)};
        // Split EV at the shutter limit so motion stays bounded while brightness retains its range.
        const float targetMs = 10.f * std::exp2(imaging.ev);
        const float shutter = std::min(targetMs, 30.f);
        return {shutter, targetMs / shutter};
    }
};

// Renderer IPC: same numeric values as RobotLedState and props.hlsli.
enum class RobotLedState { Normal, Buff, Invulnerable, Offline, Off, Warning, Healing, Respawning, Penalty };

// Simulated clock, 55% duty cycle, phase zero starts lit (RobotVisualRig and props.hlsli).
inline constexpr bool auxFlashOn(RobotLedState state, uint64_t timeNs) {
    const uint64_t period = state == RobotLedState::Buff ? 250000000ull : 125000000ull;
    return timeNs % period < period * 55 / 100;
}

struct RobotRenderState {
    std::string id;
    std::string profileId;
    std::vector<float> jointPositions;
    int team = 0; // 0 = Red, 1 = Blue
    bool visible = true;
    bool lightsOn = true;
    bool hidePitchInFpv = false;
    int unitNumber = 3;
    float hp = 200.f;
    float maxHp = 200.f;
    float hpRatio = 1.f;
    float heatRatio = 0.f;
    bool isHeatLocked = false;
    float respawnProgress = 0.f;
    RobotLedState ledState = RobotLedState::Normal;
    std::array<float, 3> chassisPos{0.f, 0.20f, 0.f};
    float chassisYaw = 0.f;
    float chassisPitch = 0.f;
    float chassisRoll = 0.f;
};

inline constexpr unsigned MaxRestingSlots = 1500;
inline constexpr unsigned MaxProjectileUpdates = 8192;

struct ProjectileRenderState {
    float spawnClockSec = 0.f;
    std::array<float, 3> velocity{};
    std::array<float, 3> position{};
    float radius = 0.0084f;
    float ageSeconds = 0.f;
    bool sleeping = false;
    bool luminous = true;
};
