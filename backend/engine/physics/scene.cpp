#include "world.hpp"

namespace sm {
void World::syncProps(const Json &values) {
    props.clear();
    bool snapped = false;
    auto bind = [&](const string &name, double target, bool normalized = false, bool slide = false) {
        int j = mj_name2id(model.get(), mjOBJ_JOINT, name.c_str());
        if (j < 0 || !std::isfinite(target)) return;
        if (normalized) target = std::lerp(model->jnt_range[2*j], model->jnt_range[2*j+1], std::clamp(target, 0., 1.));
        int pos = model->jnt_qposadr[j], speed = model->jnt_dofadr[j];
        props.push_back({pos, speed, target});
        if (std::abs(target - data->qpos[pos]) > (slide ? .025 : .08)) snapped = true;
        data->qpos[pos] = target;
        data->qvel[speed] = 0;
    };
    bind("energy_rotor", field(values, "powerRuneAngleRad", 0.));
    for (string team : {"red", "blue"}) {
        auto value = [&](const string &key) { return field(values, (team+key).c_str(), 0.); };
        bind("outpost_" + team + "_rotor", value("OutpostAngleRad"));
        bind("station_" + team + "_door", field(values, team == "red" ? "stationDoorOpenRed" : "stationDoorOpenBlue", 0.), true, true);
        bind("base_" + team + "_crown", value("BaseCrownOffsetMm")*.001, false, true);
        for (int i = 0; i < 3; ++i) {
            bind("base_" + team + "_petal_" + to_string(i), value("BaseOpening"), true);
            for (int k = 0; k < 2; ++k) bind("base_" + team + "_link_" + to_string(i) + "_" + to_string(k), value("BaseOpening"), true);
        }
        auto joint = field(values, (team + "CoreJointDegrees").c_str(), std::vector<double>{});
        auto track = field(values, (team + "CoreTracks").c_str(), std::vector<double>{});
        joint.resize(6); track.resize(3);
        auto prefix = "core_" + team + "_";
        size_t i = 0;
        for (auto key : {"turn", "shoulder", "elbow", "wrist", "yaw", "spin"}) bind(prefix+key, joint[i++]*rad);
        bind(prefix+"lift", .001*track[0], false, true);
        bind(prefix+"pitch", -rad*track[1]);
        bind(prefix+"roll", rad*track[2]);
    }
    if (snapped) separate();
    else if (!props.empty()) mj_fwdPosition(model.get(), data.get());
}
void World::syncRemote(const Json &values) {
    activeRemote = 0;
    if (values.contains("robots") && values.at("robots").is_array()) for (auto &robot : values.at("robots")) {
        if (size_t(activeRemote) >= proxies.size()) break;
        if (!robot.is_object() || field(robot, "robotId", 0) == robotId || !robot.contains("position")) continue;
        auto position = vectorOf(robot.at("position"));
        if (!std::isfinite(position[0]) || !std::isfinite(position[1]) || !std::isfinite(position[2])) continue;
        Quat q{1,0,0,0};
        if (robot.contains("orientation") && !robot.at("orientation").is_null()) {
            auto &a = robot.at("orientation");
            Quat parsed = a.is_array() ? Quat{a.at(3), a.at(0), a.at(1), a.at(2)}
                                       : Quat{a.at("w"), a.at("x"), a.at("y"), a.at("z")};
            const double norm2 = parsed[0]*parsed[0] + parsed[1]*parsed[1] + parsed[2]*parsed[2] + parsed[3]*parsed[3];
            if (std::isfinite(norm2) && norm2 > 1e-12) {
                q = parsed;
                mju_normalize4(q.data());
            }
        }
        auto [mocap, g] = proxies.at(activeRemote++);
        mju_copy3(data->mocap_pos + mocap*3, position.data());
        mju_copy4(data->mocap_quat + mocap*4, q.data());
        double rawRadius = field(robot, "radiusM", .28);
        double rawHeight = field(robot, "halfHeightM", .25);
        double radius = std::clamp(std::isfinite(rawRadius) ? rawRadius : .28, .12, .65);
        double height = std::clamp(std::isfinite(rawHeight) ? rawHeight : .25, .08, .60);
        model->geom_size[3*g] = radius; model->geom_size[3*g+1] = height;
        model->geom_aabb[6*g+3] = model->geom_aabb[6*g+4] = radius;
        model->geom_aabb[6*g+5] = height;
        model->geom_rbound[g] = std::hypot(radius, height);
        model->geom_contype[g] = 4;
        model->geom_conaffinity[g] = 2;
    }
    for (size_t i = activeRemote; i < proxies.size(); ++i) {
        auto [mocap, g] = proxies[i];
        const Vec parking{0, 0, 60 + i*2.};
        mju_copy3(data->mocap_pos + 3*mocap, parking.data());
        mju_unit4(data->mocap_quat + 4*mocap);
        model->geom_contype[g] = model->geom_conaffinity[g] = 0;
    }
    mj_fwdPosition(model.get(), data.get());
}
} // namespace sm
