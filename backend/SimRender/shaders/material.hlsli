#include "frame.hlsli"

cbuffer Surface { float4 tint, emission, factors, animation; };
struct BoneSlot {
    float4 cur0, cur1, cur2;
    float4 prev0, prev1, prev2;
    float4 meta; // robot index, moved flag, reserved, unit number
};
StructuredBuffer<BoneSlot> BoneTransforms;
struct Input { float3 p:ATTRIB0; float3 n:ATTRIB1; float2 uv:ATTRIB2; uint instanceSlot:ATTRIB3; };
struct Vertex {
    float4 pos:SV_POSITION;
    centroid float3 p:TEXCOORD0;
    centroid float3 n:TEXCOORD1;
    centroid float2 uv:TEXCOORD2;
    centroid float viewZ:TEXCOORD3;
    centroid float3 local:TEXCOORD4;
    nointerpolation uint boneSlot:TEXCOORD5;
};
float3 transformVertexPos(float3 p, float group, uint boneSlot, bool prior) {
    if (boneSlot > 0u) {
        BoneSlot b = BoneTransforms[boneSlot];
        float4 p4 = float4(p, 1.);
        if (prior) return float3(dot(b.prev0, p4), dot(b.prev1, p4), dot(b.prev2, p4));
        return float3(dot(b.cur0, p4), dot(b.cur1, p4), dot(b.cur2, p4));
    }
    if (uint(animation.y) == 18u) {
        float2 snap = floor(now.eye.xz * 0.1) * 10.0;
        return float3(p.x + snap.x, p.y, p.z + snap.y);
    }
    return transformPosition(p, group, prior);
}
float3 transformVertexNormal(float3 n, float group, uint boneSlot) {
    if (boneSlot > 0u) {
        BoneSlot b = BoneTransforms[boneSlot];
        return safeUnit(float3(dot(b.cur0.xyz, n), dot(b.cur1.xyz, n), dot(b.cur2.xyz, n)), float3(0, 1, 0));
    }
    return transformNormal(n, group);
}
float3 materialEmission(float3 local, uint boneSlot) {
    uint robotIndex = boneSlot > 0u ? uint(BoneTransforms[boneSlot].meta.x) : 0u;
    return surfaceEmission(emission, animation, local, robotIndex, fwidth(local));
}
float4 shadowClip(float3 p) {
    if (arenaBounds.z < -0.5) {
        float2 shCenter = floor(now.eye.xz * 0.5) * 2.0;
        return float4((p.x - shCenter.x) / 22.0, (p.z - shCenter.y) / 22.0, (20. - p.y) / 40., 1);
    }
    float2 sh = max(arenaBounds.xy + float2(1.2, 1.2), float2(4., 4.));
    return float4(p.x/sh.x, p.z/sh.y, (20.-p.y)/40., 1);
}
Texture2D BaseMap, NormalMap, MrMap, EmissionMap;
SamplerState BaseMap_sampler,NormalMap_sampler,MrMap_sampler,EmissionMap_sampler;
// The chart identifies the physical deck. Its RGB channels store prefiltered
// area coverage. At magnification the signed edge distance in A resolves a
// single screen-pixel transition even for a diagonal seen from up close.
float3 fieldPaint(float3 base, float3 world) {
    if (!printedDeck(animation)) return base;
    float2 uv = world.xz * emission.xy + emission.zw;
    uint w, h;
    EmissionMap.GetDimensions(w, h);
    float2 size = float2(w, h);
    float2 dx = ddx(uv), dy = ddy(uv);
    float span = length(dx * size) + length(dy * size);
    // Keep the entire anisotropic footprint inside the 64-texel chart gutter.
    // Beyond mip 5 attenuate unresolved coverage continuously at the horizon.
    float scale = 32. / max(32., span);
    float4 mask = EmissionMap.SampleGrad(EmissionMap_sampler, uv, dx * scale, dy * scale);
    float distance = (mask.a - .5) * 4.;
    float width = max(fwidth(distance), .003);
    float edge = saturate(distance / width + .5);
    float3 color = mask.rgb / max(mask.r + mask.g + mask.b, .001);
    float2 footprint = fwidth(uv) * size;
    float fade = smoothstep(.55, 1.2, max(footprint.x, footprint.y));
    return applyFieldPaint(base, lerp(color * edge, mask.rgb, fade) * scale);
}
float2 robotUv(float2 uv, uint slot) {
    if (slot != 0u && animation.w < 0. && animation.z == 3.) {
        uint unit = uint(BoneTransforms[slot].meta.w);
        uint column = unit == 7u ? 5u : (unit >= 1u && unit <= 5u ? unit - 1u : 2u);
        uv.x = (float(column) + lerp(.008, .992, uv.x)) / 6.;
    }
    return uv;
}
float4 robotSurface(float3 local, out float roughness) {
    uint group = uint(animation.z);
    float4 finish = robotFinish(group, roughness);
    bool carbon = group == 1u && dynamicLightMeta.y < .5;
    bool brushed = group == 2u && dynamicLightMeta.z > .5;
    // Object-space textile coordinates stay attached to moving links. Fade at the Nyquist limit.
    float2 uv = local.xy + local.z * float2(.68, -.72);
    float2 cell = uv * (carbon ? 385. : brushed ? 1800. : 895.);
    float2 footprint = fwidth(cell);
    float weight = 1. - smoothstep(.25, 1.45, max(footprint.x, footprint.y));
    float2 weave = cos(6.2831853 * cell);
    float stripe = frac(dot(floor(cell), float2(.25, -.25)));
    float grain = carbon ? (stripe < .5 ? weave.x : weave.y) + (stripe < .5 ? -.45 : .45)
                         : brushed ? weave.y : .5 * (weave.x + weave.y);
    finish.rgb *= 1. + weight * (carbon ? .25 : .085) * grain;
    roughness += weight * grain * .055;
    return finish;
}
Texture3D<float2> SurfaceNoise;
SamplerState SurfaceNoise_sampler;

