#include "frame.hlsli"

struct RobotBarGpu {
    float4 anchorAndVisible; // world xyz snugly above turret roof, w = visible (1/0)
    float4 hpAndMeta;        // x = hpRatio [0..1], y = team (0=red,1=blue), z = unitNumber (0..9, 7=AI), w = offline (0/1)
    float4 extra;            // x = segmentCount (4..10)
};
StructuredBuffer<RobotBarGpu> OverheadBars;

struct OverheadBarVertex {
    float4 pos : SV_POSITION;
    float2 uv  : TEXCOORD0;
    nointerpolation float4 meta : TEXCOORD1; // hpRatio, team, unitNumber, offline
    nointerpolation float4 depthAndExtra : TEXCOORD2; // viewZ, anchorScreenU, anchorScreenV, segments
};

OverheadBarVertex OverheadBarVS(uint vid : SV_VertexID, uint inst : SV_InstanceID) {
    OverheadBarVertex o = (OverheadBarVertex)0;
    RobotBarGpu bar = OverheadBars[inst];
    if (bar.anchorAndVisible.w < 0.5) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }
    float4 clip = project(bar.anchorAndVisible.xyz, now);
    float viewZ = clip.w;
    if (viewZ <= 0.25 || viewZ > 65.0) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }
    float2 ndc = clip.xy / viewZ;
    if (abs(ndc.x) > 1.25 || abs(ndc.y) > 1.25) {
        o.pos = float4(2.0, 2.0, 0.0, 1.0);
        return o;
    }

    // Compact low-profile broadcast bar snugly above robot roof (aspect ~4.9:1)
    float aspect = max(lens.y / max(lens.x, 1e-4), 0.5);
    float halfH = clamp(0.042 / sqrt(max(viewZ, 0.5)), 0.0135, 0.0235);
    float halfW = (halfH * 4.90) / aspect;

    static const float2 kCorners[6] = {
        float2(-1.0,  1.0), float2( 1.0,  1.0), float2(-1.0, -1.0),
        float2( 1.0,  1.0), float2( 1.0, -1.0), float2(-1.0, -1.0)
    };
    static const float2 kUvs[6] = {
        float2(0.0, 0.0), float2(1.0, 0.0), float2(0.0, 1.0),
        float2(1.0, 0.0), float2(1.0, 1.0), float2(0.0, 1.0)
    };
    float2 c = kCorners[vid % 6u];
    float2 posNdc = ndc + float2(c.x * halfW, (c.y + 1.0) * halfH);
    o.pos = float4(posNdc, 0.0, 1.0);
    o.uv = kUvs[vid % 6u];
    o.meta = bar.hpAndMeta;
    float2 anchorUv = ndc * float2(0.5, -0.5) + 0.5;
    o.depthAndExtra = float4(viewZ, anchorUv.x, anchorUv.y, clamp(bar.extra.x, 4.0, 10.0));
    return o;
}

float sampleGlyph3x5(uint mask, float2 localUv) {
    if (localUv.x < 0.0 || localUv.x >= 1.0 || localUv.y < 0.0 || localUv.y >= 1.0) return 0.0;
    int col = clamp(int(floor(localUv.x * 3.0)), 0, 2);
    int row = clamp(int(floor(localUv.y * 5.0)), 0, 4);
    uint bit = (mask >> uint((4 - row) * 3 + (2 - col))) & 1u;
    return float(bit);
}

