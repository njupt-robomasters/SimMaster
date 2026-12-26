#include "props.hpp"

#include <algorithm>
#include <cmath>

namespace {
constexpr double pi = 3.141592653589793;

// The Web simulation has already solved IK. Applying the pose through setPose()
// would solve it again, losing manual overrides of individual joint angles.
void readCoreSnapshot(Core &core, const render::json::Value &params, const std::string &key) {
    core = Core(core.team);
    if (const auto *v = params.find(key + "Level")) core.level = std::clamp(v->asInt(), 0, 4);
    if (const auto *v = params.find(key + "Stage")) core.stage = std::clamp(v->asInt(), 0, 8);
    if (const auto *v = params.find(key + "Target")) core.target = std::clamp(v->asInt(), -90, 90);
    if (const auto *v = params.find(key + "Pose"); v && v->asArray().size() == core.pose.size()) {
        for (size_t i = 0; i < core.pose.size(); ++i) core.pose[i] = v->asArray()[i].asDouble(core.pose[i]);
    }
    if (const auto *v = params.find(key + "Color"); v && v->asArray().size() == core.color.size()) {
        for (size_t i = 0; i < core.color.size(); ++i) core.color[i] = std::clamp(v->asArray()[i].asInt(), 0, 4);
    }
    if (const auto *v = params.find(key + "JointDegrees"); v && v->asArray().size() == 6) {
        const auto &joints = v->asArray();
        core.turn = joints[0].asDouble();
        core.value[Core::Shoulder] = joints[1].asDouble();
        core.value[Core::Elbow] = joints[2].asDouble();
        core.value[Core::Wrist] = joints[3].asDouble();
        core.transfer = joints[4].asDouble();
        core.spin = joints[5].asDouble();
    }
    if (const auto *v = params.find(key + "Tracks"); v && v->asArray().size() == 3) {
        core.value[Core::Lift] = v->asArray()[0].asDouble();
        core.value[Core::Pitch] = v->asArray()[1].asDouble();
        core.value[Core::Roll] = v->asArray()[2].asDouble();
    }
}
} // namespace

int PropState::applyDamage(const std::string &kind, int side, int damage) {
    if (authoritative) return -1;
    side = std::clamp(side, 0, 1);
    damage = std::max(0, damage);
    if (kind == "base") {
        base[side].hp = std::max(0, base[side].hp - damage);
        return base[side].hp;
    }
    if (kind == "outpost") {
        outpost[side].hp = std::max(0, outpost[side].hp - damage);
        if (outpost[side].hp == 0) outpost[side].spinning = false;
        return outpost[side].hp;
    }
    return -1;
}

render::json::Value PropState::toJson() const {
    using namespace render::json;
    Object root;
    root["authoritative"] = authoritative;
    root["tab"] = tab;
    root["team"] = team;
    root["energySpec"] = energySpec;
    root["energyBig"] = energyBig;
    root["energyRunning"] = energyRunning;
    root["runeAngle"] = angle;
    root["reverse"] = reverse;
    root["difficulty"] = difficulty;
    root["locked"] = locked();
    root["inStepMode"] = inStepMode();
    root["canStep"] = canStep();
    const auto [curStep, totStep] = stepProgress();
    root["stepCurrent"] = curStep;
    root["stepTotal"] = totStep;

    Array bases, stations, energies, outposts, cores;
    for (int s = 0; s < 2; ++s) {
        Object b;
        b["hp"] = base[s].hp;
        b["opening"] = base[s].opening;
        b["offsetMm"] = base[s].offsetMm;
        bases.push_back(std::move(b));

        Object st;
        st["door"] = station[s].door;
        st["status"] = station[s].status;
        stations.push_back(std::move(st));

        Object e;
        e["custom"] = energy[s].custom;
        e["stage"] = energy[s].stage;
        e["mask"] = energy[s].mask;
        e["completed"] = energy[s].completed;
        e["large"] = energy[s].large;
        e["action"] = energy[s].action;
        e["waiting"] = energy[s].waiting;
        e["progress"] = energy[s].progress;
        e["center"] = energy[s].custom ? energy[s].center : (energy[s].stage != 0 ? 1 : 0);
        Array bl;
        for (int i = 0; i < 5; ++i) {
            int val = energy[s].custom ? energy[s].blades[i]
                    : (energy[s].stage == 2 || energy[s].stage == 3) ? 4
                    : (energy[s].completed & (1 << i)) ? 3
                    : (energy[s].mask & (1 << i)) ? ((authoritativeRune ? energy[s].large : energyBig) ? 2 : 1)
                    : 0;
            bl.push_back(val);
        }
        e["blades"] = std::move(bl);
        energies.push_back(std::move(e));

        Object o;
        o["hp"] = outpost[s].hp;
        o["color"] = outpost[s].color;
        o["spinning"] = outpost[s].spinning;
        o["reverse"] = outpost[s].reverse;
        o["angle"] = outpost[s].angle;
        o["angularSpeed"] = .8 * pi * outpost[s].normalizedSpeed;
        outposts.push_back(std::move(o));

        Object c;
        c["level"] = core[s].level;
        c["stage"] = core[s].stage;
        c["target"] = core[s].target;
        c["residual"] = core[s].residual;
        Array col, mod, pos, trk;
        for (int i = 0; i < 3; ++i) { col.push_back(core[s].color[i]); mod.push_back(core[s].mode[i]); }
        for (int i = 0; i < 6; ++i) pos.push_back(core[s].pose[i]);
        for (int i = Core::Lift; i < Core::Count; ++i) trk.push_back(core[s].value[i]);
        c["color"] = std::move(col);
        c["mode"] = std::move(mod);
        c["pose"] = std::move(pos);
        c["tracks"] = std::move(trk);
        const auto &arm = core[s];
        c["jointDegrees"] = Array{arm.turn, arm.value[Core::Shoulder], arm.value[Core::Elbow],
                                  arm.value[Core::Wrist], arm.transfer, arm.spin};
        cores.push_back(std::move(c));
    }
    root["base"] = std::move(bases);
    root["station"] = std::move(stations);
    root["energy"] = std::move(energies);
    root["outpost"] = std::move(outposts);
    root["core"] = std::move(cores);
    return Value(std::move(root));
}

