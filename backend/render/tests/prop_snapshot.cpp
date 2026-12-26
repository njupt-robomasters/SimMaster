#include "props_mjcf.hpp"

#include <cmath>
#include <iostream>
#include <stdexcept>

namespace {
void check(bool valid, const char *message) {
    if (!valid) throw std::runtime_error(message);
}

bool changed(const render::mjcf::Pose &a, const render::mjcf::Pose &b) {
    for (int row = 0; row < 3; ++row)
        for (int col = 0; col < 4; ++col)
            if (std::abs(a.data[row][col] - b.data[row][col]) > 1e-6f) return true;
    return false;
}
} // namespace

int main(int argc, char **argv) try {
    check(argc == 2, "Specify the MJCF prop assembly");
    const auto assembly = render::mjcf::load(argv[1]);
    PropState props;
    const auto rest = assembly.transforms(props);
    props.advance(.25);
    check(props.outpost[0].angle > 0 && props.angle > 0, "Standalone prop animation stopped");
    check(props.applyDamage("base", 0, 500) == 9500, "Standalone RPC damage failed");
    props.applyJson(render::json::parse(R"({
        "authoritative":true, "runeAngle":1.1, "runeDirection":-1,
        "redRuneStage":1, "redRuneMask":3, "redRuneCompleted":4,
        "blueRuneStage":2, "blueRuneGroups":5, "blueRuneLarge":true,
        "redOutpostAngle":1.25, "redOutpostSpin":1, "redOutpostAngularSpeed":-4,
        "redOutpostColor":1, "blueOutpostAngle":-1.7, "blueOutpostSpin":2, "blueOutpostAngularSpeed":2.4,
        "redBaseOpening":0.7, "redBaseHp":4700, "redBaseOffsetMm":100, "blueStationDoor":1,
        "redCorePose":[-100,180,600,0,90,0], "redCoreJointDegrees":[25,12,-34,10,40,50],
        "redCoreTracks":[60,70,80], "redCoreLevel":3, "redCoreStage":6, "redCoreTarget":-30,
        "blueCoreStage":7, "blueCoreColor":[0,2,3], "blueCoreTracks":[97,0,45]
    })"));
    const auto moving = assembly.transforms(props);
    for (unsigned group : {1u, 2u, 8u, 9u, 21u, 22u, 29u, 33u, 35u})
        check(changed(rest[group], moving[group]), "Missing MJCF motion");
    check(!changed(rest[20], moving[20]), "Blue station opened the red door");
    check(props.outpost[0].spinning && props.outpost[0].reverse && props.outpost[0].color == 1, "Wrong outpost state");
    check(props.energy[0].mask == 3 && props.energy[0].completed == 4, "Wrong red rune masks");
    check(props.energy[1].stage == 2 && props.energy[1].large && props.energy[1].progress == 5, "Wrong blue rune state");
    check(props.core[0].pose[0] == -100 && props.core[0].transfer == 40 && props.core[0].value[Core::Roll] == 80,
          "Lost core pose or manual joint override");
    check(props.core[1].stage == 7 && props.core[1].color[2] == 3, "Wrong core color");
    props.advance(8.);
    check(props.outpost[0].angle == 1.25 && props.core[0].stage == 6 && props.angle == 1.1,
          "Native integration competed with frontend snapshots");
    props.applyJson(render::json::parse(R"({
        "authoritative":true, "runeAngle":1.2, "runeDirection":0,
        "redOutpostAngle":1.25, "blueOutpostAngle":-1.57, "redOutpostSpin":0, "blueOutpostSpin":0,
        "redBaseHp":4700, "blueStationDoor":0
    })"));
    const auto stopped = render::json::stringify(props.toJson());
    check(!props.isAnimating() && !props.outpost[0].spinning && props.outpost[0].normalizedSpeed == 0., "Brake failed");
    check(props.outpost[1].angle == -1.57 && props.angle == 1.2, "Skipped final authoritative angle");
    check(props.core[0].level == 0 && props.core[1].stage == 0, "Missing core did not reset");
    for (int i = 0; i < 600; ++i) props.advance(1. / 60.);
    props.applyJson(render::json::parse(R"({"redOutpostAngle":9, "blueStationDoor":1})"));
    check(props.applyDamage("base", 0, 500) < 0, "Hosted RPC overwrote authoritative HP");
    check(stopped == render::json::stringify(props.toJson()), "Stopped state drifted without a new frame");
    props.reset();
    props.advance(1.);
    check(props.authoritative && props.angle == 0 && props.outpost[0].angle == 0, "Arena reset lost authority");
    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