float sampleDigit3x5(int digit, float2 localUv) {
    static const uint kDigits[10] = {
        (7u<<12)|(5u<<9)|(5u<<6)|(5u<<3)|7u, // 0
        (2u<<12)|(6u<<9)|(2u<<6)|(2u<<3)|7u, // 1
        (7u<<12)|(1u<<9)|(7u<<6)|(4u<<3)|7u, // 2
        (7u<<12)|(1u<<9)|(7u<<6)|(1u<<3)|7u, // 3
        (5u<<12)|(5u<<9)|(7u<<6)|(1u<<3)|1u, // 4
        (7u<<12)|(4u<<9)|(7u<<6)|(1u<<3)|7u, // 5
        (7u<<12)|(4u<<9)|(7u<<6)|(5u<<3)|7u, // 6
        (7u<<12)|(1u<<9)|(2u<<6)|(2u<<3)|2u, // 7
        (7u<<12)|(5u<<9)|(7u<<6)|(5u<<3)|7u, // 8
        (7u<<12)|(5u<<9)|(7u<<6)|(1u<<3)|7u  // 9
    };
    return sampleGlyph3x5(kDigits[clamp(digit, 0, 9)], localUv);
}

float sampleAiBadge(float2 localUv) {
    // Crisp "AI" two-letter badge inside [0,1]x[0,1] for Sentry (unit 7)
    static const uint kLetterA = (2u<<12)|(5u<<9)|(7u<<6)|(5u<<3)|5u;
    static const uint kLetterI = (7u<<12)|(2u<<9)|(2u<<6)|(2u<<3)|7u;
    float a = sampleGlyph3x5(kLetterA, float2((localUv.x - 0.04) / 0.44, localUv.y));
    float i = sampleGlyph3x5(kLetterI, float2((localUv.x - 0.56) / 0.38, localUv.y));
    return max(a, i);
}

