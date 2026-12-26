#include "frame.hlsli"

struct DebugLineGpu {
    float4 p0AndWidth; // xyz = world p0 (glTF Y-up), w = stroke width or node radius in output pixels
    float4 p1AndStyle; // xyz = world p1 (glTF Y-up), w = style (0 = solid, 1 = dashed, 2 = glowing node)
    float4 color;      // rgba in sRGB display space
};
StructuredBuffer<DebugLineGpu> DebugLines;

struct DebugLineVertex {
    float4 pos       : SV_POSITION;
    float4 color     : TEXCOORD0;
    float4 localInfo : TEXCOORD1; // x = alongPx, y = acrossPx, z = segLenPx, w = halfWidthPx
    float4 depthInfo : TEXCOORD2; // x = invViewZ, y = screenU, z = screenV, w = style
};

DebugLineVertex DebugLineVS(uint vid : SV_VertexID, uint inst : SV_InstanceID) {
    DebugLineVertex o = (DebugLineVertex)0;
    DebugLineGpu seg = DebugLines[inst];
    if (seg.color.a <= 0.001) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }

    static const float2 kQuad[6] = {
        float2(0.0, -1.0), float2(1.0, -1.0), float2(0.0,  1.0),
        float2(1.0, -1.0), float2(1.0,  1.0), float2(0.0,  1.0)
    };
    float2 q = kQuad[vid % 6u];
    float2 outSize = max(frameMeta.zw, float2(1.0, 1.0));
    float style = seg.p1AndStyle.w;

    if (style > 1.5) {
        // Glowing 3D node centered at p0
        float4 clip = project(seg.p0AndWidth.xyz, now);
        if (clip.w <= 0.06 || clip.w > 80.0) {
            o.pos = float4(2.0, 2.0, 0.0, 1.0);
            return o;
        }
        float2 ndc = clip.xy / clip.w;
        if (abs(ndc.x) > 1.2 || abs(ndc.y) > 1.2) {
            o.pos = float4(2.0, 2.0, 0.0, 1.0);
            return o;
        }
        float radiusPx = clamp(seg.p0AndWidth.w, 2.0, 18.0);
        float padPx = radiusPx + 2.5;
        float2 localPx = float2((q.x * 2.0 - 1.0) * padPx, q.y * padPx);
        float2 posNdc = ndc + float2(localPx.x * (2.0 / outSize.x), -localPx.y * (2.0 / outSize.y));
        o.pos = float4(posNdc, 0.0, 1.0);
        o.color = seg.color;
        o.localInfo = float4(localPx.x, localPx.y, 0.0, radiusPx);
        float2 uv = posNdc * float2(0.5, -0.5) + 0.5;
        o.depthInfo = float4(1.0 / clip.w, uv.x, uv.y, style);
        return o;
    }

    float3 a = seg.p0AndWidth.xyz;
    float3 b = seg.p1AndStyle.xyz;
    float za = dot(a - now.eye.xyz, now.forward.xyz);
    float zb = dot(b - now.eye.xyz, now.forward.xyz);
    const float nearZ = 0.06;
    if (za <= nearZ && zb <= nearZ) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }
    if (za < nearZ) {
        float t = (nearZ - za) / max(zb - za, 1e-5);
        a = lerp(a, b, t);
    } else if (zb < nearZ) {
        float t = (nearZ - zb) / max(za - zb, 1e-5);
        b = lerp(b, a, t);
    }

    float4 clipA = project(a, now);
    float4 clipB = project(b, now);
    float2 ndcA = clipA.xy / clipA.w;
    float2 ndcB = clipB.xy / clipB.w;
    if (min(ndcA.x, ndcB.x) > 1.25 || max(ndcA.x, ndcB.x) < -1.25 ||
        min(ndcA.y, ndcB.y) > 1.25 || max(ndcA.y, ndcB.y) < -1.25) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }

    float2 pxA = (ndcA * float2(0.5, -0.5) + 0.5) * outSize;
    float2 pxB = (ndcB * float2(0.5, -0.5) + 0.5) * outSize;
    float2 delta = pxB - pxA;
    float segLenPx = length(delta);
    if (segLenPx < 0.25) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }

    float2 dir = delta / segLenPx;
    float2 perp = float2(-dir.y, dir.x);
    float halfW = clamp(seg.p0AndWidth.w * 0.5, 0.65, 6.0);
    float pad = halfW + 1.5;

    float alongPx = lerp(-pad, segLenPx + pad, q.x);
    float acrossPx = q.y * pad;
    float2 pxPos = pxA + dir * alongPx + perp * acrossPx;
    float2 uv = pxPos / outSize;
    float2 posNdc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    float tClamp = saturate(alongPx / max(segLenPx, 1e-4));
    float invZ = lerp(1.0 / clipA.w, 1.0 / clipB.w, tClamp);

    o.pos = float4(posNdc, 0.0, 1.0);
    o.color = seg.color;
    o.localInfo = float4(alongPx, acrossPx, segLenPx, halfW);
    o.depthInfo = float4(invZ, uv.x, uv.y, style);
    return o;
}

