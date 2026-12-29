#include "scene.hpp"
#include <cmath>

namespace render::metal {
using Point = std::array<float, 3>;
namespace {
using Mat = simd_float4x4;
using V = simd_float4;
Mat operator*(Mat a, Mat b) { return simd_mul(a,b); }
struct Material {
    Mat model;
    V color, emission, paint, pbr, robot;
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
void robotMaterial(Material &m, const Draw &draw, const RobotRenderState &r, const ViewSettings &s, uint64_t time) {
    const auto &group = draw.group;
    if (group == "plate") {
        constexpr V finishes[] = {{.046f,.051f,.062f,1},{.035f,.038f,.042f,1},{.041f,.35f,.19f,1},{.67f,.38f,.055f,1}};
        m.color = finishes[s.plateMaterial];
        m.robot.x = s.plateMaterial == 0;
        m.pbr.x = s.plateMaterial == 1 ? .90f : .47f;
    } else if (group == "cnc") {
        m.color = s.cncMaterial ? V{.65f,.67f,.70f,1} : V{.06f,.068f,.08f,1};
        m.pbr.x = s.cncMaterial ? .27f : .48f;
        m.pbr.y = .81f;
    } else if (group == "sticker") {
        m.robot.z = r.unitNumber == 7 ? 6 : std::clamp(r.unitNumber,1,5);
    } else if (group == "health_bar" || group == "aux_led" || group == "armor_led") {
        m.color = {.018f,.023f,.03f,1};
        m.emission = r.lightsOn && r.ledState != RobotLedState::Off ? teamLed(r.team) : off;
        if (group == "armor_led") return;
        if (group == "health_bar") m.robot.y = r.hpRatio;
        switch (r.ledState) {
            case RobotLedState::Healing:
                m.emission = green;
                if (group == "health_bar" && r.hpRatio < 1.f)
                    m.robot.y = std::fmod(float(time % 1000000000ull) * 1.e-9f, 1.f);
                break;
            case RobotLedState::Respawning:
                m.emission = green;
                if (group == "health_bar") m.robot.y = r.respawnProgress;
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
                    m.emission = (time / (r.ledState == RobotLedState::Buff ? 125000000 : 62500000)) % 2 ? V{1,1,1,3} : off;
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
        case 2: case 3: m.emission = p.base[t].hp ? teamLed(t) : off; break;
        case 4: case 16: m.emission = p.outpost[t].hp ? teamLed(p.outpost[t].color) : off; break;
        case 5: m.emission = p.base[t].hp ? green : off; break;
        case 6: m.emission = p.outpost[t].hp ? green : off; break;
        case 7: case 8: case 9: {
            const int hue = p.core[t].color[d.role - 7];
            m.emission = hue == 3 ? green : hue == 4 ? V{1,1,1,3} : hue ? teamLed(hue-1) : p.core[t].stage ? teamLed(t) : off;
            break;
        }
        case 10: case 12: m.emission = off; break;
        default: break;
    }
    if (d.role && !m.emission.w) m.color = {.028f,.031f,.035f,1};
}
} // namespace

Constants cameraConstants(const CameraState &camera, const ViewSettings &settings, const Surface &out, bool sensor) {
    const auto &v = camera.view;
    const float focal = 1.f / std::tan(camera.fov * .00872664626f);
    const auto &i = settings.imaging;
    const float exposure = i.automatic ? std::exp2(i.ev) : settings.exposureMs / 16.f * std::pow(10.f,i.gainDb/20.f);
    const float shutter = i.automatic ? std::min(10.f * exposure,30.f) : settings.exposureMs;
    return {vector(v.eye,camera.nearM),vector(v.right,focal * out.height/out.width),
            vector(v.up,focal),vector(v.forward,camera.farM),
            {exposure,i.contrast,i.saturation,1.f/i.gamma},
            {i.temperature,i.tint,i.threshold,i.bloom && !sensor ? i.strength : 0.f},
            {1.f/out.width,1.f/out.height,float(settings.quality.shadow),shutter * .001f}};
}

void encodeScene(id<MTLRenderCommandEncoder> e, Assets &assets, const FrameState &frame,
                 const ViewSettings &settings, bool shadowMap, const std::string &hidden) {
    const auto poses = assets.assembly.transforms(frame.props);
    auto draw = [&](const Model &model, bool isProp, bool isVenue, const RobotRenderState *robot) {
        if (!model.vertices) return;
        [e setVertexBuffer:model.vertices offset:0 atIndex:0];
        if (!shadowMap) [e setFragmentTexture:model.atlas atIndex:1];
        std::vector<Mat> matrices;
        if (robot) matrices = pose(model,*robot);
        for (const auto &d : model.draws) {
            if (robot && robot->hidePitchInFpv && model.bones[d.joint].hideInFpv) continue;
            if (shadowMap && (d.paint.x || d.group == "net")) continue;
            Material m{matrix_identity_float4x4,d.color,d.emission,d.paint,
                       {d.roughness,d.metallic,float(d.group == "net"),float(isVenue)},{0,-1,0,0}};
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
        if (!r.visible || r.id == hidden) continue;
        if (const auto *model = assets.robot(r.profileId)) draw(*model,false,false,&r);
    }
    if (!shadowMap) {
        draw(assets.perimeter,false,false,nullptr);
        if (settings.stadium) draw(assets.venue,false,true,nullptr);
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