// Coordinates are in voxels. The sampler interpolates between adjacent 3D
// mip levels. Fade the remaining contrast for unresolved, oblique footprints.
float surfaceGrain(float3 cell) {
    float3 footprint = fwidth(cell);
    float span = max(max(footprint.x, footprint.y), footprint.z);
    float value = SurfaceNoise.Sample(SurfaceNoise_sampler, cell / 64.).r;
    float fade = calibratedCamera() ? smoothstep(.65, 2.4, span) : smoothstep(.28, .55, span);
    return (2. * value - 1.) * (1. - fade);
}

float carbonTwill(float3 local) {
    // Project along the dominant link-local face normal. Many CAD plates have
    // no UVs and can rotate independently of both the chassis and camera.
    float3 tow = local / .0032;
    float3 dx = ddx(tow), dy = ddy(tow);
    float3 face = abs(cross(dx, dy));
    if (face.x > max(face.y, face.z)) {
        tow = tow.zyx;
        dx = dx.zyx;
        dy = dy.zyx;
    } else if (face.y > face.z) {
        tow = tow.xzy;
        dx = dx.xzy;
        dy = dy.xzy;
    }
    // fwidth in the selected plane, without differentiating the face selection.
    float2 footprint = abs(dx.xy) + abs(dy.xy);
    float2 weave = SurfaceNoise.SampleGrad(SurfaceNoise_sampler, tow / 8., dx / 8., dy / 8.);
    float fade = 1. - smoothstep(.48, 1.65, max(footprint.x, footprint.y));
    return (2. * weave.g - 1. + .16 * (2. * weave.r - 1.)) * fade;
}

