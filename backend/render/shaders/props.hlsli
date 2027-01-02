// Shared by the raster passes, ray hits and finite-area LED lighting.
struct Pose { float4 eye, right, up, forward; };
cbuffer Frame {
    Pose now, previous;
    float4 lens, settings, optics, temporal;
    float4 propTransforms[147], previousPropTransforms[147];
    float4 energyState[2]; // stage, active mask, completed mask, progress
    float4 towerState[2];  // base and outpost HP fractions, base opening, reserved
    float4 coreState[2];   // stage, target slot, current slot, level
    float4 overrides[2];   // three core groups, independent guide
    float4 propClock;      // rotor seconds, outpost owners, large mode
    float4 shutterParams;  // x = shutterSec, yzw = reserved
    float4 renderClockSec; // x = rebased clock sec, y = imaging preset, z = reflectCourt, w = reserved
    float4 rayCount, rayMix, colorGrade, cameraFx, deviceLights[2], bladeState[2];
    float4 arenaBounds;      // halfW, halfD, hasProps, floorBaseY
    float4 dynamicLightMeta; // x = activeDynamicRobotLights, y = rayInstanceMask, zw = reserved
    float4 dynamicLightPos[448]; // world xyz, emitting area (7 * 64)
    float4 dynamicLightDir[448]; // outward xyz, robot index * 7 + local channel
    float4 robotLeds[64];        // team, armor power, rear strip fraction, RobotLedState
    float4 robotArmor[64];       // one-based atlas tile, coverage, heat ratio, thermal lock
    float4 clipPlanes; // near, far, near/(far-near), unused
    float4 frameMeta;           // calibrated camera, sample count, output width, height
};
bool calibratedCamera() { return frameMeta.x > .5; }
// Linear albedo and metallic are shared by primary surfaces and reflected hits.
#include "appearance.hlsli"
struct ProjectileGpu {
    float4 positionAndRadius;
    float4 velocity;
    float4 colorAndIntensity;
    float4 state; // x = sleeping, y = spawn clock, z = flight age, w = heavy round
};
StructuredBuffer<ProjectileGpu> Projectiles;
// Equirectangular mip texels near a pole represent the same directions.
// Average opposing longitudes as the lobe starts spanning the pole.
float3 filteredProbe(Texture2D<float4> image, SamplerState samp, float3 dir, float lod) {
    float radius=length(dir.xz);
    float longitude=radius>1.e-6 ? atan2(dir.z,dir.x)*.15915494 : 0.;
    float2 uv=float2(longitude+.5,acos(clamp(dir.y,-1,1))*.31830989);
    float3 sampleValue=image.SampleLevel(samp,uv,lod).rgb;
    float extent=min(.9,exp2(lod)*.006136);
    if(radius>=extent) return sampleValue;
    float3 mean=sampleValue;
    [unroll] for(int k=1;k<4;k++)
        mean+=image.SampleLevel(samp,float2(frac(uv.x+.25*k),uv.y),lod).rgb;
    return lerp(mean*.25,sampleValue,smoothstep(0.,extent,radius));
}
float3 transformPosition(float3 p, float group, bool prior) {
    if(group<=0 || group>=49) return p;
    uint row = uint(group) * 3u;
    float4 p4 = float4(p, 1);
    if (prior) return float3(dot(previousPropTransforms[row], p4),
                             dot(previousPropTransforms[row+1], p4),
                             dot(previousPropTransforms[row+2], p4));
    return float3(dot(propTransforms[row], p4),
                  dot(propTransforms[row+1], p4),
                  dot(propTransforms[row+2], p4));
}
float3 transformNormal(float3 n, float group) {
    uint row = uint(group) * 3u;
    return safeUnit(float3(dot(propTransforms[row].xyz,n),
                           dot(propTransforms[row+1].xyz,n),
                           dot(propTransforms[row+2].xyz,n)), float3(0,1,0));
}
struct ArmorEmitter {
    float3 position; float area; float3 radiance; float coverage;
    float3 outward; float padding; float4 animation;
};
float3 teamColor(uint team) {
    return team==0 ? float3(1,.006,.002) : float3(.008,.055,1);
}
bool printedDeck(float4 binding) { return binding.y == 0. && binding.z < 0.; }
float3 applyFieldPaint(float3 base, float3 mask) {
    float coverage = saturate(mask.r + mask.g + mask.b);
    return base * (1. - coverage) + .75 * (mask.r * teamColor(0) + mask.g + mask.b * teamColor(1));
}
// Shared by primary surfaces, reflected hits and area-light spill.
static const float3 rearYellow = float3(1., .69, .001);
static const float3 rearGreen = float3(.01558, 1., .34096);
float3 auxiliaryColor(float4 robot) {
    uint state = uint(robot.w);
    if (state == 4u) return 0.;
    if (state == 3u || state == 5u || state == 8u) return rearYellow;
    if (state == 6u || state == 7u) return rearGreen;
    if (state == 1u || state == 2u) {
        float hz = state == 2u ? 8. : 4.;
        return frac(renderClockSec.x * hz) < .55 ? 1. : 0.;
    }
    return teamColor(uint(robot.x)) * robot.y;
}
float aaLess(float value, float threshold, float fp) {
    if (fp <= 0.) return value < threshold ? 1. : 0.;
    float w = max(fp * .75, 1e-4);
    return 1. - smoothstep(threshold - w, threshold + w, value);
}
float aaBand(float dist, float halfWidth, float fp) {
    if (fp <= 0.) return dist < halfWidth ? 1. : 0.;
    float w = max(fp * .75, 1e-4);
    float coverage = saturate(halfWidth / max(w, 1e-4));
    float edge = 1. - smoothstep(max(halfWidth - w, 0.), halfWidth + w, dist);
    return edge * coverage;
}
float aaPulse(float phase, float duty, float fp) {
    if (fp <= 0.) return step(frac(phase), duty);
    float w = max(fp * .75, 1e-4);
    float f = frac(phase);
    float rise = smoothstep(0., w, f);
    float fall = 1. - smoothstep(duty - w, duty + w, f);
    float nyquist = smoothstep(.30, .60, fp);
    return lerp(rise * fall, duty, nyquist);
}
float3 healthBarColor(float4 robot, float lateral, bool areaLight, float lateralFp = 0.) {
    uint state = uint(robot.w);
    if (state == 3u || state == 8u) return rearYellow;
    if (state == 4u || robot.z <= 0.) return 0.;
    bool green = state == 6u || state == 7u;
    float3 color = green ? rearGreen : teamColor(uint(robot.x)) * robot.y;
    // The emitter area is already scaled to the illuminated fraction on the CPU.
    if (areaLight || robot.z >= 1.) return color;
    // Anchor the LI01 strip at the left root (-Z) and shrink from right to left across all states.
    float position = .5 + .5 * lateral;
    if (state == 6u) {
        float sweep = frac(renderClockSec.x / 1.1 - position / robot.z);
        color *= .58 + 1.25 * (1. - smoothstep(.02, .39, sweep));
    }
    float posFp = green ? .5 * lateralFp : lateralFp;
    float halfBand = (posFp > 0.) ? max(posFp * .75, .004) : .004;
    return color * (1. - smoothstep(robot.z - halfBand, robot.z + halfBand, position));
}
bool armorScreen(float role) { return role == 21. || role == 22. || role == 23.; }
bool frontLamp(float role) { return armorScreen(role) || role == 19. || role == 20. || role == 24.; }
float screenTile(float role, uint robot) {
    return role == 21. ? robotArmor[robot].x : (role == 22. ? 5. : 6.);
}
float3 robotIrradiance(float4 direction, float3 L, float distanceSq, float area) {
    uint id = uint(direction.w), channel = id % 7u;
    // Use the whole screen to bound its solid angle and the integrated
    // mask to weight the fraction occupied by emitting LEDs.
    float cosine = saturate(dot(-L, direction.xyz));
    float radiusSq = area / 3.141593;
    float nearField = smoothstep(.0001, .0004, distanceSq) * distanceSq / (distanceSq + 9. * radiusSq);
    float4 robot = robotLeds[id / 7u];
    if (channel < 4u)
        return armorRadiance(uint(robot.x)) * robotArmor[id / 7u].y * cosine * nearField;
    float3 color = channel == 4u ? healthBarColor(robot, 0., true) : auxiliaryColor(robot);
    return 26. * cosine * nearField * color;
}
static const float3 propGreen = float3(.01558, 1., .34096);
float3 coreLight(uint team, uint role, uint slot) {
    float4 state=coreState[team];
    uint stage=uint(state.x);
    uint group=min(role-7u,2u);
    uint overrideValue=uint(overrides[team][group]);
    uint mode=overrideValue%8, hue=overrideValue/8;
    float3 color=hue==0 ? teamColor(team) : hue==1 ? teamColor(0) : hue==2 ? teamColor(1) : hue==3 ? propGreen : 1.;
    if(stage!=0) return coreLights(stage, role, slot, uint(state.y), uint(state.z), temporal.w, color);
    if(hue==0 || mode==2) return 0;
    if(role==7 && mode==6) {
        uint target=uint(state.y);
        bool goal=target==18 ? slot==17 || slot==19 : slot==target;
        return goal ? color : 0.;
    }
    if(role==7 && mode==5) {
        float position=slot>18 ? slot-1 : slot;
        float tail=frac(temporal.w*.6-position/36.);
        return color*(1.-smoothstep(.025,.24,tail));
    }
    float manualHz=mode==3 ? 1 : mode==4 ? 3 : 0;
    return color*step(frac(temporal.w*manualHz),.49999);
}
float rotorLight(uint team, float arm, float3 p, float3 localFp = 0.) {
    float4 state=energyState[team];
    float2 delta=float2((p.x-p.z)*.70710678,p.y-2.597);
    uint armIndex=min(uint(arm),5u);
    uint bit=1u<<armIndex;
    uint stage=state.x==5 ? 4 : state.x==2 || state.x==3 ? 3 :
               (uint(state.z)&bit)!=0 ? 2 : (uint(state.y)&bit)!=0 ? 1 : 0;
    if(bladeState[team].z>0) stage=arm==5 ? uint(bladeState[team].y) : (uint(bladeState[team].x)>>(3*armIndex))&7u;
    bool manual=bladeState[team].z>0;
    if(!manual && stage==4) return step(frac(temporal.w*3),.5);
    if(arm==5) {
        if(bladeState[team].z>0) return stage==0 ? 0. : 1.;
        return state.x==2 ? 1.35 : state.x>0 ? .35 : 0.;
    }
    if(!manual && state.x==0) return 0;
    float2 radial=float2(sin(arm*1.256637),cos(arm*1.256637));
    float2 tangent=float2(radial.y,-radial.x);
    float along=dot(delta,radial), across=abs(dot(delta,tangent));
    float2 rVec=delta-.698*radial;
    float radius=length(rVec);
    bool useAA = any(localFp > 0.);
    float2 deltaFp = useAA ? float2((localFp.x + localFp.z) * .70710678, localFp.y) : float2(0., 0.);
    float alongFp = useAA ? dot(abs(radial), deltaFp) : 0.;
    float acrossFp = useAA ? dot(abs(tangent), deltaFp) : 0.;
    float2 rDir = radius > 1e-5 ? abs(rVec) / radius : float2(.70710678, .70710678);
    float radiusFp = useAA ? dot(rDir, deltaFp) : 0.;
    if(manual) {
        if(!stage) return 0;
        if(stage==4) return 1.;
        if(stage==3) {
            if(!useAA) return radius>.132 || radius<.032 ? 1. : 0.;
            float inner = aaLess(radius, .032, radiusFp);
            float outer = 1. - aaLess(radius, .132, radiusFp);
            return max(inner, outer);
        }
        float inDisk = useAA ? aaLess(radius, .155, radiusFp) : (radius < .155 ? 1. : 0.);
        float diskVal = 0.;
        if(inDisk > 0.) {
            float m = max(aaLess(radius, .026, radiusFp), aaBand(abs(radius - .136), .012, radiusFp));
            if(stage==2) {
                float ring2 = aaBand(abs(radius - .074), .012, radiusFp);
                float crossX = aaBand(across, .008, acrossFp);
                float crossY = aaBand(abs(along - .698), .008, alongFp);
                m = max(m, max(ring2, max(crossX, crossY)));
            }
            diskVal = m;
        }
        float stripeVal = aaPulse((along + across * .8) * 7., .42, (alongFp + acrossFp * .8) * 7.);
        return lerp(stripeVal, diskVal, inDisk);
    }
    bool large=bladeState[team].y>0;
    if(stage==3) return 1.25;
    if(large && along>.205-alongFp && along<.525+alongFp && across<.028+acrossFp) {
        float boxMask = useAA
            ? (1. - aaLess(along, .205, alongFp)) * aaLess(along, .525, alongFp) * aaLess(across, .028, acrossFp)
            : (along > .205 && along < .525 && across < .028 ? 1. : 0.);
        if(boxMask > .001) {
            float segment = (along - .205) / .064;
            float segFp = alongFp / .064;
            float litBar = (floor(segment) < state.w) ? aaPulse(segment, .83, segFp) : 0.;
            float segVal = lerp(.015, 1.3, litBar);
            if(!useAA || boxMask >= .999) return segVal;
            float bg = stage == 2 ? .85 : (stage == 0 ? 0. : .025 + 1.2 * (1. - smoothstep(.24, .42, frac((along + across * .92) * 8. - temporal.w * 3.2))));
            return lerp(bg, segVal, boxMask);
        }
    }
    if(!stage) return 0;
    if(stage==2) return .85;
    float inDisk = useAA ? aaLess(radius, .155, radiusFp) : (radius < .155 ? 1. : 0.);
    float flow = frac((along + across * .92) * 8. - temporal.w * 3.2);
    float bladeVal = .025 + 1.2 * (1. - smoothstep(.24, .42, flow));
    if(inDisk <= .001) return bladeVal;
    float m = max(aaLess(radius, .019, radiusFp), aaBand(abs(radius - .138), .009, radiusFp));
    if(large) {
        float ring2 = aaBand(abs(radius - .074), .007, radiusFp);
        float crossX = aaBand(across, .005, acrossFp);
        float crossY = aaBand(abs(along - .698), .005, alongFp);
        m = max(m, max(ring2, max(crossX, crossY)));
    }
    float diskVal = lerp(.015, 1.4, m);
    return lerp(bladeVal, diskVal, inDisk);
}
float3 propEmission(float4 source, float4 binding, float3 p, float3 localFp = 0.) {
    uint role=uint(binding.y), team=min(uint(binding.z),1u);
    if(role==0) return source.rgb*source.a;
    float4 tower=towerState[team];
    bool useAA = any(localFp > 0.);
    if(role==14) {
        float2 offset=float2((p.x-p.z)*.70710678,p.y-2.597)-.698*float2(sin(binding.w*1.256637),cos(binding.w*1.256637));
        float dist=length(offset);
        float mask = 1.;
        if(useAA) {
            float2 deltaFp=float2((localFp.x+localFp.z)*.70710678,localFp.y);
            float2 dir=dist>1e-5 ? abs(offset)/dist : float2(.70710678,.70710678);
            mask = aaLess(dist, .151, dot(dir, deltaFp));
            if(mask<=.001) return 0;
        } else if(dist>.151) {
            return 0;
        }
        return source.rgb*source.a*rotorLight(team,binding.w,p,localFp)*mask;
    }
    if(role==11) return source.rgb*source.a;
    if(role==12) return 0;
    if(role==13) return source.rgb*source.a;
    if(role==10) return 0;
    if(role==5 || role==6) return (role==5 ? tower.x : tower.y)>0 ? propGreen*source.a : 0.;
    if(role>=7 && role<=9) return 18.*coreLight(team,role,uint(binding.w));
    if(role==1) return source.rgb*source.a*rotorLight(team,binding.w,p,localFp);
    if (role == 22) return tower.x > 0. ? armorRadiance(team) : 0.;
    if (role == 23) return tower.y > 0. ? armorRadiance(uint(propClock[team+1] + .5)) : 0.;
    // 4 and 15 are the constant team lights on the dart detectors.
    bool post=role==4 || role==16;
    float fraction=post ? tower.y : tower.x;
    float2 span=role==16 ? float2(.441,1.022) : role==3 ? float2(.7096,1.0086) : float2(.614,1.03);
    float height=saturate((p.y-span.x)/(span.y-span.x));
    float heightFp=useAA ? localFp.y/max(span.y-span.x,1e-4) : 0.;
    if(role==3) {
        if(fraction<=0) return 0;
        float halfLo=max(.018,heightFp*.75);
        float halfHi=max(.012,heightFp*.75);
        float lit=1.-smoothstep(fraction-halfLo,fraction+halfHi,height);
        float bleed=exp2(-28.*max(0.,height-fraction))*.24;
        float3 baseCol=teamColor(team);
        float3 hotCore=team==0 ? float3(.15,.08,.05) : float3(.05,.12,.15);
        return (baseCol*(lit+bleed)+hotCore*lit)*source.a*smoothstep(0.,.10,tower.z);
    }
    if(fraction<=0) return 0;
    float stripCov=1.;
    if(role!=4 && role!=15) {
        if(useAA) {
            stripCov=aaLess(height, fraction, heightFp);
            if(stripCov<=.001) return 0;
        } else if(height>fraction) {
            return 0;
        }
    }
    return teamColor(post ? uint(propClock[team+1] + 0.5) : team)*source.a*stripCov;
}