float sdRoundBox2D(float2 p, float2 b, float r) {
    float2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float4 OverheadBarPS(OverheadBarVertex i) : SV_Target {
    // True 3D occlusion check against G-Buffer DepthZ at the robot's head anchor
    uint dzW, dzH;
    DepthZ.GetDimensions(dzW, dzH);
    if (dzW > 0u && dzH > 0u) {
        float2 auv = i.depthAndExtra.yz;
        if (all(auv >= 0.0) && all(auv <= 1.0)) {
            int2 apx = clamp(int2(auv * float2(dzW, dzH)), int2(0, 0), int2(int(dzW) - 1, int(dzH) - 1));
            float sceneZ = DepthZ.Load(int3(apx, 0)).x;
            if (sceneZ > 0.05 && sceneZ + 0.45 < i.depthAndExtra.x) discard;
        }
    }

    float hpRatio = saturate(i.meta.x);
    bool isBlue = i.meta.y > 0.5;
    int unitNum = int(round(i.meta.z));
    bool offline = i.meta.w > 0.5;
    float segCount = max(4.0, round(i.depthAndExtra.w));

    // Aspect-corrected coordinates: bar is 4.90 wide x 1.0 tall
    float2 p = float2((i.uv.x - 0.5) * 4.90, (i.uv.y - 0.5) * 1.0);
    float outerSd = sdRoundBox2D(p, float2(2.41, 0.45), 0.11);
    float aa = max(fwidth(outerSd), 0.025);
    float outerAlpha = 1.0 - smoothstep(-aa, aa, outerSd);
    if (outerAlpha <= 0.005) discard;

    float3 teamPrimary = offline ? float3(0.35, 0.40, 0.46)
                       : isBlue  ? float3(0.09, 0.59, 0.96)
                                 : float3(0.92, 0.20, 0.24);
    float3 teamBright  = offline ? float3(0.46, 0.52, 0.58)
                       : isBlue  ? float3(0.32, 0.78, 1.00)
                                 : float3(1.00, 0.36, 0.38);
    float3 borderCol   = offline ? float3(0.32, 0.36, 0.42)
                       : isBlue  ? float3(0.42, 0.76, 0.98)
                                 : float3(0.96, 0.44, 0.46);

    // Compact dark translucent housing with crisp fine border
    float3 col = float3(0.035, 0.050, 0.080);
    float alpha = 0.88;
    float rimMask = smoothstep(-0.060 - aa, -0.060 + aa, outerSd);
    col = lerp(col, borderCol * 0.78, rimMask * 0.82);

    // Left integrated faction unit badge (shows "AI" for Sentry unit 7, crisp digit 1..9 otherwise)
    float2 badgeCenter = float2(-1.86, 0.0);
    float2 badgeHalf = float2(0.44, 0.33);
    float badgeSd = sdRoundBox2D(p - badgeCenter, badgeHalf, 0.06);
    float badgeMask = 1.0 - smoothstep(-aa, aa, badgeSd);
    float badgeSheen = saturate(0.5 - (p.y / (2.0 * badgeHalf.y)));
    col = lerp(col, lerp(teamPrimary * 0.92, teamBright, badgeSheen * 0.35), badgeMask);

    float glyph = 0.0;
    if (unitNum == 7) {
        float2 aiUv = float2((p.x - (badgeCenter.x - 0.33)) / 0.66, (p.y - (badgeCenter.y - 0.21)) / 0.42);
        glyph = sampleAiBadge(aiUv);
    } else {
        float2 digitUv = float2((p.x - (badgeCenter.x - 0.16)) / 0.32, (p.y - (badgeCenter.y - 0.23)) / 0.46);
        glyph = sampleDigit3x5(unitNum, digitUv);
    }
    float3 glyphCol = offline ? float3(0.76, 0.80, 0.86) : float3(0.99, 0.99, 1.00);
    col = lerp(col, glyphCol, glyph * badgeMask);

    // Right segmented HP track: x in [-1.30, 2.28], y in [-0.26, 0.26]
    float2 trackCenter = float2(0.49, 0.0);
    float2 trackHalf = float2(1.79, 0.26);
    float trackSd = sdRoundBox2D(p - trackCenter, trackHalf, 0.045);
    float trackMask = 1.0 - smoothstep(-aa, aa, trackSd);
    float3 trackBg = float3(0.085, 0.110, 0.160);
    col = lerp(col, trackBg, trackMask);

    // Segmented cells: crisp dark gaps separating each block (official RM broadcast style)
    float trackU = saturate((p.x - (trackCenter.x - trackHalf.x)) / (2.0 * trackHalf.x));
    float segPos = trackU * segCount;
    float segFrac = frac(segPos);
    float segFw = fwidth(segPos);
    float segAa = max(segFw * 0.75, 0.035);
    float gapHalf = 0.055; // crisp dark vertical seam between adjacent HP blocks
    float cellInterior = smoothstep(gapHalf, gapHalf + segAa, segFrac) *
                         (1.0 - smoothstep(1.0 - gapHalf - segAa, 1.0 - gapHalf, segFrac));
    // Keep outer left/right ends flush without extra half-gap
    if (segPos < 0.5) cellInterior = max(cellInterior, 1.0 - smoothstep(1.0 - gapHalf - segAa, 1.0 - gapHalf, segFrac));
    if (segPos > segCount - 0.5) cellInterior = max(cellInterior, smoothstep(gapHalf, gapHalf + segAa, segFrac));
    // Smoothly attenuate divider contrast when individual segments drop below Nyquist at long range
    cellInterior = lerp(cellInterior, 1.0, smoothstep(0.35, 0.85, segFw));

    // Subtle recessed empty cell blocks so remaining vs lost HP reads at a glance
    float3 emptyCellCol = float3(0.135, 0.170, 0.235);
    col = lerp(col, emptyCellCol, trackMask * cellInterior * 0.65);

    // Vivid segmented HP fill with subtle top-lit sheen
    float fillAa = max(fwidth(trackU) * 0.75, 0.006);
    float fillEdge = 1.0 - smoothstep(hpRatio - fillAa, hpRatio + fillAa, trackU);
    float fillMask = trackMask * cellInterior * fillEdge * step(0.001, hpRatio);
    float gradV = 1.0 - saturate((p.y + trackHalf.y) / (2.0 * trackHalf.y));
    float3 fillCol = lerp(teamPrimary, teamBright, gradV * 0.48);
    col = lerp(col, fillCol, fillMask);

    float finalAlpha = outerAlpha * (offline ? 0.72 : alpha);
    return float4(col, finalAlpha);
}
