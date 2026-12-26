#include "props.hpp"
#include "core_clearance.hpp"
#include <algorithm>
#include <cmath>
#include <random>
#include <sstream>
#include <stdexcept>

namespace {
constexpr double pi = 3.141592653589793;
// Correct over several display frames. Bound against the actual integrated
// step so jitter can never reverse even the slowest part of the big rune.
double correction(double &error, double step, double dt) {
    const double limit = std::abs(step) * .12;
    const double change = std::clamp(error * -std::expm1(-dt / .22), -limit, limit);
    error -= change;
    return change;
}
double curve(double t, double begin, double duration) {
    double u = std::clamp((t - begin) / duration, 0., 1.);
    return u * u * (3 - 2 * u);
}
void slide(double &position, int &direction, double seconds) {
    if (!direction) return;
    position = std::clamp(position + direction * seconds * .5, 0., 1.);
    if (position < 1e-9 || position > 1. - 1e-9) {
        position = std::round(position);
        direction = 0;
    }
}
} // namespace

void EnergyLights::select(int state) {
    if (action) return;
    custom = waiting = false;
    preset = state;
    elapsed = 0;
    action = state >= 4 ? state : 0;
    progress = completed = mask = 0;
    stage = state == 1 || state >= 4 ? 1 : state;
    if (stage == 1) mask = (1 << order[0]) | (state == 5 ? (1 << order[2]) : 0);
    if (stage == 2) progress = 5;
}

void EnergyLights::advance(double dt) {
    if (!action || waiting) return;
    elapsed += dt;
    progress = std::min(5, int((elapsed + 1e-9) / .8));
    completed = 0;
    for (int index = 0; index < progress; ++index) completed |= 1 << order[index];
    if (progress == 5) {
        stage = 2;
        action = 0;
        mask = 0;
        return;
    }
    mask = 1 << order[progress];
    if (action == 5) mask |= 1 << order[(progress + 2) % 5];
}

void Core::edit(int track, double amount) {
    manual |= 1u << track;
    value[track] = amount;
    preset = -1;
}

void Core::setPose(int index, double amount) {
    pose.at(index) = std::clamp(amount, lower[index], upper[index]);
    goal.at(index) = pose.at(index);
    manualPose = true;
    preset = -1;
    solve();
}

void Core::solve() {
    core_ik::Pose joints{};
    residual = core_ik::solve(pose, joints, team);
    turn = joints[0] / core_ik::radians;
    for (int index = 0; index < 3; ++index) value[index] = joints[index + 1] / core_ik::radians;
    transfer = joints[4] / core_ik::radians;
    spin = joints[5] / core_ik::radians;
}

int Core::tick(double angle) {
    return std::clamp(int(std::floor((angle + 90) / 5 + .5)), 0, 36);
}

void Core::advance(double dt) {
    if (!level) return;
    elapsed += dt;
    if (pauseAt > 0) elapsed = std::min(elapsed, pauseAt);
    const double t = elapsed + 1e-9;
    const double confirm = level == 1 ? 4. : level == 2 ? 5.2 : 8.4;
    const double retract = curve(t, confirm + 1.4, 1.8);
    const double reach = curve(t, 0, 1.8) * (1 - retract);
    constexpr core_ik::Pose home{-200, 200, 800, 0, 90, 0};
    if (!manualPose) {
        for (int i = 0; i < 6; ++i) pose[i] = home[i] + (goal[i] - home[i]) * reach;
        turn = destination[0] * reach;
        for (int i = 0; i < 3; ++i) value[i] = destination[i + 1] * reach;
        transfer = destination[4] * reach;
        spin = destination[5] * reach;
    } else {
        solve();
    }
    auto drive = [&](Track key, double v) {
        if (!(manual & (1u << key))) value[key] = v;
    };
    drive(Lift, level >= 2 ? 100 * curve(t, 3.6, 1.) * (1 - curve(t, confirm + 2.6, .6)) : 0.);
    drive(Pitch, level >= 3 ? 90 * curve(t, 4.8, 1.15) * (1 - curve(t, confirm + 2., .6)) : 0.);
    drive(Roll, level >= 3 ? target * curve(t, 6.2, 1.1) * (1 - curve(t, confirm + 1.4, .6)) : 0.);
    if (t >= confirm + 3.2) {
        *this = Core(team);
    } else if (t >= confirm) stage = 8;
    else if (t < 1.8) stage = 1;
    else if (t < 3.4) stage = 2;
    else if (level == 1 || value[Lift] < 99.999) stage = 3;
    else if (level == 2 || value[Pitch] < 89.999) stage = 4;
    else if (t < 6.2) stage = 5;
    else stage = t >= 6.2 && std::abs(value[Roll] - target) <= .5 ? 7 : 6;
}