void PropState::applyJson(const render::json::Value &params) {
    if (!params.isObject()) return;
    const auto *source = params.find("authoritative");
    // Older engines sent both outpost angles and the rune direction in every full frame.
    // Their separate HIL position updates do not include runeDirection.
    const bool snapshot = source ? source->asBool() : params.find("runeDirection") &&
        params.find("redOutpostAngle") && params.find("blueOutpostAngle");
    if (authoritative && !snapshot) return;
    if (snapshot) {
        authoritative = true;
        if (const auto *v = params.find("runeLarge")) energyBig = v->asBool();
        energySpec = energyBig ? 1 : 0;
    }
    if (auto *t = params.find("tab")) tab = std::clamp(t->asInt(tab), 0, 4);
    if (auto *s = params.find("team")) team = std::clamp(s->asInt(team), 0, 1);

    if (auto *act = params.find("action"); !snapshot && act && act->isString()) {
        const auto &a = act->asString();
        if (a == "resetAll") { reset(); return; }
        if (a == "matchReset") { matchReset(); return; }
        if (a == "resetDevice") { resetObject(tab); return; }
        if (tab == 2 && authoritativeRune) return;
        if (a == "interactStep") { interact(false); return; }
        if (a == "nextStep") { nextStep(); return; }
        if (a == "interactAuto") { interact(true); return; }
        if (a == "resumeAuto") { resumeAuto(); return; }
    }

    if (auto *spec = params.find("spec"); !snapshot && spec && spec->isString()) {
        configure(spec->asString());
        return;
    }

    const auto *reset = params.find("resetPhase");
    const bool resetPhase = snapshot || (reset && reset->asBool());
    if (auto *phase = params.find("runeAngle")) {
        const double target = phase->asDouble(angle);
        const auto previousFrequency = runeFrequency;
        if (auto *v = params.find("runeAmplitude")) runeAmplitude = v->asDouble(0);
        if (auto *v = params.find("runeFrequency")) runeFrequency = v->asDouble(0);
        if (auto *v = params.find("runeDirection")) {
            energyRunning = v->asInt(0) != 0;
            reverse = v->asInt(0) < 0;
        }
        if (!authoritativeRune || resetPhase || !energyRunning) {
            angle = target;
            phaseError = 0;
        } else {
            phaseError = std::remainder(target - angle, 2 * pi);
        }
        if (auto *v = params.find("runeTime")) {
            const double targetTime = v->asDouble(0);
            if (!authoritativeRune || resetPhase || !energyRunning || previousFrequency != runeFrequency) {
                energyTime = targetTime;
                timeError = 0;
            } else {
                timeError = targetTime - energyTime;
            }
        }
        authoritativeRune = true;
        for (int side = 0; side < 2; ++side) {
            const std::string prefix = side == 0 ? "redRune" : "blueRune";
            auto &face = energy[side];
            face.custom = false;
            const auto *stepping = params.find(prefix + "Stepping");
            face.waiting = stepping && stepping->asBool();
            if (auto *v = params.find(prefix + "Stage")) face.stage = v->asInt(0);
            if (auto *v = params.find(prefix + "Mask")) face.mask = v->asInt(0);
            if (auto *v = params.find(prefix + "Completed")) face.completed = v->asInt(0);
            if (auto *v = params.find(prefix + "Groups")) face.progress = v->asInt(0);
            if (auto *v = params.find(prefix + "Large")) face.large = v->asBool();
            face.action = face.waiting ? (face.large ? 5 : 4) : 0;
        }
    }

    // Scoreboard two-way HP & outpost ownership sync + Tech Core live mid-demo overrides apply immediately even while stepping/running!
    if (auto *v = params.find("redBaseHp")) { base[0].hp = std::clamp(v->asInt(base[0].hp), 0, 10000); base[0].preset = -1; }
    if (auto *v = params.find("blueBaseHp")) { base[1].hp = std::clamp(v->asInt(base[1].hp), 0, 10000); base[1].preset = -1; }
    if (auto *v = params.find("redOutpostHp")) { outpost[0].hp = std::clamp(v->asInt(outpost[0].hp), 0, 1000); outpost[0].preset = -1; }
    if (auto *v = params.find("blueOutpostHp")) { outpost[1].hp = std::clamp(v->asInt(outpost[1].hp), 0, 1000); outpost[1].preset = -1; }
    if (auto *v = params.find("redOutpostColor")) { outpost[0].color = std::clamp(v->asInt(outpost[0].color), 0, 1); outpost[0].preset = -1; }
    if (auto *v = params.find("blueOutpostColor")) { outpost[1].color = std::clamp(v->asInt(outpost[1].color), 0, 1); outpost[1].preset = -1; }
    for (int side = 0; side < 2; ++side) {
        const std::string prefix = side == 0 ? "red" : "blue";
        auto &o = outpost[side];
        if (snapshot) {
            readCoreSnapshot(core[side], params, prefix + "Core");
            o.setSpin(0);
        }
        if (auto *v = params.find(prefix + "OutpostSpin")) {
            const bool wasSpinning = o.spinning;
            const double previousTime = o.runTime;
            o.setSpin(std::clamp(v->asInt(0), 0, 2));
            if (const auto *clock = params.find(prefix + "OutpostRunTime"); clock && o.spinning) {
                const double t = std::clamp(clock->asDouble(0), 0., 5.);
                o.runTime = !o.synchronized || resetPhase || !wasSpinning ? t : previousTime;
                o.clockError = t - o.runTime;
                o.normalizedSpeed *= o.runTime / 5.;
            }
        }
        if (const auto *speed = params.find(prefix + "OutpostAngularSpeed")) {
            o.normalizedSpeed = speed->asDouble() / (.8 * pi);
            o.reverse = o.normalizedSpeed < 0;
        }
        if (auto *v = params.find(prefix + "OutpostAngle")) {
            const double target = v->asDouble(o.angle);
            if (!o.synchronized || resetPhase || !o.spinning) {
                o.angle = target;
                o.phaseError = 0;
            } else {
                o.phaseError = std::remainder(target - o.angle, 2 * pi);
            }
            o.synchronized = true;
        }
        if (auto *v = params.find(prefix + "OutpostBrake"); v && v->asBool()) o.spinning = false;
        if (auto *v = params.find(prefix + "BaseOpenSmooth"); v && v->asBool() && base[side].opening < 1.)
            base[side].direction = 1;
    }
    if (auto *v = params.find("redBaseOpening")) {
        const double d = v->asDouble(base[0].opening);
        if (std::isfinite(d)) { base[0].opening = std::clamp(d, 0.0, 1.0); base[0].direction = 0; base[0].preset = -1; }
    }
    if (auto *v = params.find("blueBaseOpening")) {
        const double d = v->asDouble(base[1].opening);
        if (std::isfinite(d)) { base[1].opening = std::clamp(d, 0.0, 1.0); base[1].direction = 0; base[1].preset = -1; }
    }
    if (auto *v = params.find("redBaseOffsetMm")) {
        const double d = v->asDouble(base[0].offsetMm);
        if (std::isfinite(d)) { base[0].offsetMm = std::clamp(d, -280.0, 280.0); base[0].preset = -1; }
    }
    if (auto *v = params.find("blueBaseOffsetMm")) {
        const double d = v->asDouble(base[1].offsetMm);
        if (std::isfinite(d)) { base[1].offsetMm = std::clamp(d, -280.0, 280.0); base[1].preset = -1; }
    }
    if (auto *v = params.find("redStationDoor")) {
        const double d = v->asDouble(station[0].door);
        if (std::isfinite(d)) { station[0].door = std::clamp(d, 0.0, 1.0); station[0].direction = 0; station[0].preset = -1; }
    }
    if (auto *v = params.find("blueStationDoor")) {
        const double d = v->asDouble(station[1].door);
        if (std::isfinite(d)) { station[1].door = std::clamp(d, 0.0, 1.0); station[1].direction = 0; station[1].preset = -1; }
    }

    if (snapshot) return;

    auto finiteClamp = [](const render::json::Value *val, double fallback, double lo, double hi) -> double {
        if (!val) return fallback;
        const double d = val->asDouble(fallback);
        return std::isfinite(d) ? std::clamp(d, lo, hi) : fallback;
    };

    auto &cLive = core[team];
    bool coreEditedLive = false;
    if (auto *v = params.find("coreTarget")) {
        const double t = finiteClamp(v, cLive.target, -90.0, 90.0);
        cLive.target = int(std::round(t / 5.0)) * 5;
        cLive.preset = -1;
        coreEditedLive = true;
    }
    if (auto *v = params.find("corePoseIndex")) {
        const int idx = std::clamp(v->asInt(0), 0, 5);
        if (auto *val = params.find("corePoseValue")) {
            const double pv = val->asDouble(0.0);
            if (std::isfinite(pv)) {
                cLive.setPose(idx, std::clamp(pv, Core::lower[idx], Core::upper[idx]));
                coreEditedLive = true;
            }
        }
    }
    if (coreEditedLive && cLive.level != 0) cLive.advance(0);

    if (auto *v = params.find("baseOpening")) {
        auto &b = base[team];
        b.opening = finiteClamp(v, b.opening, 0.0, 1.0);
        b.direction = 0;
        b.preset = -1;
    }
    if (locked()) return;

    if (auto *v = params.find("energySpec")) {
        energySpec = std::clamp(v->asInt(energySpec), 0, 1);
        energyBig = (energySpec != 0);
    }
    if (auto *v = params.find("difficulty")) difficulty = std::clamp(v->asInt(difficulty), 0, 3);
    if (auto *v = params.find("energyMotion")) {
        const int m = std::clamp(v->asInt(0), 0, 2);
        energyRunning = (m != 0);
        if (m) reverse = (m == 1) != bool(team);
    }

    auto &b = base[team];
    if (auto *v = params.find("baseHp")) { b.hp = std::clamp(v->asInt(b.hp), 0, 10000); b.preset = -1; }
    if (auto *v = params.find("baseOffsetMm")) { b.offsetMm = finiteClamp(v, b.offsetMm, -280.0, 280.0); b.preset = -1; }

    auto &st = station[team];
    if (auto *v = params.find("stationDoor")) { st.door = finiteClamp(v, st.door, 0.0, 1.0); st.direction = 0; st.preset = -1; }

    auto &e = energy[team];
    if (auto *v = params.find("energyCenter")) { e.custom = true; e.center = std::clamp(v->asInt(e.center), 0, 1); }
    if (auto *v = params.find("energyBlades"); v && v->isArray() && v->asArray().size() == 5) {
        e.custom = true;
        for (int i = 0; i < 5; ++i) e.blades[i] = std::clamp(v->asArray()[i].asInt(0), 0, 4);
    }

    auto &o = outpost[team];
    if (auto *v = params.find("outpostAngle")) { o.angle = v->asDouble(o.angle); o.setSpin(0); }
    if (auto *v = params.find("outpostHp")) { o.hp = std::clamp(v->asInt(o.hp), 0, 1000); o.preset = -1; }
    if (auto *v = params.find("outpostColor")) { o.color = std::clamp(v->asInt(o.color), 0, 1); o.preset = -1; }
    if (auto *v = params.find("outpostSpin")) o.setSpin(std::clamp(v->asInt(0), 0, 2));

    auto &c = core[team];
    if (auto *v = params.find("coreColor"); v && v->isArray() && v->asArray().size() == 3) {
        for (int i = 0; i < 3; ++i) c.color[i] = std::clamp(v->asArray()[i].asInt(0), 0, 4);
    }
    if (auto *v = params.find("coreScaleMode")) {
        const int m = std::clamp(v->asInt(0), 0, 2);
        c.mode[0] = std::array{0, 5, 6}[m];
    }
    if (auto *v = params.find("coreTrackIndex")) {
        const int idx = std::clamp(v->asInt(0), 0, 2);
        if (auto *val = params.find("coreTrackValue")) {
            const int tr = Core::Lift + idx;
            const double lo = (tr == Core::Lift || tr == Core::Pitch) ? 0.0 : -90.0;
            const double hi = (tr == Core::Lift) ? 100.0 : 90.0;
            const double tv = val->asDouble(0.0);
            if (std::isfinite(tv)) c.edit(tr, std::clamp(tv, lo, hi));
        }
    }
}
