#include "payload.hpp"
#include "file_io.hpp"
#include <algorithm>
#include <cstring>
#include <stdexcept>

namespace render {
namespace {

using Vec = std::array<float, 3>;
Vec norm(Vec v) {
    const auto length = std::hypot(v[0], v[1], v[2]);
    if (!(length > 1.e-8f)) throw std::invalid_argument("Degenerate render camera");
    for (auto &n : v) n /= length;
    return v;
}
Vec cross(Vec a, Vec b) {
    return {a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]};
}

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
    std::string text() {
        auto size = get<uint16_t>();
        if (size > bytes.size()) throw std::invalid_argument("Truncated SRF2 string");
        std::string s(bytes.substr(0, size));
        bytes.remove_prefix(size);
        return s;
    }
    float number() {
        const auto v = get<float>();
        if (!std::isfinite(v) || std::abs(v) > 1.e8f) throw std::invalid_argument("Invalid SRF2 number");
        return v;
    }
    Vec vec() {
        const float x = number(), y = number(), z = number();
        return {x, z, -y}; // sole Z-up -> Y-up conversion
    }
    CameraState camera() {
        CameraState c;
        auto &v = c.view;
        v.eye = vec();
        auto target = vec();
        auto up = vec();
        for (int i = 0; i < 3; ++i) target[i] -= v.eye[i];
        v.forward = norm(target);
        v.right = norm(cross(v.forward, up));
        v.up = norm(cross(v.right, v.forward));
        c.fov = std::clamp(number(), 10.f, 155.f);
        c.nearM = std::clamp(number(), .001f, 1.f);
        c.farM = std::clamp(number(), 2.f, 10000.f);
        return c;
    }
    void rotation(RobotRenderState &r) {
        auto [x, y, z] = vec();
        const float w = number();
        const float length = x*x + y*y + z*z + w*w;
        if (!(length > 1.e-10f)) throw std::invalid_argument("Invalid SRF2 quaternion");
        const float k = 2.f / length;
        r.chassisYaw = std::atan2(k * (y*w - x*z), 1.f - k*(y*y + z*z));
        r.chassisPitch = std::asin(std::clamp(k * (x*y + z*w), -1.f, 1.f));
        r.chassisRoll = std::atan2(k * (x*w - y*z), 1.f - k*(x*x + z*z));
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

const std::vector<std::string> &FrameDecoder::jointsFor(const std::string &profile) {
    auto it = joints_.find(profile);
    if (it != joints_.end()) return it->second;
    const auto path = root_ / "robots" / profile / "robot.json";
    if (!std::filesystem::is_regular_file(path)) {
        static const std::vector<std::string> none;
        return none;
    }
    const auto data = readBinary(path);
    const auto robot = json::parse(std::string(data.begin(), data.end()));
    auto &names = joints_[profile];
    for (auto &j : field(robot, "syncJoints").asArray()) names.push_back(j.asString());
    return names;
}

void FrameDecoder::decode(std::string_view payload, uint32_t epoch, FrameState &s) {
    Reader r{payload};
    if (r.get<uint32_t>() != 0x32465253u) throw std::invalid_argument("Expected SRF2");
    const auto incoming = r.get<uint32_t>();
    const auto seq = r.get<uint32_t>();
    if (!epoch || epoch != incoming || seq <= s.cameraSeq) throw std::invalid_argument("Stale render frame");
    const bool fpv = r.get<uint8_t>() == 1;
    const bool sensor = r.get<uint8_t>() != 0;
    const auto count = r.get<uint16_t>();
    const auto ms = r.get<double>();
    if (count > 64 || !(ms >= 0 && ms < 1.84e13)) throw std::invalid_argument("Invalid SRF2 header");
    s.main = r.camera();
    s.sensor = sensor ? std::optional<CameraState>(r.camera()) : std::nullopt;
    s.robots.resize(count);
    for (auto &robot : s.robots) {
        const int id = r.get<uint16_t>();
        const auto flags = r.get<uint8_t>();
        robot.team = flags & 1;
        robot.id = (robot.team == 0 ? "r" : "b") + std::to_string(id);
        robot.hidePitchInFpv = fpv && (flags & 2);
        if ((flags & 2) && sensor) s.sensor->view.owner = robot.id;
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
        robot.lightsOn = (flags & 4) && robot.hp > 0;
        const float yaw = r.number(), pitch = r.number();
        const auto &names = jointsFor(robot.profileId);
        robot.jointPositions.resize(names.size());
        for (size_t i = 0; i < names.size(); ++i)
            robot.jointPositions[i] = names[i].find("yaw") != std::string::npos ? yaw :
                names[i].find("pitch") != std::string::npos ? pitch : 0.f;
        const auto jointCount = r.get<uint8_t>();
        if (jointCount > 128) throw std::invalid_argument("Too many joints");
        for (unsigned j = 0; j < jointCount; ++j) {
            const auto name = r.text();
            const float angle = r.number();
            const auto it = std::find(names.begin(), names.end(), name);
            if (it != names.end()) robot.jointPositions[it - names.begin()] = angle;
        }
    }
    const auto resting = r.get<uint16_t>(), changes = r.get<uint16_t>();
    if (resting > MaxRestingSlots || changes > 8192) throw std::invalid_argument("Too many projectiles");
    s.flying.clear();
    s.resting.resize(resting);
    for (unsigned i = 0; i < changes; ++i) {
        const auto slot = r.get<uint16_t>();
        const auto caliber = r.get<uint8_t>();
        if ((caliber != 17 && caliber != 42) || (slot != 0xffff && slot >= resting))
            throw std::invalid_argument("Invalid SRF2 projectile");
        ProjectileRenderState p;
        p.luminous = r.get<uint8_t>() != 0;
        p.radius = caliber == 42 ? .02125f : .0084f;
        p.position = r.vec();
        p.sleeping = slot != 0xffff;
        p.ageSeconds = p.sleeping ? .5f : .05f;
        if (p.sleeping) {
            p.spawnClockSec = static_cast<float>(ms * .001) - p.ageSeconds;
            s.resting[slot] = p;
        } else {
            p.velocity = r.vec();
            s.flying.push_back(p);
        }
    }
    const auto props = r.text();
    if (!r.bytes.empty()) throw std::invalid_argument("Trailing bytes in SRF2");
    if (!props.empty()) s.props.applyJson(json::parse(props));
    s.simulationNs = static_cast<uint64_t>(ms * 1.e6);
    s.epoch = epoch;
    s.cameraSeq = seq;
}

void SessionSettings::apply(const json::Value &settings, bool hardwareRt) {
    const auto &q = required(settings, "quality");
    const auto &appearance = required(settings, "appearance");
    const auto &main = required(settings, "mainImaging");
    const auto &aux = required(settings, "aimbotImaging");
    preview = field(settings, "previewAimbotCamera").asBool();
    auto preset = field(q, "preset").asString();
    const auto &plate = field(appearance, "plateFinish").asString();
    const auto &cnc = field(appearance, "cncFinish").asString();
    auto configure = [&](PanelState &p, const json::Value &imaging, bool industrial) {
        json::Object options = imaging.asObject();
        auto isp = field(imaging, "ispProfile").asString();
        options["imagingPreset"] = isp == "hikvision-low-exp" ? "hikvision" :
            isp == "fpv-link" ? "fpv" : isp == "custom" ? "custom" : "broadcast";
        options["venue"] = field(settings, "venueId");
        options["qualityPreset"] = preset == "low" ? "basic" : preset == "medium" ? "medium" : "high";
        options["targetFps"] = field(q, "maxFps");
        options["rayTracing"] = field(q, "rayTracing").asBool() ? (preset == "ultra" ? "full" : "balanced") :
            field(q, "simulatedRayTracing").asBool() ? "simulated" : "off";
        options["shadowQuality"] = !field(q, "shadows").asBool() ? "off" : preset == "medium" ? "standard" : "fine";
        options["msaa"] = !field(q, "msaa").asBool() ? "off" : preset == "medium" ? "2" : "4";
        options["plateMaterial"] = plate == "green" ? 2 : plate == "amber" ? 3 : plate == "matte" ? 1 : 0;
        options["cncMaterial"] = cnc == "raw" ? 1 : 0;
        options["bloom"] = !industrial && field(q, "bloom").asBool();
        p.applyJson(options, hardwareRt);
    };
    configure(primary, preview ? aux : main, preview);
    configure(sensor, aux, true);
    const auto &cfg = field(settings, "industrial");
    sensorWidth = std::clamp(field(cfg, "width").asInt(1440), 64, 1440);
    sensorHeight = std::clamp(field(cfg, "height").asInt(1080), 64, 1080);
    sensorFps = field(cfg, "enabled").asBool() ? std::clamp(field(cfg, "targetFps").asInt(60), 1, 120) : 0;
}
} // namespace render
