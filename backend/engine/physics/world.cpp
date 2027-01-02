#include "world.hpp"
#include "arena_coordinate_frame.hpp"

namespace sm {
Json vectorJson(const double *v) { return {{"x", v[0]}, {"y", v[1]}, {"z", v[2]}}; }
Mount::Mount(const mjModel *model, const Json &binding) {
    auto link = "r0_" + field(binding, "mountLink");
    body = mj_name2id(model, mjOBJ_BODY, link.c_str());
    require(body >= 0, "Missing mount body " + link);
    auto &pose = binding.at("localPose");
    offset = vectorOf(pose.at("xyz"));
    Vec angles = field(pose, "rpyDeg", Vec{});
    for (double &angle : angles) angle *= rad;
    mju_euler2Quat(rotation.data(), angles.data(), "XYZ");
}
void Mount::pose(const mjData *data, Vec &point, Quat &attitude) const {
    mju_mulPose(point.data(), attitude.data(), data->xpos + body*3, data->xquat + body*4, offset.data(), rotation.data());
}
BoardSensor::BoardSensor(const mjModel *model, const Json &binding)
    : mount(model, binding), bias(binding.at("imu").at("gyroBiasRadS").get<Vec>()),
      calibration(binding.at("imu").at("gravityMps2").get<double>() / 9.81) {}
Imu BoardSensor::sample(const mjModel *model, const mjData *data) {
    double velocity6[6];
    mj_objectVelocity(model, data, mjOBJ_XBODY, mount.body, velocity6, 0);
    Quat rotation, inverse;
    mju_mulQuat(rotation.data(), data->xquat + 4*mount.body, mount.rotation.data());
    mju_negQuat(inverse.data(), rotation.data());
    Vec acceleration{};
    if (!first) for (int i = 0; i < 3; ++i) acceleration[i] = (velocity6[i+3] - velocity[i])*1000;
    acceleration[2] += 9.81;
    mju_copy3(velocity.data(), velocity6 + 3);
    Imu imu;
    mju_rotVecQuat(imu.force.data(), acceleration.data(), inverse.data());
    mju_rotVecQuat(imu.gyro.data(), velocity6, inverse.data());
    auto noise = [&] { return (double(random()) + random() + random()) * (2.0 / 4294967296.0) - 3.0; };
    for (int i = 0; i < 3; ++i) {
        auto input = std::clamp(imu.force[i] * calibration, -58.8, 58.8);
        filtered[i] = first ? input : std::lerp(filtered[i], input, 1 - std::exp(-tau*.1));
        imu.force[i] = filtered[i] + .0172 * noise();
        imu.gyro[i] += bias[i] + .00244 * noise();
    }
    first = false;
    return imu;
}
namespace {
std::pair<Vec, double> spawnPoint(const string &arena, int robot) {
    const auto frame = sm::coords::getArenaCoordinateFrame(arena);
    const int slot = robot % 100;
    const bool isRed = robot < 100;
    double yaw = isRed ? 0. : pi;
    Vec position{};
    if (arena == "rmuc2027_7v7") {
        position = {3.66, 8.02, 0};
        if (slot == 3) position[1] = 6.98;
        if (slot == 1 || slot == 4) position = {2.08, slot == 1 ? 8.81 : 6.19, 0};
        if (slot == 6) position = {1.32, 8.26, 0};
    } else if (arena == "rmul2027_3v3") {
        position = {slot == 7 ? 2.03 : slot == 1 ? .47 : 1.25, 5.5, 0};
        yaw = isRed ? -pi / 2. : pi / 2.;
    } else if (arena == "rmul2027_1v1") {
        position = {.95, 4.05, 0};
    } else {
        position = {slot == 1 || slot == 4 ? -3.4 : -2., slot == 7 || slot == 1 ? .9 : -.9, 0};
    }
    if (!isRed) {
        position[0] = 2. * frame.centerZUp[0] - position[0];
        position[1] = 2. * frame.centerZUp[1] - position[1];
    }
    return {position, yaw};
}
}
World::World(const fs::path &assets, const fs::path &cache, const string &arena, const string &profile, int id,
             const Json &ecu, const Json &spawn)
    : arena(arena), robotId(id), robot(readJson(assets / "robots" / profile / "robot.json")),
      names(robot.at("syncJoints").get<Strings>()),
      model(buildModel(assets / "arenas" / arena / "physics/mujoco.xml", assets / "robots" / profile / field(robot, "physicsPath"), cache)),
      data(mj_makeData(model.get()), mj_deleteData), muzzle(model.get(), robot.at("mounts").at("muzzle")),
      angle(names.size()), speed(names.size()), torque(names.size()) {
    auto m = model.get();
    auto joint = [&](string name) {
        int j = mj_name2id(m, mjOBJ_JOINT, ("r0_" + name).c_str());
        require(j >= 0, "Unknown joint " + name);
        return j;
    };
    const int base = joint("root_free");
    rootBody = m->jnt_bodyid[base];
    qpos = m->jnt_qposadr[base]; dof = m->jnt_dofadr[base];
    safe.resize(m->nq - qpos);
    const auto frame = sm::coords::getArenaCoordinateFrame(arena);
    infiniteArena = frame.infinite;
    if (infiniteArena) {
        minBoundX = minBoundY = -1e5;
        maxBoundX = maxBoundY = 1e5;
    } else {
        const double margin = arena == "rmuc2027_7v7" ? .06 : .04;
        minBoundX = frame.bounds.minX + margin;
        maxBoundX = frame.bounds.maxX - margin;
        minBoundY = frame.bounds.minY + margin;
        maxBoundY = frame.bounds.maxY - margin;
    }
    for (auto &name : names) {
        const int j = joint(name);
        int actuator = -1;
        for (int i = 0; i < m->nu; ++i) if (m->actuator_trnid[2*i] == j) { actuator = i; break; }
        joints.push_back({m->jnt_qposadr[j], m->jnt_dofadr[j], actuator});
    }
    if (ecu.contains("transmissions")) for (auto &drive : ecu.at("transmissions")) for (auto &joint : drive.at("joints")) {
        int a = joints.at(jointIndex(joint.get<string>())).actuator;
        require(a >= 0, "Transmission actuator missing");
        m->actuator_ctrllimited[a] = 0;
    }
    std::set<int> wheels;
    for (auto &name : robot.at("kinematics").at("wheelJoints")) wheels.insert(m->jnt_bodyid[joint(name)]);
    for (int i = 0; i < m->ngeom; ++i) {
        auto body = m->geom_bodyid[i];
        if (wheels.contains(body) || wheels.contains(m->body_parentid[body])) tires.push_back(i);
    }
    for (int i = 0; i < 13; ++i) {
        auto body = mj_name2id(m, mjOBJ_BODY, ("remote_" + to_string(i)).c_str());
        require(body >= 0 && m->body_mocapid[body] >= 0, "Missing remote proxy");
        proxies.push_back({m->body_mocapid[body], m->body_geomadr[body]});
    }
    sight = muzzle.offset;
    mju_normalize3(sight.data());
    const auto &mounts = robot.at("mounts");
    if (mounts.contains("industrialCameras") && !mounts.at("industrialCameras").empty())
        camera.emplace(m,mounts.at("industrialCameras").at(0));
    for (auto &b : ecu.at("boards")) sensors.emplace_back(m, b);
    samples.resize(sensors.size());
    mj_forward(m, data.get());
    syncRemote(Json::object());
    syncProps(Json::object());
    reset(spawn);
}
size_t World::jointIndex(const string &name) const {
    return size_t(std::find(names.begin(), names.end(), name) - names.begin());
}
void World::friction(double value) {
    for (int g : tires) model->geom_friction[g*3] = std::clamp(value, .01, 3.);
}
void World::reset(const Json &spawn, bool upright) {
    auto [pos, heading] = spawnPoint(arena, robotId);
    auto *p = data->qpos + qpos;
    if (upright) {
        mju_copy3(pos.data(), p);
        auto mat = data->xmat + 9*rootBody;
        heading = std::atan2(mat[3], mat[0]);
    } else if (spawn.contains("spawnPosition") && !spawn.at("spawnPosition").is_null()) {
        pos = vectorOf(spawn.at("spawnPosition"));
        heading = field(spawn, "spawnYawRad", heading);
    }
    if (!infiniteArena) {
        pos[0] = std::clamp(pos[0], minBoundX + .3, maxBoundX - .3);
        pos[1] = std::clamp(pos[1], minBoundY + .3, maxBoundY - .3);
    }
    pos[2] = std::max(pos[2]+.75, 1.2);
    const mjtByte groups[6]{1,0,0,0,0,1};
    const Vec down{0,0,-1};
    auto hit = mj_ray(model.get(), data.get(), pos.data(), down.data(), groups, 1, rootBody, nullptr, nullptr);
    pos[2] = (hit >= 0 ? pos[2] - hit : 0) + robot.at("standingPose").at("baseHeightM").get<double>() + .002;
    mju_zero(p, int(safe.size()));
    mju_copy3(p, pos.data());
    p[3] = std::cos(heading*.5); p[6] = std::sin(heading*.5);
    mju_zero(data->qvel + dof, int(model->nv)-dof);
    mju_zero(data->qacc_warmstart, int(model->nv));
    mju_zero(data->ctrl, int(model->nu));
    auto &motion = robot.at("kinematics");
    if (motion.contains("fold") && motion.at("fold").is_object()) {
        auto &fold = motion.at("fold");
        const double standing = fold.at("pitchStandingRad");
        auto set = [&](const string &name, double value) {
            int j = mj_name2id(model.get(), mjOBJ_JOINT, ("r0_" + name).c_str());
            require(j >= 0, "Missing fold joint");
            data->qpos[model->jnt_qposadr[j]] = value;
        };
        set(field(fold, "smallYawJoint"), fold.at("yawStandingRad"));
        set(field(fold, "pitchJoint"), standing);
        set(field(fold, "followerJoint"), -standing);
        set(field(robot.at("joints").at("gimbalPitch"), "joint"), -standing);
    }
    separate();
    mj_forward(model.get(), data.get());
    // Clear IMU numerical differentiators and derived caches so resets never inject ±6G spikes
    // or serve stale gimbal/grounded values while paused.
    for (auto &sensor : sensors) sensor.reset();
    std::fill(torque.begin(), torque.end(), 0.);
    grounded = false;
    updateSight();
}
void World::updateSight() {
    Vec forward;
    mju_mulMatVec3(forward.data(), data->xmat + muzzle.body*9, sight.data());
    yaw = std::atan2(forward[1], forward[0]);
    pitch = std::asin(std::clamp(forward[2], -1., 1.));
}
bool World::owned(int geom) const { return geom >= 0 && model->body_rootid[model->geom_bodyid[geom]] == rootBody; }
void World::separate() {
    for (int iter = 0; iter < 16; ++iter) {
        mj_fwdPosition(model.get(), data.get());
        Vec delta{};
        double maxPen = 0;
        for (int i = 0; i < data->ncon; ++i) {
            const auto &c = data->contact[i];
            bool first = owned(c.geom[0]);
            if (first == owned(c.geom[1]) || c.dist >= -.003) continue;
            double nz = first ? -c.frame[2] : c.frame[2];
            if (nz > .70 && c.dist > -.018) continue;
            maxPen = std::max(maxPen, -c.dist);
            for (int k = 0; k < 3; ++k) if (k < 2 || nz > .25) delta[k] += c.frame[k] * (first ? c.dist : -c.dist);
        }
        if (maxPen <= .003 || mju_normalize3(delta.data()) < 1e-6) return;
        delta[2] = std::max(0., delta[2]);
        mju_addToScl3(data->qpos + qpos, delta.data(), std::clamp(maxPen+.006, .005, .09));
        data->qvel[dof] = data->qvel[dof+1] = 0;
    }
}
void World::sample() {
    for (size_t i = 0; i < sensors.size(); ++i) samples[i] = sensors[i].sample(model.get(), data.get());
    for (size_t i = 0; i < joints.size(); ++i) {
        angle[i] = data->qpos[joints[i].position];
        speed[i] = data->qvel[joints[i].speed];
    }
}
void World::step(uint64_t endUs) {
    auto start = Clock::now();
    if (std::abs(data->time + .001 - endUs * 1e-6) > 1e-9) throw std::runtime_error("Unexpected physics time");
    std::copy_n(position(), safe.size(), safe.data());
    for (size_t i = 0; i < joints.size(); ++i) if (joints[i].actuator >= 0)
        data->ctrl[joints[i].actuator] = std::isfinite(torque[i]) ? torque[i] : 0;
    mj_step(model.get(), data.get());
    data->time = endUs * 1e-6;
    for (auto &prop : props) {
        data->qpos[prop.position] = prop.value;
        data->qvel[prop.speed] = 0;
    }
    checkStep();
    mj_kinematics(model.get(), data.get());
    mj_comPos(model.get(), data.get());
    mj_comVel(model.get(), data.get());
    updateSight();
    stepMs = std::chrono::duration<double, std::milli>(Clock::now()-start).count();
}
void World::checkStep() {
    auto p = data->qpos + qpos, v = data->qvel + dof;
    auto bad = [](double x) { return !std::isfinite(x); };
    if (p[2] < -5 || p[2] > 15 || std::any_of(p, p + safe.size(), bad) || std::any_of(v, data->qvel + model->nv, bad)) {
        ++trips;
        std::copy(safe.begin(), safe.end(), p);
        mju_zero(v, int(model->nv)-dof);
        mju_zero(data->qacc_warmstart, int(model->nv));
        mju_zero(data->ctrl, int(model->nu));
        return;
    }
    grounded = false;
    for (int i = 0; i < data->ncon; ++i) {
        auto &c = data->contact[i];
        auto first = owned(c.geom[0]);
        if (first == owned(c.geom[1])) continue;
        double sign = first ? -1 : 1;
        if (sign*c.frame[2] > .52) grounded = true;
        double vn = sign*mju_dot3(v, c.frame);
        if (c.dist < -.005 && vn > 1.8) mju_addToScl3(v, c.frame, -sign*(vn-1.8));
    }
    for (int i : {0,3}) {
        double length = mju_norm3(v+i), limit = i == 0 ? 12. : 30.;
        if (length > limit) mju_scl3(v+i, v+i, limit/length);
    }
    if (!infiniteArena) {
        const double radius = .5 * robot.at("standingPose").at("collisionRadiusM").get<double>();
        const double lo[2]{minBoundX + radius, minBoundY + radius};
        const double hi[2]{maxBoundX - radius, maxBoundY - radius};
        for (int i = 0; i < 2; ++i) {
            if (p[i] < lo[i]) {
                if (v[i] < 0) v[i] = 0;
                p[i] = lo[i];
            } else if (p[i] > hi[i]) {
                if (v[i] > 0) v[i] = 0;
                p[i] = hi[i];
            }
        }
    }
}
std::pair<Vec,Vec> World::barrel() const {
    Vec point, forward;
    Quat q;
    muzzle.pose(data.get(), point, q);
    mju_mulMatVec3(forward.data(), data->xmat + muzzle.body*9, sight.data());
    return {point, forward};
}
Json World::pose(bool includeJoints) const {
    auto p = position(), v = velocity();
    auto orientation = vectorJson(p+4);
    orientation["w"] = p[3];
    Json out = {{"position", vectorJson(p)}, {"orientation", orientation}, {"linearVelocity", vectorJson(v)},
                {"angularVelocity", vectorJson(v+3)}, {"gimbalYawRad", yaw}, {"gimbalPitchRad", pitch}};
    if (includeJoints) for (size_t i = 0; i < names.size(); ++i) out["joints"][names[i]] = data->qpos[joints[i].position];
    return out;
}
} // namespace sm