float4 DebugLinePS(DebugLineVertex i) : SV_Target {
    float style = i.depthInfo.w;
    float alpha = 0.0;
    float coreBoost = 0.0;

    if (style > 1.5) {
        float r = length(i.localInfo.xy);
        float radius = i.localInfo.w;
        float core = 1.0 - smoothstep(radius * 0.42 - 0.8, radius * 0.42 + 0.8, r);
        float ring = 1.0 - smoothstep(0.0, 1.2, abs(r - radius * 0.82) - 0.7);
        float halo = exp(-2.8 * (r / max(radius, 1.0)) * (r / max(radius, 1.0))) * 0.48;
        alpha = saturate(max(max(core, ring * 0.92), halo));
        coreBoost = core * 0.55;
    } else {
        float along = i.localInfo.x;
        float across = i.localInfo.y;
        float segLen = i.localInfo.z;
        float halfW = i.localInfo.w;
        float clamped = clamp(along, 0.0, segLen);
        float dist = length(float2(along - clamped, across));
        alpha = 1.0 - smoothstep(halfW - 0.75, halfW + 0.75, dist);
        coreBoost = (1.0 - smoothstep(0.0, max(halfW * 0.6, 0.6), dist)) * 0.25;
        if (style > 0.5) {
            float dash = frac(along / 12.0);
            float dashMask = smoothstep(0.0, 0.08, dash) * (1.0 - smoothstep(0.52, 0.60, dash));
            alpha *= dashMask;
        }
    }

    if (alpha <= 0.005) discard;

    // Depth-aware X-ray: bright & crisp in front of geometry, translucent dashed silhouette when occluded.
    uint dzW, dzH;
    DepthZ.GetDimensions(dzW, dzH);
    bool occluded = false;
    if (dzW > 0u && dzH > 0u) {
        float2 uv = i.depthInfo.yz;
        if (all(uv >= 0.0) && all(uv <= 1.0)) {
            int2 px = clamp(int2(uv * float2(dzW, dzH)), int2(0, 0), int2(int(dzW) - 1, int(dzH) - 1));
            float sceneZ = DepthZ.Load(int3(px, 0)).x;
            float segZ = 1.0 / max(i.depthInfo.x, 1e-4);
            if (sceneZ > 0.05 && segZ > sceneZ + 0.045) occluded = true;
        }
    }

    float3 col = lerp(i.color.rgb, float3(1.0, 1.0, 1.0), coreBoost);
    float finalAlpha = alpha * i.color.a;
    if (occluded) {
        finalAlpha *= 0.30;
        if (style < 0.5) {
            float xrayDash = step(0.35, frac(i.localInfo.x / 9.0));
            finalAlpha *= lerp(0.45, 1.0, xrayDash);
        }
    }
    return float4(col, finalAlpha);
}
