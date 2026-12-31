#include "scene.hpp"
#include "robot_finish.hpp"
#include "armor.hpp"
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
std::vector<Mat> pose(const Model &model, const RobotRenderState &r) {
    std::vector<Mat> matrices;
    matrices.reserve(model.bones.size());
    const Mat base = move(r.chassisPos) * rotate({0,1,0},r.chassisYaw) *
                     rotate({0,0,1},r.chassisPitch) * rotate({1,0,0},r.chassisRoll);
    for (const auto &bone : model.bones) {
        Mat link = bone.parent < 0 ? base : matrices[bone.parent] * move(bone.pivot);
        if (bone.jointIndex >= 0) {
            const auto i = size_t(bone.jointIndex);
            const float q = bone.jointScale * (i < r.jointPositions.size() ? r.jointPositions[i] : bone.restValue);
            const Point axis{bone.axis[0],bone.axis[1],bone.axis[2]};
            link = link * (bone.slide ? move({axis[0]*q,axis[1]*q,axis[2]*q}) : rotate(axis,q));
        }
        matrices.push_back(link);
    }
    return matrices;
}
V teamLed(int team) { return team == 0 ? V{1,.009f,.003f,5} : V{.009f,.048f,1,5}; }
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
void robotMaterial(Material &m, const Draw &draw, const RobotRenderState &r, const ViewSettings &s, uint64_t time) {
    const auto &group = draw.group;
    const auto finish = rig::robotFinish(group);
    m.robot.x = static_cast<float>(finish);
    // Match the studio response of RobotVisualRig. Rubber and screens do not
    // reflect the unattenuated panorama like exposed machined aluminium.
    if (finish == rig::RobotFinish::Plate) {
        constexpr float strength[] = {.22f,.10f,.24f,.26f};
        m.robot.w = s.plateMaterial;
        m.probeStrength = strength[s.plateMaterial];
        // Pigmented glass fibre scatters the bank lights through the panel.
        constexpr float diffusion[] = {.019f,.014f,.137f,.15f};
        m.scattering = diffusion[s.plateMaterial];
    } else if (finish == rig::RobotFinish::Cnc || finish == rig::RobotFinish::FixedAnodized) {
        const bool raw = finish == rig::RobotFinish::Cnc && s.cncMaterial;
        m.robot.w = raw ? 1.f : 0.f;
        m.probeStrength = raw ? 1.36f : .32f;
        // Broad, multiply scattered reflection in brushed metal.
        m.scattering = raw ? .031f : .013f;
    } else if (rig::robotRubber(group)) {
        m.probeStrength = .08f;
        m.scattering = .11f;
    } else if (draw.role == armor::Robot) {
        armorMaterial(m, armor::robotTile(r), r.team);
    } else if (group == "health_bar" || group == "aux_led") {
        m.color = {.018f,.023f,.03f,1};
        m.probeStrength = .22f;
        m.emission = r.lightsOn && r.ledState != RobotLedState::Off ? teamLed(r.team) : off;
        if (m.emission.w > 0) m.emission.w = group == "health_bar" ? 2.64f : 3.4f;
        if (group == "health_bar") m.robot.y = r.hpRatio;
        switch (r.ledState) {
            case RobotLedState::Healing:
                m.emission = green;
                if (group == "health_bar")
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
                    m.emission = auxFlashOn(r.ledState, time) ? V{1,1,1,16} : off;
                break;
            default: break;
        }
    }
}
void propMaterial(Material &m, const Draw &d, const PropState &p) {
    const int t = d.team;
    const auto &rune = p.energy[t];
    switch (d.role) {
        case 1: case 14:
            if (!rune.stage || (d.slot < 5 && rune.stage < 2 && !((rune.mask | rune.completed) & (1 << d.slot)))) m.emission = off;
            break;
        case armor::Base: return armorMaterial(m, p.base[t].hp > 0 ? armor::BaseTile : 0, t);
        case armor::Outpost: return armorMaterial(m, p.outpost[t].hp > 0 ? armor::OutpostTile : 0, p.outpost[t].color);
        case 2: case 3: case 15:
            m.color = darkDiffuser;
            m.emission = p.base[t].hp > 0 ? teamLed(t) : off;
            if (d.role != 15) m.tower = {float(d.role), p.base[t].hp / 10000.f, float(p.base[t].opening), 0};
            break;
        case 4: case 16:
            // Both instances share a red STEP lens. Only the light follows ownership.
            m.color = darkDiffuser;
            m.emission = p.outpost[t].hp > 0 ? teamLed(p.outpost[t].color) : off;
            if (d.role == 16) m.tower = {16, p.outpost[t].hp / 1000.f, 0, 0};
            break;
        case 5: m.emission = p.base[t].hp ? green : off; break;
        case 6: m.emission = p.outpost[t].hp ? green : off; break;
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
        case 12: m.emission = off; break;
        default: break;
    }
    if (d.role && d.role != 7 && !m.emission.w) m.color = darkDiffuser;
}
} // namespace