void PropState::advance(double seconds) {
    if (seconds <= 0) return;
    time += seconds;
    if (energyRunning) {
        const double frequency = authoritativeRune ? runeFrequency : (energyBig ? 1.942 : 0.);
        const double amplitude = authoritativeRune ? runeAmplitude : .9;
        const double delta = frequency <= 0 ? seconds * pi / 3. : (2.090 - amplitude) * seconds +
            amplitude / frequency * (std::cos(frequency * energyTime) - std::cos(frequency * (energyTime + seconds)));
        angle += (reverse ? -delta : delta) + correction(phaseError, delta, seconds);
        energyTime += seconds + correction(timeError, seconds, seconds);
    }
    for (int side = 0; side < 2; ++side) {
        if (!authoritativeRune) energy[side].advance(seconds);
        auto &b = base[side];
        slide(b.opening, b.direction, seconds);
        slide(station[side].door, station[side].direction, seconds);
        auto &o = outpost[side];
        if (o.hp <= 0) o.spinning = false;
        if (o.spinning) {
            const double direction = o.reverse ? -1. : 1.;
            const double ramp = std::min(seconds, 5. - o.runTime);
            const double distance = ramp * (o.runTime + .5 * ramp) / 5. + (seconds - ramp);
            o.runTime = std::min(5., o.runTime + seconds + correction(o.clockError, seconds, seconds));
            o.normalizedSpeed = direction * o.runTime / 5.;
            const double delta = .8 * pi * direction * distance;
            o.angle += delta + correction(o.phaseError, delta, seconds);
        } else if (o.normalizedSpeed != 0.) {
            // Integrate constant deceleration up to the exact stopping instant, even on long frames.
            constexpr double brakeTime = 1.5;
            const double before = o.normalizedSpeed;
            const double remaining = std::abs(before) * brakeTime;
            const double dt = std::min(seconds, remaining);
            o.normalizedSpeed = std::copysign((remaining - dt) / brakeTime, before);
            o.angle += .8 * pi * (before + o.normalizedSpeed) * .5 * dt;
        }
        core[side].advance(seconds);
    }
}

void PropState::resetObject(int object) {
    if (object == 0) base[team] = {};
    if (object == 1) station[team] = {};
    if (object == 2) {
        energy[team] = {};
        energyRunning = true;
        angle = energyTime = 0;
        authoritativeRune = false;
        phaseError = timeError = 0;
        reverse = energyBig = false;
        energySpec = 0;
    }
    if (object == 3) outpost[team] = Outpost(team);
    if (object == 4) {
        if (core[team].level == 4) core[1 - team] = Core(1 - team);
        core[team] = Core(team);
    }
}