void finishSurface(float3 local, inout float4 base, inout float4 normal) {
    bool replaceFinish = animation.w < 0. && animation.z != 3.;
    if (settings.x <= 1. || renderClockSec.y == 2.) {
        if (replaceFinish) base = robotSurface(local, normal.w);
        return;
    }
    if (replaceFinish) {
        uint group = uint(animation.z);
        base = robotFinish(group, normal.w);
        if (group == 1u && dynamicLightMeta.y < .5) {
            float twill = carbonTwill(local);
            base.rgb *= 1. + .34 * twill;
            normal.w -= .064 * twill;
        } else {
            // Long tool marks along the machining axis, softer on anodised aluminium.
            bool metal = group == 2u;
            float3 scale = metal ? float3(65., 880., 660.) : float3(650., 650., 650.);
            float grain = surfaceGrain(local * scale);
            float contrast = metal ? (dynamicLightMeta.z > .5 ? 1. : .78) : .55;
            base.rgb *= 1. + .17 * grain * contrast;
            normal.w += .069 * grain * contrast;
        }
    } else if (animation.y == 0. && animation.z == 4.) {
        float grain = surfaceGrain(local * 430.);
        base.rgb *= 1. + .32 * grain;
        normal.w = saturate(normal.w + .085 * grain);
    } else if (animation.y == 0. && animation.z == 5.) {
        float wall = 1. - smoothstep(.35, .86, abs(normal.y));
        float fleck = surfaceGrain(local * 260.);
        float dust = surfaceGrain(local * float3(16., 26., 16.));
        float stain = (1. - smoothstep(.015, .23, local.y)) * (.14 + .08 * dust);
        base.rgb *= 1. + wall * (.11 * fleck - stain);
        normal.w = saturate(normal.w + wall * (.06 * fleck + .3 * stain));
    }
}
struct GBuffer { float4 base:SV_Target0; float4 normal:SV_Target1; float viewZ:SV_Target2; float2 motion:SV_Target3; float4 emissive:SV_Target4; };
bool propMoved(uint group) {
    if (group == 0) return false;
    uint row = group * 3u;
    return any(propTransforms[row] != previousPropTransforms[row]) ||
           any(propTransforms[row+1] != previousPropTransforms[row+1]) ||
           any(propTransforms[row+2] != previousPropTransforms[row+2]);
}
float3 infiniteLabGridAlbedo(float2 worldXZ, float3 eyePos, out float roughOut) {
    // Analytically filtered fwidth() box-filter grid (zero moire aliasing at grazing angles)
    float2 fw = max(fwidth(worldXZ), float2(1e-5, 1e-5));

    // 1m minor grid (line width ~2.2 cm)
    float2 uv1 = worldXZ + 0.5;
    float2 w1 = clamp(float2(0.022, 0.022), fw, 0.5);
    float2 aa1 = fw * 1.5;
    float2 g1 = 1.0 - abs(frac(uv1) * 2.0 - 1.0);
    float2 l1 = smoothstep(w1 + aa1, w1 - aa1, g1) * saturate(0.022 / w1);
    float minorLine = lerp(l1.x, 1.0, l1.y);

    // 5m major grid (line width ~4.2 cm)
    float2 uv5 = worldXZ * 0.2 + 0.5;
    float2 fw5 = fw * 0.2;
    float2 w5 = clamp(float2(0.0084, 0.0084), fw5, 0.5);
    float2 aa5 = fw5 * 1.5;
    float2 g5 = 1.0 - abs(frac(uv5) * 2.0 - 1.0);
    float2 l5 = smoothstep(w5 + aa5, w5 - aa5, g5) * saturate(0.0084 / w5);
    float majorLine = lerp(l5.x, 1.0, l5.y);

    // Subtle checker micro-contrast per 1m tile for speed perception while driving
    float2 tile = floor(worldXZ);
    float checker = fmod(abs(tile.x + tile.y), 2.0);
    float checkerFade = 1.0 - smoothstep(14.0, 42.0, length(worldXZ - eyePos.xz));

    float dist = length(worldXZ - eyePos.xz);
    float gridFade = 1.0 - smoothstep(28.0, 86.0, dist);
    float3 baseFloor = float3(0.036, 0.044, 0.058) + checker * checkerFade * float3(0.005, 0.007, 0.009);
    float3 col = baseFloor;
    col = lerp(col, float3(0.105, 0.132, 0.172), minorLine * 0.65 * gridFade);
    col = lerp(col, float3(0.205, 0.255, 0.325), majorLine * 0.90 * gridFade);

    // Origin X/Z crosshairs (clean red/blue axis guides near origin, subtle extension further out)
    float xAxisMask = (1.0 - smoothstep(0.025, 0.025 + fw.y * 1.5, abs(worldXZ.y))) * saturate(0.035 / max(fw.y, 0.035));
    float zAxisMask = (1.0 - smoothstep(0.025, 0.025 + fw.x * 1.5, abs(worldXZ.x))) * saturate(0.035 / max(fw.x, 0.035));
    float nearOriginX = 1.0 - smoothstep(2.5, 4.5, abs(worldXZ.x));
    float nearOriginZ = 1.0 - smoothstep(2.5, 4.5, abs(worldXZ.y));
    float3 xCol = worldXZ.x >= 0.0 ? float3(0.75, 0.18, 0.22) : float3(0.42, 0.48, 0.56);
    float3 zCol = worldXZ.y >= 0.0 ? float3(0.16, 0.56, 0.82) : float3(0.42, 0.48, 0.56);
    col = lerp(col, xCol, xAxisMask * lerp(0.28, 0.92, nearOriginX) * gridFade);
    col = lerp(col, zCol, zAxisMask * lerp(0.28, 0.92, nearOriginZ) * gridFade);
    float originDot = 1.0 - smoothstep(0.075, 0.075 + max(fw.x, fw.y) * 1.5, max(abs(worldXZ.x), abs(worldXZ.y)));
    col = lerp(col, float3(0.86, 0.90, 0.96), originDot * gridFade);

    roughOut = lerp(0.56, 0.76, saturate((minorLine * 0.4 + majorLine * 0.8) * gridFade));
    return col;
}
// Mips filter each source separately. Bound their combined modulation of both
// albedo and GGX roughness before the finest period falls below two pixels.
void filterRobotFinish(float3 local, inout float4 base, inout float roughness) {
    uint group = uint(animation.z);
    float frequency = group == 2u ? (dynamicLightMeta.z > .5 ? 1800. : 895.)
                                 : (dynamicLightMeta.y < .5 ? 385. : 895.);
    float3 span = fwidth(local) * frequency;
    float fade = smoothstep(.15, .50, max(span.x, max(span.y, span.z)));
    float meanRoughness;
    float4 mean = robotFinish(group, meanRoughness);
    base = lerp(base, mean, fade);
    roughness = lerp(roughness, meanRoughness, fade);
}