Constants cameraConstants(const CameraState &camera, const ViewSettings &settings, const Surface &out, bool sensor) {
    const auto &v = camera.view;
    const float focal = 1.f / std::tan(camera.fov * .00872664626f);
    const auto &i = settings.imaging;
    const auto [shutter, gain] = settings.exposure();
    // HLSL stores radiance in 100x units and divides by 3000. Here the HDR buffer is unscaled.
    const float exposure = shutter * gain / 30.f;
    return {vector(v.eye,camera.nearM),vector(v.right,focal * out.height/out.width),
            vector(v.up,focal),vector(v.forward,camera.farM),
            {exposure,i.contrast,i.saturation,1.f/i.gamma},
            {i.temperature,i.tint,i.threshold,i.bloom && !sensor ? i.strength : 0.f},
            {1.f/out.width,1.f/out.height,float(settings.quality.shadow),shutter * .001f},
            {float(sensor || settings.preset == 2),float(settings.preset),float(settings.stadium),0}};
}

void encodeScene(id<MTLRenderCommandEncoder> e, Assets &assets, const FrameState &frame,
                 const ViewSettings &settings, bool shadowMap, const std::string &hidden,
                 id<MTLRenderPipelineState> glass, id<MTLDepthStencilState> translucent) {
    if (!shadowMap) [e setFragmentTexture:assets.environment atIndex:3];
    const auto poses = assets.assembly.transforms(frame.props);
    auto draw = [&](const Model &model, bool isProp, bool isVenue, const RobotRenderState *robot, bool sleeve = false) {
        if (!model.vertices) return;
        [e setVertexBuffer:model.vertices offset:0 atIndex:0];
        if (!shadowMap) [e setFragmentTexture:model.atlas atIndex:1];
        std::vector<Mat> matrices;
        if (robot) matrices = pose(model,*robot);
        for (const auto &d : model.draws) {
            if ((d.role == 10) != sleeve) continue;
            if (robot && (hidden.empty() ? robot->hidePitchInFpv : robot->id == hidden) && model.bones[d.joint].hideInFpv) continue;
            const bool cutout = d.group == "net" || d.group == "dart";
            if (shadowMap && (d.paint.x || cutout)) continue;
            Material m{matrix_identity_float4x4,d.color,d.emission,d.paint,
                       {d.roughness,d.metallic,float(cutout),float(isVenue)},{0,-1,0,0}};
            if (isProp) {
                m.model = jointPose(poses[d.joint]);
                propMaterial(m, d, frame.props);
            } else if (robot) {
                m.model = matrices[d.joint];
                robotMaterial(m,d,*robot,settings,frame.simulationNs);
            }
            [e setVertexBytes:&m length:sizeof(m) atIndex:2];
            if (!shadowMap) {
                [e setFragmentTexture:d.albedo atIndex:0];
                [e setFragmentBytes:&m length:sizeof(m) atIndex:2];
            }
            [e drawIndexedPrimitives:MTLPrimitiveTypeTriangle indexCount:d.count indexType:MTLIndexTypeUInt32
                         indexBuffer:model.indices indexBufferOffset:d.first * sizeof(uint32_t)];
        }
    };
    draw(assets.field,false,false,nullptr);
    for (const auto &prop : assets.props) draw(prop,true,false,nullptr);
    for (const auto &r : frame.robots) {
        if (!r.visible) continue;
        if (const auto *model = assets.robot(r.profileId)) draw(*model,false,false,&r);
    }
    if (!shadowMap) {
        draw(assets.perimeter,false,false,nullptr);
        if (settings.stadium) draw(assets.venue,false,true,nullptr);
        if (glass && !assets.props.empty()) {
            [e setRenderPipelineState:glass];
            [e setDepthStencilState:translucent];
            for (const auto &prop : assets.props) draw(prop,true,false,nullptr,true);
        }
    }
}

void Projectiles::prepare(id<MTLDevice> device, const FrameState &frame) {
    struct Shot { V center, velocity, state; };
    auto upload = [&](id<MTLBuffer> buffer, const auto &shots, size_t capacity) -> id<MTLBuffer> {
        if (shots.empty()) return buffer;
        if (!buffer) buffer = [device newBufferWithLength:sizeof(Shot) * capacity options:MTLResourceStorageModeShared];
        if (!buffer) throw std::runtime_error("Metal projectile buffer allocation failed");
        auto dst = static_cast<Shot *>(buffer.contents);
        for (const auto &p : shots) {
            *dst++ = {vector(p.position,p.radius),vector(p.velocity,float(p.luminous)),
                      {float(p.sleeping),p.spawnClockSec,p.ageSeconds,0}};
        }
        return buffer;
    };
    if (restingRevision != frame.restingRevision) {
        resting = upload(resting,frame.resting,MaxRestingSlots);
        restingRevision = frame.restingRevision;
    }
    flying = upload(flying,frame.flying,MaxProjectileUpdates);
}

void Projectiles::draw(id<MTLRenderCommandEncoder> e, const FrameState &frame, id<MTLDepthStencilState> translucent) {
    if (frame.flying.empty() && frame.resting.empty()) return;
    const float clock = float(double(frame.simulationNs) * 1.e-9);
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