void PropState::assemble(int level) {
    if (core[team].level || (level == 4 && core[1 - team].level)) return;
    auto sample = [&](int lo, int hi) { return double(lo + int(random() % unsigned(hi - lo + 1))); };
    auto sampleCone = [&](double &yaw, double &pitch, double &roll, int yawLo, int yawHi, int pitchLo, int pitchHi) {
        for (;;) {
            yaw = sample(yawLo, yawHi);
            pitch = sample(pitchLo, pitchHi);
            roll = sample(-45, 45);
            if (std::sin(pitch * core_ik::radians) * std::cos(yaw * core_ik::radians) > .505) return;
        }
    };
    auto plan = [](Core &c) {
        c.destination = {};
        c.residual = core_ik::solve(c.goal, c.destination, c.team);
        for (auto &angle : c.destination) angle /= core_ik::radians;
        return c.residual < .1;
    };
    Core own(team), other(1 - team);
    own.level = own.preset = level;
    const int maxAttempts = level == 4 ? 8192 : 4096;
    for (int attempt = 0; attempt < maxAttempts; ++attempt) {
        own.goal = {sample(-100, 0), sample(100, 300), sample(500, 700), 0, 90, 0};
        if (level >= 2) sampleCone(own.goal[3], own.goal[4], own.goal[5], -90, 90, 0, 90);
        if (level >= 3) own.target = int(sample(-6, 18)) * 5;
        if (!plan(own)) continue;
        if (level < 4) {
            auto candidate = core;
            candidate[team] = own;
            if (!clearance::trajectory(candidate)) continue;
            core = candidate;
            break;
        }
        if (!clearance::trajectorySingle(own)) continue;
        bool found = false;
        for (int sub = 0; sub < 256; ++sub) {
            other = own;
            other.team = 1 - team;
            other.partner = true;
            other.target = int(sample(-6, 18)) * 5;
            double gap = sample(250, 400);
            for (int i = 0; i < 2; ++i) {
                const auto &axis = i ? core_ik::localY[team] : core_ik::localX[team];
                double delta = 0;
                for (int j = 0; j < 3; ++j)
                    delta += 1000 * (core_ik::socketFace[team][j] - core_ik::socketFace[1 - team][j]) * axis[j];
                other.goal[i] = (i ? 400 + gap : -400) - own.goal[i] - delta;
            }
            double partnerYaw = 0;
            sampleCone(partnerYaw, other.goal[4], other.goal[5], 30, 59, 65, 90);
            other.goal[3] = -180 + partnerYaw;
            if (!plan(other)) continue;
            auto otherPeak = other;
            otherPeak.advance(2.);
            if (!clearance::clearArm(clearance::bounds(otherPeak), otherPeak)) continue;
            auto candidate = core;
            candidate[team] = own;
            candidate[1 - team] = other;
            if (!clearance::trajectory(candidate)) continue;
            core = candidate;
            found = true;
            break;
        }
        if (found) break;
    }
    if (!core[team].level) throw std::runtime_error("No reachable assembly pose");
    for (auto &c : core) c.advance(0);
}

bool PropState::locked() const {
    switch (tab) {
    case 0: return base[team].direction != 0;
    case 1: return station[team].direction != 0;
    case 2: return energy[team].action != 0;
    case 3: return false;
    default: return core[team].level != 0;
    }
}

bool PropState::isAnimating() const {
    for (int s = 0; s < 2; ++s) {
        if (core[s].level != 0 && (core[s].pauseAt <= 0. || core[s].elapsed + 1e-4 < core[s].pauseAt))
            return true;
        if ((!outpost[s].spinning && outpost[s].normalizedSpeed != 0.) || base[s].direction != 0 || station[s].direction != 0)
            return true;
        if (energy[s].action != 0 && !energy[s].waiting)
            return true;
    }
    return false;
}

bool PropState::canStep() const {
    if (tab == 2) return energy[team].action && energy[team].waiting;
    auto &c = core[team];
    return tab == 4 && c.level && c.pauseAt > 0 && c.elapsed >= c.pauseAt;
}

bool PropState::inStepMode() const {
    if (tab == 2) return energy[team].action && energy[team].waiting;
    return tab == 4 && core[team].level && core[team].pauseAt > 0;
}

std::pair<int, int> PropState::stepProgress() const {
    if (tab == 2) return {std::min(5, energy[team].progress + 1), 5};
    if (tab == 4) {
        const auto &c = core[team];
        const int total = c.level == 1 ? 2 : c.level == 2 ? 3 : 5;
        int current = total;
        if (c.pauseAt > 0) {
            if (c.pauseAt <= 1.85) current = 1;
            else if (c.pauseAt <= 3.45) current = 2;
            else if (c.pauseAt <= 4.65) current = 3;
            else if (c.pauseAt <= 5.96) current = 4;
            else current = 5;
        }
        return {std::min(current, total), total};
    }
    return {0, 0};
}

