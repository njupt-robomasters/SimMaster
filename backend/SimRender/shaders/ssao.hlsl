#include "frame.hlsli"

Texture2D SsaoInput;

float ignNoise(float2 px) {
    return frac(52.9829189 * frac(dot(px, float2(0.06711056, 0.00583715))));
}

float4 SsaoPS(Screen s) : SV_Target {
    uint w, h;
    DepthZ.GetDimensions(w, h);
    int2 maxPx = int2(int(w) - 1, int(h) - 1);
    int2 px = clamp(int2(s.pos.xy), int2(0, 0), maxPx);
    float z = DepthZ.Load(int3(px, 0)).x;
    if (z <= 0.) return float4(1., 0., 0., 1.);

    float3 N = safeUnit(Normals.Load(int3(px, 0)).xyz, float3(0, 1, 0));
    float3 ray = viewRay((float2(px) + .5) * lens.zw);
    // Align normal toward the camera for two-sided CAD plates.
    if (dot(N, ray) > 0.) N = -N;
    float3 p = ray * z;

    float noise = ignNoise(float2(px));
    float angle0 = noise * 6.2831853;
    float rJitter = frac(noise * 7.31 + .37);

    // Dual-scale world radius: tight robot seams and architectural corners.
    const float worldRadius = .46;
    float2 screenRadius = (worldRadius * lens.xy / max(z, .08)) * .5;
    float2 pixelRadius = screenRadius / max(lens.zw, 1e-6);
    float maxPix = max(pixelRadius.x, pixelRadius.y);
    if (maxPix < 1.5) return float4(1., 0., 0., 1.);
    float radiusScale = min(1., 88. / maxPix);
    screenRadius *= radiusScale;

    const int taps = integratedGpu ? 8 : 12;
    float obscured = 0.;
    float bias = .055 + .012 * min(z, 6.);
    [unroll] for (int i = 0; i < taps; ++i) {
        float u = (float(i) + .35 + .65 * rJitter) / float(taps);
        float r = lerp(.10, 1., u * u);
        float phi = angle0 + float(i) * 2.39996323;
        float sn, cs;
        sincos(phi, sn, cs);
        float2 suv = s.uv + float2(cs, sn) * r * screenRadius;
        if (any(suv <= 0.) || any(suv >= 1.)) continue;
        int2 spx = clamp(int2(suv * float2(w, h)), int2(0, 0), maxPx);
        float sz = DepthZ.Load(int3(spx, 0)).x;
        if (sz <= 0.) continue;
        float3 delta = viewRay((float2(spx) + .5) * lens.zw) * sz - p;
        float d2 = dot(delta, delta);
        if (d2 < 1e-6) continue;
        float dist = sqrt(d2);
        if (dist > worldRadius * 1.15) continue;
        float nd = dot(N, delta) / dist;
        float falloff = saturate(1. - dist / worldRadius);
        obscured += saturate((nd - bias) / (1. - bias)) * falloff * falloff;
    }
    float rawOcc = obscured * (2.65 / float(taps));
    float ao = pow(saturate(1. - rawOcc), 1.25);
    return float4(ao, 0., 0., 1.);
}

float bilateralBlur(Screen s, int2 axis) {
    uint w, h;
    SsaoInput.GetDimensions(w, h);
    int2 maxPx = int2(int(w) - 1, int(h) - 1);
    int2 px = clamp(int2(s.pos.xy), int2(0, 0), maxPx);
    float centerZ = DepthZ.Load(int3(px, 0)).x;
    float centerAo = SsaoInput.Load(int3(px, 0)).r;
    if (centerZ <= 0.) return 1.;
    float3 centerN = safeUnit(Normals.Load(int3(px, 0)).xyz, float3(0, 1, 0));

    float sum = centerAo;
    float wSum = 1.;
    const float zScale = max(.012, .016 * centerZ);
    static const float kSpatial[3] = {.82, .52, .26};
    [unroll] for (int k = 1; k <= 3; ++k) {
        [unroll] for (int dir = -1; dir <= 1; dir += 2) {
            int2 q = clamp(px + axis * (k * dir), int2(0, 0), maxPx);
            int3 qi = int3(q, 0);
            float qz = DepthZ.Load(qi).x;
            if (qz <= 0.) continue;
            float zw = exp2(-abs(qz - centerZ) / zScale);
            float3 qn = safeUnit(Normals.Load(qi).xyz, centerN);
            float nw = pow(saturate(abs(dot(qn, centerN))), 8.);
            float weight = kSpatial[k - 1] * zw * nw;
            sum += SsaoInput.Load(qi).r * weight;
            wSum += weight;
        }
    }
    return saturate(sum / max(wSum, 1e-5));
}

float4 SsaoBlurHPS(Screen s) : SV_Target { return float4(bilateralBlur(s, int2(1, 0)), 0., 0., 1.); }
float4 SsaoBlurVPS(Screen s) : SV_Target { return float4(bilateralBlur(s, int2(0, 1)), 0., 0., 1.); }
