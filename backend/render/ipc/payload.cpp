#include "payload.hpp"
#include "file_io.hpp"
#include <algorithm>
#include <bitset>
#include <cstring>
#include <stdexcept>

namespace render {
namespace {

using Vec = std::array<float, 3>;

// All target architectures are little-endian. memcpy permits unaligned variable-length fields.
struct Reader {
    std::string_view bytes;
    template<class T> T get() {
        if (bytes.size() < sizeof(T)) throw std::invalid_argument("Truncated SRF2 packet");
        T v;
        std::memcpy(&v, bytes.data(), sizeof(T));
        bytes.remove_prefix(sizeof(T));
        return v;
    }
    std::string_view textView() {
        const auto size = get<uint16_t>();
        if (size > bytes.size()) throw std::invalid_argument("Truncated SRF2 string");
        const auto view = bytes.substr(0, size);
        bytes.remove_prefix(size);
        return view;
    }
    std::string text() {
        return std::string(textView());
    }
    float number() {
        const auto v = get<float>();
        if (!std::isfinite(v) || std::abs(v) > 1.e8f) throw std::invalid_argument("Invalid SRF2 number");
        return v;
    }
    Vec vec() {
        const float x = number(), y = number(), z = number();
        return zUpToYUp({x, y, z});
    }
    CameraState camera() {
        CameraState c;
        const Vec eye = vec();
        Vec target = vec();
        const Vec up = vec();
        for (int i = 0; i < 3; ++i) target[i] -= eye[i];
        if (!makeCameraBasis(eye, target, up, c.view))
            throw std::invalid_argument("Degenerate render camera");
        c.fov = std::clamp(number(), 10.f, 155.f);
        c.nearM = std::clamp(number(), .001f, 1.f);
        c.farM = std::clamp(number(), 2.f, 10000.f);
        return c;
    }
    void rotation(RobotRenderState &r) {
        const auto [x, y, z] = vec();
        const float w = number();
        const float lenSq = x * x + y * y + z * z + w * w;
        if (!(lenSq > 1.e-10f) || !std::isfinite(lenSq)) throw std::invalid_argument("Invalid SRF2 quaternion");
        const float inv = 1.f / std::sqrt(lenSq);
        r.chassisQuat = {x * inv, y * inv, z * inv, w * inv};
    }
};
} // namespace

bool validAssetId(std::string_view id) {
    return !id.empty() && id.size() <= 128 &&
        id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == std::string_view::npos;
}

const json::Value &required(const json::Value &obj, const char *key) {
    if (auto v = obj.find(key)) return *v;
    throw std::invalid_argument(std::string("Missing render field: ") + key);
}

const json::Value &field(const json::Value &obj, const char *key) {
    static const json::Value empty;
    const auto v = obj.find(key);
    return v ? *v : empty;
}

const FrameDecoder::ProfileJoints &FrameDecoder::jointsFor(const std::string &profile) {
    auto it = joints_.find(profile);
    if (it != joints_.end()) return it->second;
    ProfileJoints info;
    const auto path = root_ / "robots" / profile / "robot.json";
    if (std::filesystem::is_regular_file(path)) {
        const auto data = readBinary(path);
        const auto robot = json::parse(std::string(data.begin(), data.end()));
        for (const auto &j : field(robot, "syncJoints").asArray()) {
            const std::string name = j.asString();
            const size_t idx = info.names.size();
            info.index.emplace(name, idx);
            if (name.find("yaw") != std::string::npos) info.yawIndices.push_back(idx);
            else if (name.find("pitch") != std::string::npos) info.pitchIndices.push_back(idx);
            info.names.push_back(name);
        }
    }
    return joints_.emplace(profile, std::move(info)).first->second;
}

void FrameDecoder::decode(std::string_view payload, uint32_t epoch, FrameState &s) {
    Reader r{payload};
    if (r.get<uint32_t>() != 0x32465253u) throw std::invalid_argument("Expected SRF2");
    const auto incoming = r.get<uint32_t>();
    const auto seq = r.get<uint32_t>();
    if (!epoch || epoch != incoming || seq <= s.cameraSeq) throw std::invalid_argument("Stale render frame");
    const auto cameraMode = r.get<uint8_t>();
    if (cameraMode < 1 || cameraMode > 5) throw std::invalid_argument("Invalid SRF2 camera mode");
    const bool fpv = cameraMode == 1;
    const auto sensor = r.get<uint8_t>();
    const auto count = r.get<uint16_t>();
    const auto ms = r.get<double>();
    if (sensor > 1 || count > 64 || !(ms >= 0 && ms < 1.84e13)) throw std::invalid_argument("Invalid SRF2 header");

    // Stage all decoded data before committing so malformed packets never leave partial state.
    CameraState nextMain = r.camera();
    std::optional<CameraState> nextSensor = sensor ? std::optional<CameraState>(r.camera()) : std::nullopt;
    std::vector<RobotRenderState> nextRobots(count);
    for (auto &robot : nextRobots) {
        const int id = r.get<uint16_t>();
        const auto flags = r.get<uint8_t>();
        if (flags > 31) throw std::invalid_argument("Invalid SRF2 robot flags");
        robot.isHeatLocked = (flags & 16) != 0;
        robot.team = flags & 1;
        robot.id = (robot.team == 0 ? "r" : "b") + std::to_string(id);
        // A spectator may be looking through someone else's camera.
        robot.hidePitchInFpv = fpv && (flags & 8);
        if ((flags & 8) && sensor) nextSensor->view.owner = robot.id;
        robot.unitNumber = std::min(9, int(r.get<uint8_t>()));
        robot.ledState = static_cast<RobotLedState>(std::min(8, int(r.get<uint8_t>())));
        robot.profileId = r.text();
        if (!validAssetId(robot.profileId)) throw std::invalid_argument("Invalid robot profile");
        robot.chassisPos = r.vec();
        r.rotation(robot);
        robot.hp = std::max(0.f, r.number());
        robot.maxHp = std::max(1.f, r.number());
        robot.hpRatio = std::clamp(r.number(), 0.f, 1.f);
        robot.respawnProgress = std::clamp(r.number(), 0.f, 1.f);
        robot.heatRatio = std::clamp(r.number(), 0.f, 1.f);
        robot.lightsOn = (flags & 4) && robot.hp > 0;
        const float yaw = r.number(), pitch = r.number();
        const auto &profile = jointsFor(robot.profileId);
        robot.jointPositions.assign(profile.names.size(), 0.f);
        for (size_t idx : profile.yawIndices) robot.jointPositions[idx] = yaw;
        for (size_t idx : profile.pitchIndices) robot.jointPositions[idx] = pitch;
        const auto jointCount = r.get<uint8_t>();
        if (jointCount > 128) throw std::invalid_argument("Too many joints");
        for (unsigned j = 0; j < jointCount; ++j) {
            const auto name = r.textView();
            const float angle = r.number();
            const auto it = profile.index.find(name);
            if (it != profile.index.end()) robot.jointPositions[it->second] = angle;
        }
    }
    const auto resting = r.get<uint16_t>(), changes = r.get<uint16_t>();
    if (resting > MaxRestingSlots || changes > MaxProjectileUpdates) throw std::invalid_argument("Too many projectiles");
    std::vector<ProjectileRenderState> nextFlying;
    std::vector<std::pair<uint16_t, ProjectileRenderState>> restingUpdates;
    nextFlying.reserve(changes);
    const auto previous = s.resting.size();
    std::bitset<MaxRestingSlots> assigned;
    for (unsigned i = 0; i < changes; ++i) {
        const auto slot = r.get<uint16_t>();
        const auto caliber = r.get<uint8_t>();
        if ((caliber != 17 && caliber != 42) || (slot != 0xffff && slot >= resting))
            throw std::invalid_argument("Invalid SRF2 projectile");
        ProjectileRenderState p;
        const auto flags = r.get<uint8_t>();
        const auto flightMs = flags >> 1;
        if (flightMs > 50 || (slot != 0xffff && flightMs != 0))
            throw std::invalid_argument("Invalid SRF2 projectile exposure");
        p.luminous = (flags & 1) != 0;
        p.radius = caliber == 42 ? .02125f : .0084f;
        p.position = r.vec();
        p.sleeping = slot != 0xffff;
        p.ageSeconds = p.sleeping ? .5f : flightMs * .001f;
        if (p.sleeping) {
            if (assigned[slot]) throw std::invalid_argument("Repeated SRF2 resting slot");
            assigned.set(slot);
            p.spawnClockSec = ms * .001 - p.ageSeconds;
            restingUpdates.emplace_back(slot, p);
        } else {
            p.velocity = r.vec();
            nextFlying.push_back(p);
        }
    }
    for (size_t i = previous; i < resting; ++i)
        if (!assigned[i]) throw std::invalid_argument("Missing SRF2 resting slot");
    const auto propsView = r.textView();
    if (!r.bytes.empty()) throw std::invalid_argument("Trailing bytes in SRF2");
    std::optional<json::Value> parsedProps;
    if (!propsView.empty()) parsedProps = json::parse(std::string(propsView));

    // Commit validated packet atomically.
    s.main = std::move(nextMain);
    s.sensor = std::move(nextSensor);
    s.robots = std::move(nextRobots);
    s.flying = std::move(nextFlying);
    s.resting.resize(resting);
    for (const auto &[slot, shot] : restingUpdates) s.resting[slot] = shot;
    if (parsedProps) s.props.applyJson(*parsedProps);
    if (previous != resting || assigned.any()) s.restingRevision = seq;
    // The hosted renderer receives snapshots and never advances prop physics.
    // Its tick sweep and blink phase follow the same clock as the robot LEDs.
    s.props.time = ms * .001;
    s.simulationNs = static_cast<uint64_t>(ms * 1.e6);
    s.epoch = epoch;
    s.cameraSeq = seq;
}
} // namespace render