void PropState::interact(bool automatic) {
    if (locked()) return;
    play(1 + (tab == 2 ? energySpec : difficulty));
    if (automatic) return;
    if (tab == 2) energy[team].waiting = true;
    if (tab == 4)
        for (auto &c : core)
            if (c.team == team || c.level == 4) c.pauseAt = 1.8;
}

void PropState::nextStep() {
    if (!canStep()) return;
    if (tab == 2) {
        auto &e = energy[team];
        e.waiting = false;
        e.advance(.8);
        e.waiting = e.action != 0;
        return;
    }
    for (auto &c : core) {
        if (c.team != team && c.level != 4) continue;
        if (c.stage == 2) c.pauseAt = 3.4;
        else if (c.stage == 3 && c.level >= 2) c.pauseAt = 4.6;
        else if (c.stage == 4 && c.level >= 3) c.pauseAt = 5.95;
        else if (c.stage == 5) c.pauseAt = 7.3;
        else {
            c.pauseAt = 0;
            c.elapsed = c.level == 1 ? 4. : c.level == 2 ? 5.2 : 8.4;
        }
    }
}

void PropState::resumeAuto() {
    if (!inStepMode()) return;
    if (tab == 2) {
        energy[team].waiting = false;
        return;
    }
    for (auto &c : core) {
        if (c.team != team && c.level != 4) continue;
        c.pauseAt = 0;
    }
}

void PropState::play(int preset) {
    if (locked()) return;
    if (!preset) {
        resetObject(tab);
        return;
    }
    if (tab == 0) {
        base[team].preset = preset;
        base[team].direction = preset == 1 ? 1 : -1;
    } else if (tab == 1) {
        station[team].preset = preset;
        station[team].direction = station[team].door == (preset == 1 ? 1. : 0.) ? 0 : preset == 1 ? 1 : -1;
    } else if (tab == 2) {
        auto &lights = energy[team];
        std::shuffle(lights.order.begin(), lights.order.end(), random);
        energyBig = preset == 2;
        energySpec = energyBig ? 1 : 0;
        energyRunning = true;
        lights.select(energyBig ? 5 : 4);
        lights.preset = preset;
    } else if (tab == 4) {
        assemble(preset);
    }
}

void PropState::reset() {
    PropState initial;
    initial.random.seed(std::random_device{}() ^ random());
    initial.panel = panel;
    initial.team = team;
    initial.tab = tab;
    *this = initial;
}

void PropState::matchReset() {
    reset();
    // Official match start: dart station hatches MUST be closed (door = 0).
    for (int side = 0; side < 2; ++side) {
        station[side].door = 0.0;
        station[side].direction = 0;
    }
}

