#include "frame.hlsli"

struct ProjectileVertex {
    float4 pos : SV_POSITION;
    float2 uv : TEXCOORD0;
    float4 colorAndIntensity : COLOR0;
    float4 state : TEXCOORD1;
    float2 axis : TEXCOORD2;
};
ProjectileVertex ProjectileVS(uint vertexId : SV_VertexID, uint instanceId : SV_InstanceID) {
    const float2 corners[6] = {
        float2(-1,-1), float2(1,-1), float2(1,1),
        float2(-1,-1), float2(1,1), float2(-1,1)
    };
    ProjectileGpu projectile = Projectiles[instanceId];
    float2 corner = corners[vertexId % 6];
    float3 center = projectile.positionAndRadius.xyz;
    float radius = projectile.positionAndRadius.w;
    float3 velocity = projectile.velocityAndImpactAge.xyz;
    // Clip the exposure segment before perspective division. The changing depth
    // along the gun axis produces visible parallax even for a head-on FPV shot.
    float shutter = projectile.state.x > 0.5 ? 0.0 : min(inspection.w, projectile.state.z);
    float3 delta = velocity * shutter;
    float depth = dot(center - now.eye.xyz, now.forward.xyz);
    float dz = dot(delta, now.forward.xyz);
    if (dz > 0) delta *= saturate((depth - clipPlanes.x) / dz);
    float tailDepth = max(clipPlanes.x, depth - dot(delta, now.forward.xyz));
    float3 displacement = delta - (center - delta - now.eye.xyz) * (depth - tailDepth) / tailDepth;
    float2 projected = float2(dot(displacement, now.right.xyz), dot(displacement, now.up.xyz));
    float distanceOnPlane = length(projected);
    float2 axis = distanceOnPlane > 1e-6 ? projected / distanceOnPlane : float2(1, 0);
    // Keep subpixel phosphor visible at range without extending the trail.
    radius = max(radius, 2.1 * depth * lens.w / lens.y);
    float trail = distanceOnPlane / radius;
    // The 390–410 nm muzzle lamp charges the phosphor before launch. Render its visible
    // yellow-green emission, with a fast initial decay and a weaker, longer afterglow.
    float age = projectile.state.x > 0.5 ? max(0.0, renderClockSec.x - projectile.state.y) : projectile.state.z;
    float charge = projectile.colorAndIntensity.w * (0.70 * exp2(-age / 0.9) + 0.30 * exp2(-age / 3.5));
    float extent = projectile.state.x > 0.5 ? 1.0 : 1.0 + 0.75 * charge;
    corner.y *= extent;
    float along = lerp(-extent - trail, extent, corner.x * 0.5 + 0.5);
    float2 offset = radius * (along * axis + corner.y * float2(-axis.y, axis.x));
    float3 world = center + now.right.xyz * offset.x + now.up.xyz * offset.y;
    ProjectileVertex output;
    output.pos = project(world, now);
    output.uv = float2(along, corner.y);
    output.axis = axis;
    output.colorAndIntensity = projectile.colorAndIntensity;
    output.state = float4(projectile.velocityAndImpactAge.w, charge, trail, projectile.state.w);
    return output;
}
float4 RestingPS(ProjectileVertex input) : SV_Target {
    float r = length(input.uv);
    float edge = max(fwidth(r), 0.015);
    float coverage = saturate((1.0 - r) / edge + 0.5);
    clip(coverage - 0.002);
    float2 clampedUv = r > 1.0 ? input.uv / r : input.uv;
    float r2 = saturate(dot(clampedUv, clampedUv));
    float z = sqrt(saturate(1.0 - r2));
    float3 n = now.right.xyz * clampedUv.x + now.up.xyz * clampedUv.y - now.forward.xyz * z;
    float diffuse = 0.22 + 0.78 * saturate(dot(n, normalize(float3(-0.25, 1, -0.18))) * 0.8 + 0.2);
    float3 base = lerp(float3(73, 78, 41), float3(95, 96, 97), input.state.w);
    return float4(base * diffuse + input.colorAndIntensity.rgb * input.state.y, coverage);
}

float4 ProjectilePS(ProjectileVertex input) : SV_Target {
    float2 capsule = float2(input.uv.x - clamp(input.uv.x, -input.state.z, 0), input.uv.y);
    float radial = length(capsule);
    float charge = input.state.y;
    float extent = 1.0 + 0.75 * charge;
    clip(extent - radial);
    float edge = max(fwidth(radial), 0.015);
    float coverage = saturate(0.5 + (1.0 - radial) / edge);
    float headRadius = length(input.uv);
    float ball = saturate((1.0 - headRadius) / edge);
    float2 xy = input.axis * input.uv.x + float2(-input.axis.y, input.axis.x) * input.uv.y;
    float sphereZ = sqrt(saturate(1.0 - dot(xy, xy)));
    float3 normal = normalize(now.right.xyz * xy.x + now.up.xyz * xy.y - now.forward.xyz * sphereZ);
    float3 overhead = normalize(float3(-0.25, 1.0, -0.18));
    float diffuse = 0.22 + 0.78 * saturate(dot(normal, overhead) * 0.8 + 0.2);
    float sheen = pow(saturate(dot(normal, normalize(overhead - now.forward.xyz))), 22.0);
    // Pale yellow-green TPU, with a broad dielectric highlight under the arena ceiling lights.
    float3 base = lerp(float3(0.73, 0.78, 0.41), float3(0.95, 0.96, 0.97), input.state.w);
    float3 body = 100.0 * (base * diffuse + 0.23 * sheen);
    if (input.colorAndIntensity.w == 0) return float4(body, coverage * lerp(0.17, 1.0, ball));
    if (radial > 1.0) {
        float halo = pow(saturate((extent - radial) / max(extent - 1.0, 0.001)), 2);
        return float4(input.colorAndIntensity.rgb * charge, 0.32 * charge * halo);
    }
    float3 fluorescence = input.colorAndIntensity.rgb * charge * (0.84 + 0.16 * sphereZ) + float3(1.9, 3.1, 0.35);
    float3 emission = input.colorAndIntensity.rgb * charge;
    float rim = pow(1.0 - sphereZ, 1.6);
    float3 luminous = body + fluorescence;
    if (input.state.w > 0) luminous = body * .45 + fluorescence * (.52 + .29 * diffuse + rim * .42);
    float alpha = lerp(1.0, .62 + rim * .31, input.state.w);
    return float4(lerp(emission, luminous, ball), coverage * lerp(0.85, alpha, ball));
}