float sampleCutoutAlpha(float rawAlpha) {
    if (tint.a >= .99) return 1.;
    if (frameMeta.y > 1.5 && !calibratedCamera()) {
        float sharpened = saturate((rawAlpha - .5) / max(fwidth(rawAlpha), 1e-4) + .5);
        clip(sharpened - .002);
        return sharpened;
    }
    clip(rawAlpha - .5);
    return 1.;
}

GBuffer sampleMaterial(Vertex v, out float cutoutAlpha) {
    GBuffer o = (GBuffer)0;
    cutoutAlpha = 1.;
    if (uint(animation.y) == 18u) {
        float gridRough = 0.60;
        float3 gridCol = infiniteLabGridAlbedo(v.p.xz, now.eye.xyz, gridRough);
        o.base = float4(gridCol, 0.06);
        o.normal = float4(0, 1, 0, gridRough);
        o.viewZ = v.viewZ;
        o.motion = 0;
        if (settings.w != 0) {
            float3 oldRel = v.p - previous.eye.xyz;
            float oldZ = dot(oldRel, previous.forward.xyz);
            float3 currentRel = v.p - now.eye.xyz;
            float currentZ = dot(currentRel, now.forward.xyz);
            if (oldZ > .001 && currentZ > .001) {
                float2 currentNdc = float2(dot(currentRel, now.right.xyz) * lens.x, dot(currentRel, now.up.xyz) * lens.y) / currentZ;
                float2 oldNdc = float2(dot(oldRel, previous.right.xyz) * lens.x, dot(oldRel, previous.up.xyz) * lens.y) / oldZ;
                o.motion = (oldNdc - currentNdc) * float2(.5, -.5);
            }
        }
        o.emissive = float4(0, 0, 0, 0);
        return o;
    }
    float4 baseSample = BaseMap.Sample(BaseMap_sampler, robotUv(v.uv, v.boneSlot));
    cutoutAlpha = sampleCutoutAlpha(baseSample.a);
    float3 n=safeUnit(v.n,float3(0,1,0));
    if(factors.z>0) {
    float3 dp1=ddx(v.p),dp2=ddy(v.p); float2 du1=ddx(v.uv),du2=ddy(v.uv);
    float det=du1.x*du2.y-du1.y*du2.x;
    float3 T=dp1*du2.y-dp2*du1.y; T=safeUnit((T-n*dot(T,n))*sign(det),float3(1,0,0));
    float3 B=cross(n,T)*sign(dot(cross(n,T),(dp2*du1.x-dp1*du2.x)*sign(det)));
    float3 bump=NormalMap.Sample(NormalMap_sampler,v.uv).xyz*2-1;
    if(abs(det)>1e-14) n=safeUnit(n*bump.z+factors.z*(T*bump.x+B*bump.y),n);
    }
    float4 mr=MrMap.Sample(MrMap_sampler,v.uv);
    o.base=float4(fieldPaint(tint.rgb*baseSample.rgb, v.p),saturate(mr.b*factors.y));
    o.normal=float4(n,clamp(mr.g*factors.x,.06,1)); o.viewZ=v.viewZ;
    finishSurface(v.local, o.base, o.normal);
    o.motion=0;
    // Reproject only moving geometry. A stationary draw has exact zero velocity,
    // including when other props in the same frame are animated.
    bool moved = v.boneSlot > 0u ? (BoneTransforms[v.boneSlot].meta.y > .5) : propMoved(uint(animation.x));
    if(settings.w!=0 || moved){
        float3 oldWorld=transformVertexPos(v.local,animation.x,v.boneSlot,true);
        float3 oldRel=oldWorld-previous.eye.xyz;
        float oldZ=dot(oldRel,previous.forward.xyz);
        float3 currentRel=v.p-now.eye.xyz;
        float currentZ=dot(currentRel,now.forward.xyz);
        if(oldZ>.001 && currentZ>.001) {
            float2 currentNdc=float2(dot(currentRel,now.right.xyz)*lens.x,
                                     dot(currentRel,now.up.xyz)*lens.y)/currentZ;
            float2 oldNdc=float2(dot(oldRel,previous.right.xyz)*lens.x,
                                 dot(oldRel,previous.up.xyz)*lens.y)/oldZ;
            o.motion=(oldNdc-currentNdc)*float2(.5,-.5);
        }
    }
    float3 light = materialEmission(v.local, v.boneSlot);
    if (!calibratedCamera()) {
        if (animation.w < 0. && animation.z != 3.)
            filterRobotFinish(v.local, o.base, o.normal.w);
        // The housing is opaque behind the printed number and the face LEDs.
        if (dot(v.n, now.eye.xyz - v.p) <= 0.) {
            if (robotLamp(animation.y)) light = 0.;
            if (animation.w < 0. && animation.z == 3.) o.base.rgb = .021;
        }
    }
    o.base.rgb=diffuserColor(o.base.rgb,animation.y,light);
    o.emissive=float4(light.rgb*EmissionMap.Sample(EmissionMap_sampler,v.uv).rgb,factors.w); return o;
}

GBuffer sampleMaterial(Vertex v) {
    float unusedCutoutAlpha;
    return sampleMaterial(v, unusedCutoutAlpha);
}
