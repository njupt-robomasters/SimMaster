#include "payload.hpp"
#include <algorithm>
#include <cmath>

namespace simrender {

std::vector<RobotRenderState> parseRobotsJson(const json::Value &params) {
    std::vector<RobotRenderState> out;
    const auto *arr = params.find("robots");
    if (!arr || !arr->isArray()) return out;
    auto safeF = [](const json::Value *v, float fb) -> float {
        if (!v) return fb;
        const double d = v->asDouble(fb);
        return std::isfinite(d) ? static_cast<float>(d) : fb;
    };
    for (const auto &item : arr->asArray()) {
        if (!item.isObject()) continue;
        RobotRenderState r;
        if (auto *id = item.find("id")) r.id = id->asString();
        if (auto *profile = item.find("profileId")) r.profileId = profile->asString();
        if (auto *joints = item.find("jointPositions")) {
            for (const auto &value : joints->asArray()) {
                if (r.jointPositions.size() == 64) break;
                r.jointPositions.push_back(safeF(&value, 0.f));
            }
        }
        if (auto *tm = item.find("team")) r.team = tm->asInt(0) ? 1 : 0;
        if (auto *vis = item.find("visible")) r.visible = vis->asBool(true);
        if (auto *lo = item.find("lightsOn")) r.lightsOn = lo->asBool(true);
        if (auto *hpFlag = item.find("hidePitchInFpv")) r.hidePitchInFpv = hpFlag->asBool(false);
        if (auto *shb = item.find("showHealthBar")) r.showHealthBar = shb->asBool(false);
        if (auto *un = item.find("unitNumber")) r.unitNumber = std::clamp(un->asInt(3), 0, 9);
        r.hp = std::max(0.f, safeF(item.find("hp"), 200.f));
        r.maxHp = std::max(1.f, safeF(item.find("maxHp"), 200.f));
        r.hpRatio = std::clamp(safeF(item.find("hpRatio"), r.hp / r.maxHp), 0.f, 1.f);
        r.respawnProgress = std::clamp(safeF(item.find("respawnProgress"), 0.f), 0.f, 1.f);
        if (const auto *state = item.find("ledState")) {
            const int encoded = state->asInt(0);
            if (encoded >= 0 && encoded <= int(RobotLedState::Penalty))
                r.ledState = static_cast<RobotLedState>(encoded);
        }
        if (r.hp <= 0.f) r.lightsOn = false;
        if (auto *cp = item.find("chassisPos"); cp && cp->isArray() && cp->asArray().size() == 3) {
            for (int k = 0; k < 3; ++k)
                r.chassisPos[k] = std::clamp(safeF(&cp->asArray()[k], r.chassisPos[k]), -100000.f, 100000.f);
        }
        r.chassisYaw = safeF(item.find("chassisYaw"), 0.f);
        r.chassisPitch = safeF(item.find("chassisPitch"), 0.f);
        r.chassisRoll = safeF(item.find("chassisRoll"), 0.f);
        if (auto *lm = item.find("linkMatrices"); lm && lm->isObject()) {
            for (const auto &[k, val] : lm->asObject()) {
                if (!val.isArray() || val.asArray().size() != 12) continue;
                std::array<float, 12> mat{};
                bool ok = true;
                for (int i = 0; i < 12; ++i) {
                    const double d = val.asArray()[i].asDouble(0.0);
                    if (!std::isfinite(d)) { ok = false; break; }
                    mat[i] = static_cast<float>(d);
                }
                if (ok) r.linkMatrices[k] = mat;
            }
        }
        out.push_back(std::move(r));
    }
    return out;
}

void parsePackedActiveProjectiles(const json::Value *arr, std::vector<ProjectileRenderState> &out) {
    out.clear();
    if (!arr || !arr->isArray()) return;
    const auto &elems = arr->asArray();
    const size_t count = std::min<size_t>(elems.size() / 8, 1756);
    out.reserve(count);
    auto safeF = [](const json::Value &v, float fallback) -> float {
        const double d = v.asDouble(fallback);
        return std::isfinite(d) ? static_cast<float>(d) : fallback;
    };
    for (size_t i = 0; i < count; ++i) {
        const size_t base = i * 8;
        ProjectileRenderState p;
        p.position = {
            std::clamp(safeF(elems[base + 0], 0.f), -100000.f, 100000.f),
            std::clamp(safeF(elems[base + 1], 0.f), -100000.f, 100000.f),
            std::clamp(safeF(elems[base + 2], 0.f), -100000.f, 100000.f)
        };
        p.velocity = {
            safeF(elems[base + 3], 0.f),
            safeF(elems[base + 4], 0.f),
            safeF(elems[base + 5], 0.f)
        };
        p.radius = 0.0084f;
        p.ageSeconds = std::clamp(safeF(elems[base + 6], 0.f), 0.f, 120.f);
        p.impactAge = safeF(elems[base + 7], -1.f);
        p.restingAgeSeconds = 0.f;
        p.sleeping = false;
        out.push_back(p);
    }
}

void parseRestingSlots(const json::Value *arr, const std::function<void(unsigned, ProjectileRenderState)> &store) {
    if (!arr || !arr->isArray()) return;
    const auto &elems = arr->asArray();
    const size_t count = elems.size() / 5;
    auto safeF = [](const json::Value &v, float fallback) -> float {
        const double d = v.asDouble(fallback);
        return std::isfinite(d) ? static_cast<float>(d) : fallback;
    };
    for (size_t i = 0; i < count; ++i) {
        const size_t base = i * 5;
        const double raw = elems[base].asDouble(-1);
        if (!(raw >= 0 && raw < MaxRestingSlots) || std::floor(raw) != raw) continue;
        const size_t offset = base + 1;
        ProjectileRenderState p;
        for (size_t axis = 0; axis < 3; ++axis)
            p.position[axis] = std::clamp(safeF(elems[offset + axis], 0.f), -100000.f, 100000.f);
        p.radius = 0.0084f;
        p.ageSeconds = std::clamp(safeF(elems[offset + 3], 0.f), 0.f, 120.f);
        p.sleeping = true;
        store(static_cast<unsigned>(raw), p);
    }
}

void parsePackedDebugLines(const json::Value *arr, std::vector<DebugIndicatorLine> &out) {
    out.clear();
    if (!arr || !arr->isArray()) return;
    const auto &elems = arr->asArray();
    const size_t count = std::min<size_t>(elems.size() / 12, 4096);
    out.reserve(count);
    auto safeF = [](const json::Value &v, float fallback) -> float {
        const double d = v.asDouble(fallback);
        return std::isfinite(d) ? static_cast<float>(d) : fallback;
    };
    for (size_t i = 0; i < count; ++i) {
        const size_t base = i * 12;
        DebugIndicatorLine line;
        for (int k = 0; k < 3; ++k) {
            line.p0[k] = std::clamp(safeF(elems[base + k], 0.f), -100000.f, 100000.f);
            line.p1[k] = std::clamp(safeF(elems[base + 3 + k], 0.f), -100000.f, 100000.f);
        }
        for (int k = 0; k < 4; ++k)
            line.color[k] = std::clamp(safeF(elems[base + 6 + k], 1.f), 0.f, 1.f);
        line.widthPx = std::clamp(safeF(elems[base + 10], 2.f), 0.5f, 24.f);
        line.style = std::clamp(safeF(elems[base + 11], 0.f), 0.f, 3.f);
        out.push_back(line);
    }
}

json::Value shmDescriptor(const platform::SharedFramebuffer &shm, uint32_t seq) {
    json::Object o;
    o["seq"] = seq;
    o["name"] = shm.name();
    o["width"] = shm.width();
    o["height"] = shm.height();
    o["stride"] = shm.stride();
    o["format"] = "BGRA8";
    o["slotBytes"] = shm.slotBytes();
    return json::Value(std::move(o));
}

} // namespace simrender
