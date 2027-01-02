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
    float3 velocity = projectile.velocity.xyz;
    // Clip the exposure segment before perspective division. The changing depth
    // along the gun axis produces visible parallax even for a head-on FPV shot.
    float shutter = projectile.state.x > 0.5 ? 0.0 : min(shutterParams.x, projectile.state.z);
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
    // mint-cyan emission, with a fast initial decay and a weaker, longer afterglow.
    float age = projectile.state.x > 0.5 ? max(0.0, renderClockSec.x - projectile.state.y) : projectile.state.z;
    float charge = projectile.colorAndIntensity.w * (0.70 * exp2(-age / 0.9) + 0.30 * exp2(-age / 3.5));
    float extent = projectile.state.x > 0.5 || calibratedCamera() ? 1.0 : 1.0 + 0.60 * charge;
    corner.y *= extent;
    float along = lerp(-extent - trail, extent, corner.x * 0.5 + 0.5);
    float2 offset = radius * (along * axis + corner.y * float2(-axis.y, axis.x));
    float3 world = center + now.right.xyz * offset.x + now.up.xyz * offset.y;
    ProjectileVertex output;
    output.pos = project(world, now);
    output.uv = float2(along, corner.y);
    output.axis = axis;
    output.colorAndIntensity = projectile.colorAndIntensity;
    if (projectile.state.w == 0.0)
        output.colorAndIntensity.rgb = float3(.08, 1.0, .68) * projectile.colorAndIntensity.g;
    output.state = float4(0, charge, trail, projectile.state.w);
    return output;
}
// Staggered rows of molded dimples. Suppress the pattern at subpixel scale.
float dimpleLighting(float2 xy) {
    float2 grid = xy * 7.0;
    float aa = max(length(ddx(grid)), length(ddy(grid)));
    grid.x += 0.5 * fmod(abs(floor(grid.y)), 2.0);
    float2 d = frac(grid) - 0.5;
    float shape = 1 - smoothstep(0.2, 0.46, length(d));
    return 1 - (0.14 + 0.56 * d.y) * shape * (1 - smoothstep(0.14, 0.5, aa));
}
float4 projectileColor(float3 radiance, float coverage) {
    if (settings.x == 0.) return float4(sensorColor(radiance), coverage);
    if (settings.x == 1.) return float4(display(aces(.01 * radiance)), coverage);
    return float4(radiance, coverage);
}
float4 RestingPS(ProjectileVertex input) : SV_Target {
    float r = length(input.uv);
    float edge = max(fwidth(r), 0.015);
    float coverage = saturate((1.0 - r) / edge + 0.5);
    clip(coverage - (frameMeta.y > 1 ? 0.002 : 0.5));
    float2 clampedUv = r > 1.0 ? input.uv / r : input.uv;
    float r2 = saturate(dot(clampedUv, clampedUv));
    float z = sqrt(saturate(1.0 - r2));
    float3 n = now.right.xyz * clampedUv.x + now.up.xyz * clampedUv.y - now.forward.xyz * z;
    float diffuse = 0.22 + 0.78 * saturate(dot(n, normalize(float3(-0.25, 1, -0.18))) * 0.8 + 0.2);
    if (input.state.w > 0) diffuse *= dimpleLighting(clampedUv);
    // A resting heavy round retains its pale green plastic and weak emission.
    // Its material identity is independent of the transient phosphor charge.
    if (input.state.w > 0 && input.colorAndIntensity.w > 0)
        return projectileColor(float3(44.5, 89.6, 63.8) * diffuse + 0.72 * float3(19, 97, 52), coverage);
    float3 base = lerp(float3(73, 78, 41), float3(95, 96, 97), input.state.w);
    return projectileColor(base * diffuse + input.colorAndIntensity.rgb * input.state.y, coverage);
}

float4 ProjectilePS(ProjectileVertex input) : SV_Target {
    float2 capsule = float2(input.uv.x - clamp(input.uv.x, -input.state.z, 0), input.uv.y);
    float radial = length(capsule);
    float charge = input.state.y;
    float extent = calibratedCamera() ? 1.0 : 1.0 + 0.60 * charge;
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
    if (input.state.w > 0) diffuse *= dimpleLighting(xy);
    float sheen = pow(saturate(dot(normal, normalize(overhead - now.forward.xyz))), 22.0);
    // Pale yellow-green TPU, with a broad dielectric highlight under the arena ceiling lights.
    float3 base = lerp(float3(0.73, 0.78, 0.41), float3(0.95, 0.96, 0.97), input.state.w);
    if (input.state.w > 0 && input.colorAndIntensity.w > 0) base = float3(.445, .896, .638);
    float3 body = 100.0 * (base * diffuse + 0.23 * sheen);
    float chord = sqrt(saturate(1 - input.uv.y * input.uv.y));
    float span = min(0.0, input.uv.x + chord) - max(-input.state.z, input.uv.x - chord);
    float dwell = saturate(span / max(0.001, input.state.z));
    if (input.colorAndIntensity.w == 0) return projectileColor(body, coverage * lerp(0.39 * dwell, 1.0, ball));
    float3 fluorescence = input.colorAndIntensity.rgb * charge * (0.84 + 0.16 * sphereZ) + float3(1.9, 3.1, 0.35);
    float3 emission = input.colorAndIntensity.rgb * charge;
    float rim = pow(1.0 - sphereZ, 1.6);
    float3 luminous = body + fluorescence;
    if (input.state.w > 0) luminous = body * .45 + fluorescence * (.52 + .29 * diffuse + rim * .42);
    float alpha = lerp(1.0, .68 + rim * .25, input.state.w);
    if (calibratedCamera())
        return projectileColor(lerp(emission, luminous, ball), coverage * lerp(0.85 * dwell, alpha, ball));

    // The same projected exposure profile as Web and Metal, in 100x HDR units.
    float core = 1.0 - smoothstep(.35, 1.0, radial);
    float halo = 1.0 - smoothstep(.55, extent, radial);
    float headHalo = 1.0 - smoothstep(.55, extent, headRadius);
    float tailFade = smoothstep(0.0, input.state.w > 0 ? .20 : .09, (input.uv.x + input.state.z) / max(.001, input.state.z));
    float trailAlpha = .78 * max(.64, dwell) * tailFade * (.86 * core + .14 * halo);
    float3 tint = emission / lerp(310.0, 480.0, input.state.w);
    float3 tail = 680.0 * lerp(tint, tint.ggg, .08) * lerp(float3(.65, 1.0, .94), float3(1, 1, 1), core);
    float head = coverage * ball;
    return projectileColor(lerp(tail, luminous, head), lerp(max(trailAlpha, .14 * headHalo), alpha, head));
}
