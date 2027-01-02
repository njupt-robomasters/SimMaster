#include "scene.hpp"
#include "robot_rubber.hpp"
#include "armor.hpp"
#include "heat_strip.hpp"
#include <cmath>

namespace render::metal {
using Point = std::array<float, 3>;
namespace {
using Mat = simd_float4x4;
using V = simd_float4;
Mat operator*(Mat a, Mat b) { return simd_mul(a,b); }
struct Material {
    Mat model;
    V color, emission, paint, pbr, robot, tower{};
    float probeStrength = .55f, scattering = 0.f, healthSweep = -1.f;
};
V vector(Point p, float w) { return {p[0],p[1],p[2],w}; }

Mat move(Point p) {
    Mat result = matrix_identity_float4x4;
    result.columns[3] = vector(p,1);
    return result;
}

Mat rotate(Point axis, float angle) {
    const simd_float3 direction = {axis[0],axis[1],axis[2]};
    return simd_matrix4x4(simd_quaternion(angle, simd_normalize(direction)));
}
Mat jointPose(const mjcf::Pose &pose) {
    Mat result = matrix_identity_float4x4;
    for (int row = 0; row < 3; ++row)
        for (int col = 0; col < 4; ++col) result.columns[col][row] = pose.data[row][col];
    return result;
}
void computePose(const Model &model, const RobotRenderState &r, std::vector<Mat> &matrices) {
    matrices.resize(model.bones.size());
    const simd_quatf q = simd_normalize(simd_quaternion(r.chassisQuat[0], r.chassisQuat[1], r.chassisQuat[2], r.chassisQuat[3]));
    const Mat base = move(r.chassisPos) * simd_matrix4x4(q);
    for (size_t bi = 0; bi < model.bones.size(); ++bi) {
        const auto &bone = model.bones[bi];
        Mat link = bone.parent < 0 ? base : matrices[bone.parent] * move(bone.pivot);
        if (bone.jointIndex >= 0) {
            const auto i = size_t(bone.jointIndex);
            const float qVal = bone.jointScale * (i < r.jointPositions.size() ? r.jointPositions[i] : bone.restValue);
            const Point axis{bone.axis[0], bone.axis[1], bone.axis[2]};
            link = link * (bone.slide ? move({axis[0] * qVal, axis[1] * qVal, axis[2] * qVal}) : rotate(axis, qVal));
        }
        matrices[bi] = link;
    }
}
V teamLed(int team) { return team == 0 ? V{1,.006f,.002f,3.6f} : V{.008f,.055f,1,3.6f}; }
constexpr V green = {.01558f,1,.34096f,3};
constexpr V yellow = {1,.69f,.001f,3};
constexpr V off = {0,0,0,0};
constexpr V darkDiffuser = {.005f,.006f,.009f,1};
constexpr V frostedScale = {.145f,.152f,.165f,1};
void armorMaterial(Material &m, int tile, int team) {
    m.probeStrength = .08f;
    m.emission = off;
    m.robot.z = tile ? float(tile) : -1.f;
    m.robot.w = float(team);
}
void robotMaterial(Material &m, const Draw &draw, const RobotRenderState &r, uint64_t time) {
    const auto &group = draw.group;
    m.probeStrength = .32f;
    if (rig::robotRubber(group)) {
        m.probeStrength = .08f;
        m.scattering = .11f;
    } else if (draw.role == armor::Robot) {
        armorMaterial(m, armor::robotTile(r), r.team);
    } else if (draw.role == rig::HeatRole) {
        const bool locked = r.isHeatLocked || r.heatRatio >= 1.f;
        m.color = darkDiffuser;
        m.robot.y = locked ? 1.f : r.heatRatio;
        m.healthSweep = 1.f;
        m.emission = locked ? V{.43415f, .05127f, 1.f, 3.4f} : teamLed(r.team);
        m.emission.w = armor::robotTile(r) ? 3.4f : 0.f;
    } else if (group == "health_bar" || group == "aux_led") {
        m.color = {.018f,.023f,.03f,1};
        m.probeStrength = .22f;
        m.emission = r.lightsOn && r.ledState != RobotLedState::Off ? teamLed(r.team) : off;
        if (group == "health_bar") {
            m.robot.y = r.hpRatio;
            m.healthSweep = 1.f;
        }
        switch (r.ledState) {
            case RobotLedState::Healing:
                m.emission = green;
                if (group == "health_bar" && r.hpRatio < 1.f)
                    m.healthSweep = float(time % 1100000000ull) / 1.1e9f;
                break;
            case RobotLedState::Respawning:
                m.emission = green;
                if (group == "health_bar") {
                    m.robot.y = r.respawnProgress;
                    m.healthSweep = 1.f;
                }
                break;
            case RobotLedState::Penalty:
            case RobotLedState::Offline:
                m.robot.y = -1;
                m.emission = yellow;
                break;
            case RobotLedState::Warning:
                if (group == "aux_led") m.emission = yellow;
                break;
            case RobotLedState::Buff:
            case RobotLedState::Invulnerable:
                if (group == "aux_led")
                    m.emission = auxFlashOn(r.ledState, time) ? V{1,1,1,3.1f} : off;
                break;
            default: break;
        }
        if (m.emission.w && group == "health_bar")
            m.emission.w = r.ledState == RobotLedState::Healing && r.hpRatio < 1.f ? 3.6f : 3.4f;
        else if (m.emission.w && m.emission.x != m.emission.z) m.emission.w = 3.6f;
    }
}
void propMaterial(Material &m, const Draw &d, const PropState &p) {
    const int t = d.team;
    const auto &rune = p.energy[t];
    if (d.role == 0) {
        // Base struts and collars share the column fill, including the dark reset state.
        m.tower = {0, p.base[t].hp/10000.f, float(p.base[t].opening), float(t)};
    }
    switch (d.role) {
        case 1: case 14:
            m.tower.x = float(d.role);
            m.color = darkDiffuser;
            m.emission = teamLed(t);
            m.emission.w = d.role == 14 ? 7.6f : d.slot == 5 ? 5.8f : 6.8f;
            if (!rune.stage || (d.slot < 5 && rune.stage < 2 && !((rune.mask | rune.completed) & (1 << d.slot)))) m.emission = off;
            break;
        case armor::Base: return armorMaterial(m, p.base[t].hp > 0 ? armor::BaseTile : 0, t);
        case armor::Outpost: return armorMaterial(m, p.outpost[t].hp > 0 ? armor::OutpostTile : 0, p.outpost[t].color);
        case 2: case 3: case 5: case 15:
            m.color = darkDiffuser;
            m.tower = {float(d.role), p.base[t].hp / 10000.f, float(p.base[t].opening), float(t)};
            break;
        case 4: case 6: case 16:
            m.color = darkDiffuser;
            m.tower = {float(d.role), p.outpost[t].hp / 1000.f, 0, float(p.outpost[t].color)};
            break;
        case 7: case 8: case 9: {
            const auto &core = p.core[t];
            // The scale is dark at rest. The side bars and MARK stay team-lit.
            m.color = d.role == 7 ? frostedScale : darkDiffuser;
            m.emission = teamLed(t);
            m.emission.w = core.stage ? 7.2f : 5.8f;
            if (d.role == 7 && core.stage == 0) m.emission = off;
            m.tower = {float(d.role), float(d.slot), float(core.stage), float(p.time)};
            m.paint.z = float(Core::tick(core.target));
            m.paint.w = float(Core::tick(core.value[Core::Roll]));
            break;
        }
        case 10:
            m.tower = {10, p.base[t].hp / 10000.f, float(p.base[t].opening), float(t)};
            m.emission = teamLed(t);
            break;
        case 11: case 13:
            m.tower.x = float(d.role);
            m.emission.w = d.role == 11 ? 6.8f : 3.8f;
            break;
        case 12: m.emission = off; break;
        default: break;
    }
    if (d.role && d.role != 7 && !m.emission.w) m.color = darkDiffuser;
}
} // namespace

Constants cameraConstants(const CameraState &camera, const ViewSettings &settings, const Surface &out,
                          bool sensor, bool hasVenue, const Assets &assets) {
    const auto &v = camera.view;
    const float focal = 1.f / std::tan(camera.fov * .00872664626f);
    const auto &i = settings.imaging;
    const auto [shutter, gain] = settings.exposure();
    // HLSL stores radiance in 100x units and divides by 3000. Here the HDR buffer is unscaled.
    const float exposure = shutter * gain / 30.f;
    return {vector(v.eye,camera.nearM),vector(v.right,focal * out.height/out.width),
            vector(v.up,focal),vector(v.forward,camera.farM),
            {exposure,i.contrast,i.saturation,1.f/i.gamma},
            {i.temperature,i.tint,i.threshold,i.bloom && !sensor && settings.preset != 2 ? i.strength : 0.f},
            {1.f/out.width,1.f/out.height,float(settings.quality.shadow),shutter * .001f},
            {float(sensor || settings.preset == 2),float(settings.preset),float(hasVenue),0},
            {assets.arenaCenterX,assets.arenaCenterZ,assets.arenaHalfW,assets.arenaHalfD}};
}

void prepareSceneScratch(Assets &assets, const FrameState &frame, SceneScratch &scratch) {
    scratch.propPoses = assets.assembly.transforms(frame.props);
    const size_t n = frame.robots.size();
    scratch.robotModels.assign(n, nullptr);
    if (scratch.robotBones.size() < n) scratch.robotBones.resize(n);
    for (size_t i = 0; i < n; ++i) {
        const auto &r = frame.robots[i];
        if (!r.visible) continue;
        if (const auto *model = assets.robot(r.profileId)) {
            scratch.robotModels[i] = model;
            computePose(*model, r, scratch.robotBones[i]);
        }
    }
}

void encodeScene(id<MTLRenderCommandEncoder> e, Assets &assets, const FrameState &frame,
                 const SceneScratch &scratch, const IndustrialView *view,
                 id<MTLRenderPipelineState> glass, id<MTLDepthStencilState> translucent) {
    const bool shadowMap = !view;
    const auto hiddenLayers = view ? hiddenVenueLayers(view->eye[0], view->eye[1], view->eye[2],
                                                       view->forward[0], view->cameraMode,
                                                       assets.arenaCenterX, assets.arenaCenterZ) : 0;
    const Mat venueTransform = move({assets.arenaCenterX, 0.f, assets.arenaCenterZ});
    if (!shadowMap) [e setFragmentTexture:assets.environment atIndex:3];
    const auto &poses = scratch.propPoses;
    auto draw = [&](const Model &model, bool isProp, const RobotRenderState *robot,
                    const std::vector<Mat> *matrices = nullptr, bool blend = false, bool isVenue = false) {
        if (!model.vertices) return;
        [e setVertexBuffer:model.vertices offset:0 atIndex:0];
        if (!shadowMap) [e setFragmentTexture:model.atlas atIndex:1];
        for (const auto &d : model.draws) {
            if ((d.role == 10 || d.transparent) != blend || (d.venueLayers & hiddenLayers)) continue;
            if (robot && (!view || view->owner.empty() ? robot->hidePitchInFpv : robot->id == view->owner) &&
                model.bones[d.joint].hideInFpv) continue;
            const bool cutout = d.group == "net" || d.group == "dart";
            if (shadowMap && (d.paint.x || cutout)) continue;
            Material m{isVenue ? venueTransform : matrix_identity_float4x4,d.color,d.emission,d.paint,
                       {d.roughness,d.metallic,float(cutout),d.venueExposure},{0,-1,0,0}};
            if (isProp) {
                m.model = jointPose(poses[d.joint]);
                propMaterial(m, d, frame.props);
            } else if (robot && matrices) {
                m.model = (*matrices)[d.joint];
                robotMaterial(m, d, *robot, frame.simulationNs);
            }
            [e setVertexBytes:&m length:sizeof(m) atIndex:2];
            if (!shadowMap) {
                [e setFragmentTexture:d.albedo atIndex:0];
                if (d.emissionMap) [e setFragmentTexture:d.emissionMap atIndex:1];
                [e setFragmentBytes:&m length:sizeof(m) atIndex:2];
            }
            [e drawIndexedPrimitives:MTLPrimitiveTypeTriangle indexCount:d.count indexType:MTLIndexTypeUInt32
                         indexBuffer:model.indices indexBufferOffset:d.first * sizeof(uint32_t)];
        }
    };
    draw(assets.field, false, nullptr);
    for (const auto &prop : assets.props) draw(prop, true, nullptr);
    for (size_t i = 0; i < frame.robots.size(); ++i) {
        const auto *model = i < scratch.robotModels.size() ? scratch.robotModels[i] : nullptr;
        if (!model) continue;
        draw(*model, false, &frame.robots[i], &scratch.robotBones[i]);
    }
    if (!shadowMap) {
        draw(assets.perimeter, false, nullptr);
        draw(assets.venue, false, nullptr, nullptr, false, true);
        if (glass) {
            [e setRenderPipelineState:glass];
            [e setDepthStencilState:translucent];
            draw(assets.venue, false, nullptr, nullptr, true, true);
            for (const auto &prop : assets.props) draw(prop, true, nullptr, nullptr, true);
        }
    }
}

void Projectiles::prepare(id<MTLDevice> device, const FrameState &frame) {
    const double simSec = double(frame.simulationNs) * 1.e-9;
    if (clockOriginSec < 0.0 || (frame.resting.empty() && std::abs(simSec - clockOriginSec) > 3600.0))
        clockOriginSec = std::floor(simSec / 11.0) * 11.0;
    struct Shot { V center, velocity, state; };
    auto upload = [&](id<MTLBuffer> buffer, const auto &shots, size_t capacity) -> id<MTLBuffer> {
        if (shots.empty()) return buffer;
        if (!buffer) buffer = [device newBufferWithLength:sizeof(Shot) * capacity options:MTLResourceStorageModeShared];
        if (!buffer) throw std::runtime_error("Metal projectile buffer allocation failed");
        auto dst = static_cast<Shot *>(buffer.contents);
        for (const auto &p : shots) {
            const float relSpawn = float(p.spawnClockSec - clockOriginSec);
            *dst++ = {vector(p.position, p.radius), vector(p.velocity, float(p.luminous)),
                      {float(p.sleeping), relSpawn, p.ageSeconds, 0}};
        }
        return buffer;
    };
    if (restingRevision != frame.restingRevision) {
        resting = upload(resting, frame.resting, MaxRestingSlots);
        restingRevision = frame.restingRevision;
    }
    flying = upload(flying, frame.flying, MaxProjectileUpdates);
}

void Projectiles::draw(id<MTLRenderCommandEncoder> e, const FrameState &frame, id<MTLDepthStencilState> translucent) {
    if (frame.flying.empty() && frame.resting.empty()) return;
    const double origin = clockOriginSec >= 0.0 ? clockOriginSec : 0.0;
    const float clock = float(double(frame.simulationNs) * 1.e-9 - origin);
    [e setVertexBytes:&clock length:sizeof(clock) atIndex:3];
    if (!frame.resting.empty()) {
        [e setVertexBuffer:resting offset:0 atIndex:0];
        [e drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:frame.resting.size()];
    }
    if (!frame.flying.empty()) {
        [e setDepthStencilState:translucent];
        [e setVertexBuffer:flying offset:0 atIndex:0];
        [e drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:frame.flying.size()];
    }
}
} // namespace render::metal
