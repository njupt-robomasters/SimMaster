#include "lidar.hpp"

namespace sm {
namespace {
constexpr Vec defaultMid360ImuOffset{0.011, 0.02329, -0.04412};
Vec parseImuOffset(const Json &item) {
    if (!item.contains("imuOffsetM") || item.at("imuOffsetM").is_null()) return defaultMid360ImuOffset;
    auto offset = vectorOf(item.at("imuOffsetM"));
    for (double v : offset) require(std::isfinite(v), "Invalid imuOffsetM");
    return offset;
}
} // namespace

Scanner::Scanner(const World &world)
    : Scanner(world, field(world.robot.at("mounts"), "lidars", Json::array())) {}

Scanner::Scanner(const World &world, Json bindings)
    : model(mj_copyModel(nullptr, world.model.get()), mj_deleteModel),
      data(mj_makeData(model.get()), mj_deleteData),
      mounts(std::move(bindings)) {
    auto m = model.get();
    for (auto &item : mounts) sensors.push_back({Mount(m, item), parseImuOffset(item)});
    const int rootJoint = mj_name2id(m, mjOBJ_JOINT, "r0_root_free");
    const int hostRootBody = rootJoint >= 0
        ? m->body_rootid[m->jnt_bodyid[rootJoint]]
        : (!sensors.empty() ? m->body_rootid[sensors.front().mount.body] : -1);
    for (int i = 0; i < m->ngeom; ++i) {
        // Exclude every geom owned by the host vehicle body subtree (visual & collision).
        if (hostRootBody > 0 && m->body_rootid[m->geom_bodyid[i]] == hostRootBody)
            m->geom_rgba[4 * i + 3] = 0;
        if (m->body_mocapid[m->geom_bodyid[i]] >= 0 && m->geom_type[i] == mjGEOM_CYLINDER)
            proxies.push_back(i);
    }
    for (auto &slot : slots) {
        slot.state.resize(mj_stateSize(m, mask));
        slot.dimensions.resize(proxies.size() * 2);
    }
}

void Scanner::sample(const World &world, uint64_t tick, uint64_t /*stamp*/) {
    if (!enabled.load(std::memory_order_relaxed)) return;
    auto &slot = slots[writeIdx];
    slot.simNs = tick * 1'000'000ULL;
    mj_getState(world.model.get(), world.data.get(), slot.state.data(), mask);
    for (size_t i = 0; i < proxies.size(); ++i)
        std::copy_n(world.model->geom_size + 3 * proxies[i], 2, slot.dimensions.data() + i * 2);
    writeIdx = sharedSlot.exchange(writeIdx | kHasNew, std::memory_order_acq_rel) & 3u;
}

const Scanner::Snapshot *Scanner::acquireLatest() {
    if (sharedSlot.load(std::memory_order_relaxed) & kHasNew) {
        readIdx = sharedSlot.exchange(readIdx, std::memory_order_acq_rel) & 3u;
        hasSnapshot = true;
    }
    return hasSnapshot ? &slots[readIdx] : nullptr;
}

double Scanner::estimateRtf(uint64_t wallStampNs, uint64_t simNs, bool &simReset) {
    simReset = false;
    bool reset = historyCount == 0;
    if (!reset) {
        const auto &latest = history[(historyHead + historyCount - 1) % kHistorySize];
        if (simNs < lastSimNs || wallStampNs <= latest.wallNs || wallStampNs - latest.wallNs >= 50'000'000ULL)
            reset = true;
    }
    if (reset) {
        simReset = historyCount > 0;
        historyCount = 1;
        historyHead = 0;
        history[0] = {wallStampNs, simNs};
        lastSimNs = simNs;
        lastSimAdvanceWallNs = wallStampNs;
        rtfEstimate = 1.0;
        hasRtfSample = false;
        paused = false;
        return rtfEstimate;
    }
    if (simNs > lastSimNs) {
        if (paused) {
            simReset = true;
            paused = false;
        }
        lastSimNs = simNs;
        lastSimAdvanceWallNs = wallStampNs;
    } else if (wallStampNs - lastSimAdvanceWallNs >= 25'000'000ULL) {
        if (!paused) {
            simReset = true;
            paused = true;
        }
        historyCount = 1;
        historyHead = 0;
        history[0] = {wallStampNs, simNs};
        rtfEstimate = 0.0;
        hasRtfSample = false;
        return rtfEstimate;
    }
    const auto oldest = history[historyHead];
    const uint64_t dWall = wallStampNs - oldest.wallNs;
    const uint64_t dSim = simNs - oldest.simNs;
    if (historyCount < kHistorySize) {
        history[(historyHead + historyCount) % kHistorySize] = {wallStampNs, simNs};
        ++historyCount;
    } else {
        history[historyHead] = {wallStampNs, simNs};
        historyHead = (historyHead + 1) % kHistorySize;
    }
    if (dWall > 0) {
        const double rawRtf = std::clamp(double(dSim) / double(dWall), 0.0, 1.2);
        rtfEstimate = hasRtfSample ? (0.75 * rtfEstimate + 0.25 * rawRtf) : rawRtf;
        hasRtfSample = true;
    }
    return rtfEstimate;
}

void Scanner::rays(const Sensor &sensor, Scan &scan) {
    // Four 96-point packets per 10 ms rolling slice (3,840 pts per 100 ms sweep = 38.4k pts/s).
    constexpr size_t count = 384;
    std::array<Vec, count> local, directions, normals;
    std::array<double, count> distances;
    std::array<int, count> ids;
    Vec origin;
    Quat rotation;
    sensor.mount.pose(data.get(), origin, rotation);
    for (size_t i = 0; i < count; ++i) {
        double phase = tau * i / count, azimuth = phase + slice * .37;
        double elev = rad * (22.5 + 29.5 * std::sin(7 * phase + slice * .53));
        local[i] = {std::cos(elev) * std::cos(azimuth), std::cos(elev) * std::sin(azimuth), std::sin(elev)};
        mju_rotVecQuat(directions[i].data(), local[i].data(), rotation.data());
    }
    mj_multiRay(model.get(), data.get(), origin.data(), directions.front().data(), nullptr, 1, -1, ids.data(),
                distances.data(), normals.front().data(), int(count), 45);
    scan.points.resize(count);
    for (size_t i = 0; i < count; ++i) {
        auto &p = scan.points[i];
        p = {};
        if (ids[i] < 0 || distances[i] < .15 || distances[i] > 45) continue;
        mju_scl3(p.position.data(), local[i].data(), distances[i]);
        double incidence = std::abs(mju_dot3(normals[i].data(), directions[i].data()));
        const auto color = model->geom_rgba + 4 * ids[i];
        const double reflectivity = std::clamp(.3 * color[0] + .6 * color[1] + .1 * color[2], .02, 1.);
        p.intensity = uint8_t(std::clamp(std::round(150 * reflectivity * std::sqrt(incidence)), 1., 150.));
        p.tag = incidence < .2 ? 1 : 0;
    }
}

bool Scanner::readImu(std::vector<Scan> &scans, uint64_t wallStampNs) {
    const auto *snap = acquireLatest();
    if (!snap) return false;
    auto m = model.get();
    auto d = data.get();
    mj_setState(m, d, snap->state.data(), mask);
    // mj_multiRay reads geom_xpos/geom_xmat/geom_rbound and static mesh BVH; skip full collision/constraint/CRB.
    mj_kinematics(m, d);
    mj_comPos(m, d);
    mj_comVel(m, d);
    bool simReset = false;
    const double rtf = estimateRtf(wallStampNs, snap->simNs, simReset);
    scans.resize(sensors.size());
    for (size_t i = 0; i < sensors.size(); ++i) {
        auto &sensor = sensors[i];
        auto &scan = scans[i];
        scan.sensor = unsigned(i);
        scan.stamp = wallStampNs;
        scan.endOfSweep = false;
        scan.points.clear();
        Vec origin, imuArmWorld, omegaReal, linearSim, acceleration{};
        Quat rotation, inverse;
        sensor.mount.pose(d, origin, rotation);
        mju_negQuat(inverse.data(), rotation.data());
        mju_rotVecQuat(imuArmWorld.data(), sensor.imuOffset.data(), rotation.data());
        double velocity[6];
        mj_objectVelocity(m, d, mjOBJ_XBODY, sensor.mount.body, velocity, 0);
        Vec arm;
        mju_sub3(arm.data(), origin.data(), d->xpos + sensor.mount.body * 3);
        mju_addTo3(arm.data(), imuArmWorld.data());
        mju_cross(linearSim.data(), velocity, arm.data());
        mju_addTo3(linearSim.data(), velocity + 3);
        for (int k = 0; k < 3; ++k) omegaReal[k] = velocity[k] * rtf;
        // Differentiate unscaled simulation velocity and scale by current RTF so RTF
        // modulation never injects v_sim * d(RTF)/dt pseudo-acceleration spikes.
        if (!simReset && sensor.lastWallNs && wallStampNs > sensor.lastWallNs &&
            wallStampNs - sensor.lastWallNs < 50'000'000ULL) {
            const double scale = rtf * (1e9 / double(wallStampNs - sensor.lastWallNs));
            for (int k = 0; k < 3; ++k) acceleration[k] = (linearSim[k] - sensor.simVelocity[k]) * scale;
        }
        for (int k = 0; k < 3; ++k) acceleration[k] -= m->opt.gravity[k];
        sensor.simVelocity = linearSim;
        sensor.lastWallNs = wallStampNs;
        scan.motion.resize(1);
        auto &motion = scan.motion.front();
        motion.stamp = wallStampNs;
        mju_rotVecQuat(motion.sample.gyro.data(), omegaReal.data(), inverse.data());
        mju_rotVecQuat(motion.sample.force.data(), acceleration.data(), inverse.data());
    }
    return true;
}

void Scanner::castRays(std::vector<Scan> &scans, bool endOfSweep) {
    if (!hasSnapshot) return;
    auto m = model.get();
    const auto &snap = slots[readIdx];
    for (size_t i = 0; i < proxies.size(); ++i) {
        const auto g = proxies[i];
        const double radius = snap.dimensions[i * 2], height = snap.dimensions[i * 2 + 1];
        if (m->geom_size[3 * g] != radius || m->geom_size[3 * g + 1] != height) {
            m->geom_size[3 * g] = m->geom_aabb[6 * g + 3] = m->geom_aabb[6 * g + 4] = radius;
            m->geom_size[3 * g + 1] = m->geom_aabb[6 * g + 5] = height;
            m->geom_rbound[g] = std::hypot(radius, height);
        }
    }
    ++slice;
    scans.resize(sensors.size());
    for (size_t i = 0; i < sensors.size(); ++i) {
        auto &scan = scans[i];
        scan.sensor = unsigned(i);
        scan.endOfSweep = endOfSweep;
        rays(sensors[i], scan);
    }
}

bool Scanner::read(std::vector<Scan> &scans, uint64_t wallStampNs, bool withRays, bool endOfSweep) {
    if (!readImu(scans, wallStampNs)) return false;
    if (withRays) castRays(scans, endOfSweep);
    return true;
}
} // namespace sm