float3 surfaceEmission(float4 source, float4 binding, float3 local, uint robotIndex, float3 localFp = 0.) {
    if (printedDeck(binding)) return 0;
    uint role = uint(binding.y);
    float3 light = 0;
    if (role == 21u) return robotArmor[robotIndex].x > 0. ? armorRadiance(uint(robotLeds[robotIndex].x)) : 0.;
    if (role == 24u) {
        float4 heat = robotArmor[robotIndex];
        if (heat.x == 0.) return 0.;
        if (heat.w > 0. || heat.z >= 1.) return source.a * float3(.43415,.05127,1.);
        float position = (dot(local,source.xyz) - binding.z) * binding.w;
        return position < heat.z ? source.a * teamColor(uint(robotLeds[robotIndex].x)) : 0.;
    }
    if (role == 19u || role == 20u) {
        float4 robot = robotLeds[robotIndex];
        float lateral = (dot(local, source.xyz) - binding.z) * binding.w;
        float lateralFp = dot(localFp, abs(source.xyz)) * abs(binding.w);
        light = source.a * (role == 19u ? healthBarColor(robot, lateral, false, lateralFp) : auxiliaryColor(robot));
    } else {
        light = propEmission(source, binding, local, localFp);
    }
    return light;
}

float3 diffuserColor(float3 base,float role,float3 light) {
    if(role==0 || role==10 || armorScreen(role)) return base;
    if(role==7 && !any(light>0)) return float3(.115,.12,.128);
    return any(light>0) ? saturate(light)*.18 : float3(.018,.020,.026);
}