int PropState::applyDamage(const std::string &kind, int side, int damage) {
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

simrender::json::Value PropState::toJson() const {
    using namespace simrender::json;
    Object root;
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

void PropState::applyJson(const simrender::json::Value &params) {
    if (!params.isObject()) return;
    if (auto *t = params.find("tab")) tab = std::clamp(t->asInt(tab), 0, 4);
    if (auto *s = params.find("team")) team = std::clamp(s->asInt(team), 0, 1);

    if (auto *act = params.find("action"); act && act->isString()) {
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

    if (auto *spec = params.find("spec"); spec && spec->isString()) {
        configure(spec->asString());
        return;
    }

    const auto *reset = params.find("resetPhase");
    const bool resetPhase = reset && reset->asBool();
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

    auto finiteClamp = [](const simrender::json::Value *val, double fallback, double lo, double hi) -> double {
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

void PropState::configure(const std::string &spec) {
    std::istringstream input(spec);
    std::string event;
    while (std::getline(input, event, ',')) {
        const auto split = event.find('=');
        const auto key = event.substr(0, split);
        double value = 0;
        std::istringstream number(event.substr(split + 1));
        if (split == std::string::npos || !(number >> value) || !number.eof() || !std::isfinite(value))
            throw std::runtime_error("Invalid prop event: " + event);
        auto integer = [&](int low, int high) {
            if (value < low || value > high || std::trunc(value) != value)
                throw std::runtime_error("Invalid prop value: " + event);
            return static_cast<int>(value);
        };
        if (key == "team") { team = integer(0, 1); continue; }
        if (key == "seed") { random.seed(integer(0, 0x7fffffff)); continue; }
        if (key == "time") {
            if (value < 0 || value > 420) throw std::runtime_error("Invalid prop value: " + event);
            advance(value);
            continue;
        }
        auto &b = base[team];
        auto &o = outpost[team];
        auto &c = core[team];
        auto &e = energy[team];
        if (key == "reset") { if (integer(0, 1)) reset(); else resetObject(tab); }
        else if (key == "match-reset") { integer(1, 1); matchReset(); }
        else if (key == "panel") { panel = true; tab = integer(0, 4); }
        else if (key == "play") play(integer(0, tab == 4 ? 4 : tab == 3 ? 0 : 2));
        else if (key == "big") { energyBig = integer(0, 1); energySpec = energyBig ? 1 : 0; }
        else if (key == "spec") { energySpec = integer(0, 1); energyBig = energySpec != 0; }
        else if (key == "diff") difficulty = integer(0, 3);
        else if (key == "interact") interact(integer(0, 1) != 0);
        else if (key == "next") { integer(1, 1); nextStep(); }
        else if (key == "resume") { integer(1, 1); resumeAuto(); }
        else if (key == "reverse") reverse = integer(0, 1);
        else if (key == "energy") { e.select(integer(0, 5)); if (e.action == 4 || e.action == 5) { energyBig = e.action == 5; energySpec = energyBig ? 1 : 0; } }
        else if (key == "arm") e.mask = 1 << integer(0, 4);
        else if (key == "progress") e.progress = integer(0, 5);
        else if (key == "base") b.opening = integer(0, 100) / 100.;
        else if (key == "direction") b.direction = integer(-1, 1);
        else if (key == "base-hp") b.hp = integer(0, 10000);
        else if (key == "outpost-hp") o.hp = integer(0, 1000);
        else if (key == "mask") e.mask = integer(0, 31);
        else if (key == "door") station[team].door = integer(0, 100) / 100.;
        else if (key == "offset") b.offsetMm = integer(-280, 280);
        else if (key == "station-status") station[team].status = integer(0, 1);
        else if (key == "running") energyRunning = integer(0, 1);
        else if (key == "center") { e.custom = true; e.center = integer(0, 4); }
        else if (key.size() == 6 && key.substr(0, 5) == "blade" && key[5] >= '1' && key[5] <= '5') {
            e.custom = true;
            e.blades[key[5] - '1'] = integer(0, 4);
        } else if (key.size() == 5 && key[4] >= '1' && key[4] <= '3' && (key.substr(0, 4) == "mode" || key.substr(0, 4) == "hue_")) {
            if (key[0] == 'm') c.mode[key[4] - '1'] = integer(0, 6);
            else c.color[key[4] - '1'] = integer(0, 4);
        } else if (key == "post-angle") { o.angle = integer(0, 360) * pi / 180.; o.setSpin(0); }
        else if (key == "expert") b.expert = integer(0, 1);
        else if (key == "color") o.color = integer(0, 1);
        else if (key == "spin") o.setSpin(integer(0, 1) ? (o.reverse ? 1 : 2) : 0);
        else if (key == "level") assemble(integer(1, 4));
        else if (key == "target") c.target = integer(-90, 90);
        else if (key.size() == 5 && key.substr(0, 4) == "pose" && key[4] >= '1' && key[4] <= '6') {
            int index = key[4] - '1';
            c.setPose(index, integer(int(Core::lower[index]), int(Core::upper[index])));
        } else if (key == "angle") c.edit(Core::Roll, integer(-90, 90));
        else if (key == "lift") c.edit(Core::Lift, integer(0, 100));
        else if (key == "pitch") c.edit(Core::Pitch, integer(0, 90));
        else throw std::runtime_error("Unknown prop event: " + event);
    }
}
