#include <metal_stdlib>
#if RENDER_METAL_RAY
#include <metal_raytracing>
using namespace metal::raytracing;
#endif
using namespace metal;
#include "appearance.hlsli"

struct Vertex {
    packed_float3 pos;
    packed_float3 normal;
    float2 uv;
};
struct Camera {
    float4 eye, right, up, forward; // w: near, focal/aspect, focal, far
    float4 grade, white, dimensions, lighting;
    float4 arenaCenter; // centerX, centerZ, halfW, halfD
};
struct Surface {
    float4x4 model;
    float4 color, emission, paint, pbr, robot, tower;
    float probeStrength, scattering, healthSweep;
};
struct Varying {
    float4 clip [[position]];
    float3 world, local, normal;
    float2 uv;
};
float4 projection(float3 world, constant Camera &c) {
    float3 d = world - c.eye.xyz;
    float t = dot(d,c.forward.xyz);
    return float4(dot(d,c.right.xyz)*c.right.w, dot(d,c.up.xyz)*c.up.w,
                  c.eye.w * (c.forward.w-t) / (c.forward.w-c.eye.w), t);
}
vertex Varying geometry(const device Vertex *v [[buffer(0)]], constant Camera &c [[buffer(1)]],
                        constant Surface &s [[buffer(2)]], uint index [[vertex_id]]) {
    float3 p = v[index].pos;
    float3 world = (s.model * float4(p,1)).xyz;
    float3 normal = (s.model * float4(v[index].normal,0)).xyz;
    return {projection(world, c), world, p, normal, v[index].uv};
}
float4 lightProjection(float3 world, constant Camera &c) {
    float2 halfSpan = max(c.arenaCenter.zw + float2(1.f, 1.5f), float2(4.f, 4.f));
    return float4((world.x - c.arenaCenter.x) / halfSpan.x,
                  (world.z - c.arenaCenter.y) / halfSpan.y,
                  .25f + world.y * .125f, 1);
}
vertex float4 shadow(const device Vertex *v [[buffer(0)]], constant Camera &c [[buffer(1)]],
                     constant Surface &s [[buffer(2)]], uint index [[vertex_id]]) {
    return lightProjection((s.model * float4(v[index].pos,1)).xyz, c);
}

float shadowFactor(float3 p, constant Camera &c, depth2d<float> shadow) {
    constexpr sampler smp(coord::normalized, address::clamp_to_edge, filter::linear, compare_func::greater_equal);
    float3 l = lightProjection(p, c).xyz;
    float2 uv = l.xy * float2(.5f,-.5f) + .5f;
    if (any(abs(l.xy) >= 1.f)) return 1;
    float sum = 0;
    for (int i = -1; i <= 1; ++i)
        for (int j = -1; j <= 1; ++j)
            sum += shadow.sample_compare(smp, uv + float2(i,j) * (1.f / shadow.get_width()), l.z + .0009f);
    return mix(.44f,1.f,sum/9.f);
}

// Sample the same lat-long probe and roughness footprint as the other native backends.
// Average longitudes near a pole, where several texels cover the same direction.
float3 environment(texture2d<half> env, float3 dir, float lod) {
    constexpr sampler smp(coord::normalized, s_address::repeat, t_address::clamp_to_edge,
                          filter::linear, mip_filter::linear);
    float radius = length(dir.xz);
    float longitude = radius > 1.e-6f ? atan2(dir.z,dir.x)*.15915494f : 0.f;
    float2 uv(longitude+.5f,acos(clamp(dir.y,-1.f,1.f))*.31830989f);
    float3 radiance = float3(env.sample(smp,uv,level(lod)).rgb);
    float extent = min(.9f,exp2(lod)*.006136f);
    if (radius >= extent) return radiance;
    float3 sum = radiance;
    for (int i=1; i<4; ++i) sum += float3(env.sample(smp,uv+float2(.25f*i,0),level(lod)).rgb);
    return mix(.25f*sum,radiance,smoothstep(0.f,extent,radius));
}

float3 lightSurface(texture2d<half> env, float3 world, float3 n, float3 eye,
                    float3 base, float rough, float metalness, float shadow, bool court, float probeStrength,
                    float2 centerXZ) {
    float3 r = reflect(-eye,n);
    float3 f0 = mix(float3(.04f),base,metalness);
    float grazing = (1.f-rough)*(1.f-rough);
    float3 fresnel = f0 + (max(f0,grazing)-f0)*powr(1.f-saturate(dot(n,eye)),5.f);
    float3 ambient = base*(1.f-metalness)*(.018f+environment(env,n,7.f)*.18f);
    float3 specular = environment(env,r,log2(1.f+(512.f/M_PI_F)*rough*rough));
    float3 rgb = ambient + specular*fresnel*(1.f-.22f*rough)*(court ? .44f : probeStrength);
    rgb += direct(n,eye,float3(0,1,0),base,metalness,rough,float3(.90f,.97f,1.10f)*5.8f*shadow);
    float3 rim = normalize(float3(.64f,.32f,-.71f));
    rgb += direct(n,eye,rim,base,metalness,max(.36f,rough),
                  float3(.68f,.85f,1.12f)*.95f*(mix(.20f,1.f,shadow)));
    // Integrate the overhead bank and the two broad studio softboxes.
    float2 rel = world.xz - centerXZ;
    float3 fill = normalize(float3(-rel.x*.32f,8.83f-world.y,-rel.y*.52f));
    float flux = 1.38f-.52f*saturate(dot(rel*rel,float2(.0045f,.010f)));
    rgb += base*(1.f-metalness)*.3056f*flux*saturate(dot(n,fill))*mix(.36f,1.f,shadow);
    for (int i=0; i<2; ++i) {
        float3 l = normalize(i ? float3(-.79f,.48f,-.38f) : float3(.44f,.35f,.83f));
        float3 closest = normalize(l+min(length(r-l),.34f)*safeUnit(r-l,n));
        float spread = saturate(1.f-length(closest-r)*.58f);
        float bank = .52f*mix(.15f,1.f,shadow);
        rgb += fresnel*powr(spread,4.f)*saturate(.08f+dot(n,l))*
               (1.f-rough)*(1.f-rough)*bank*(i ? float3(.63f,.72f,.9f) : float3(.94f,1.f,1.08f));
    }
    // Diffuse fill from the lateral banks reaches the vertical surfaces missed by the top key.
    float3 fillA = normalize(float3(-10.f,9.5f,14.f));
    float3 fillB = normalize(float3(12.f,9.f,-11.f));
    float diffuse = .62f*saturate(dot(n,fillA))+.56f*saturate(dot(n,fillB));
    rgb += base*(1.f-metalness)*diffuse*float3(.40f,.46f,.53f);
    return rgb;
}

fragment half4 shade(Varying v [[stage_in]],
                     constant Camera &c [[buffer(1)]], constant Surface &s [[buffer(2)]],
                     texture2d<half> baseMap [[texture(0)]], texture2d<half> paint [[texture(1)]],
                     depth2d<float> shadows [[texture(2)]], texture2d<half> env [[texture(3)]]
#if RENDER_METAL_RAY
                     , primitive_acceleration_structure scene [[buffer(3)]]
#endif
                     ) {
    constexpr sampler tex(coord::normalized, address::repeat, filter::linear, mip_filter::linear, max_anisotropy(8));
    float4 albedo = s.color * float4(baseMap.sample(tex, v.uv));
    if (s.pbr.z > 0 && albedo.a < .35f) discard_fragment();
    if (s.paint.x > 0.f) {
        float2 st = v.world.xz * s.paint.xy + s.paint.zw;
        float2 size = float2(paint.get_width(),paint.get_height());
        float2 dx = dfdx(st), dy = dfdy(st);
        float scale = 32.f / max(32.f,length(dx * size) + length(dy * size));
        float4 mask = float4(paint.sample(tex, st, gradient2d(dx * scale, dy * scale)));
        float dist = (mask.a - .5f)*4;
        float edge = saturate(dist / max(fwidth(dist), .003f) + .5f);
        float3 color = mask.rgb / max(dot(mask.rgb,float3(1)), .001f);
        float fade = smoothstep(.55f,1.2f,max(fwidth(st.x)*size.x,fwidth(st.y)*size.y));
        float3 cover = mix(color * edge, mask.rgb, fade) * scale;
        albedo.rgb = albedo.rgb * (1-saturate(dot(cover,float3(1)))) + .75f *
            (cover.r * float3(1,.01f,.005f) + cover.g + cover.b * float3(.008f,.055f,1));
    }
    float3 n = safeUnit(v.normal,float3(0,1,0));
    float3 eye = normalize(c.eye.xyz - v.world);
    float rough = s.pbr.x, metalness = s.pbr.y;
    // Filter the link-local normal before the two-sided flip to avoid white CAD edges.
    rough = clamp(filteredRoughness(rough,dfdx(n),dfdy(n)),.07f,1.f);
    if (dot(n,eye) < 0) n = -n;
    if (s.pbr.w > 0.f) {
        float3 emission = s.emission.rgb * s.emission.w * float3(paint.sample(tex,v.uv).rgb);
        return half4(half3(venueRadiance(n,eye,albedo.rgb,rough,metalness,venueEmission(emission,c.lighting.x > 0.f),s.pbr.w)),1.h);
    }
    float visibility = c.dimensions.z > 0 ? shadowFactor(v.world + n * .002f,c,shadows) : 1.f;
#if RENDER_METAL_RAY
    if (n.y > -.1f) {
        ray test;
        test.origin = v.world + n * .002f;
        test.direction = normalize(float3(.015f,1.f,.021f));
        test.min_distance = .002f;
        test.max_distance = 5.f;
        intersector<triangle_data> query;
        query.assume_geometry_type(geometry_type::triangle);
        query.accept_any_intersection(true);
        auto hit = query.intersect(test, scene);
        if (hit.type == intersection_type::triangle) visibility = min(visibility,.41f);
        test.direction = normalize(n + float3(-.35f,.25f,.35f));
        test.max_distance = .34f;
        auto contact = query.intersect(test, scene);
        if (contact.type == intersection_type::triangle)
            visibility *= mix(.68f,1.f,contact.distance/.34f);
    }
#endif
    float3 light = lightSurface(env,v.world,n,eye,albedo.rgb,rough,saturate(metalness),
                                visibility,s.paint.x > 0.f,s.probeStrength,c.arenaCenter.xy);
    // Matte rubber scatters the studio light under the same shadow.
    if (s.scattering > 0.f) {
        float3 bank = environment(env,float3(0,1,0),7.f);
        light += s.scattering*albedo.rgb*bank*mix(.7f,1.f,visibility);
    }
    if (c.lighting.z < .5f) {
        float wrap = saturate(.5f+.5f*dot(n,normalize(float3(-.6f,.36f,.7f))));
        light += albedo.rgb*(1.f-metalness)*float3(.24f,.27f,.31f)*wrap;
    }
    float3 emission = s.emission.rgb * s.emission.w;
    uint role = uint(s.tower.x);
    if (role == 2u || role == 3u || role == 4u || role == 5u || role == 6u || role == 15u || role == 16u) {
        emission = towerRadiance(role,uint(s.tower.w),v.local,s.tower.y,s.tower.z,
                                 saturate(dot(n,eye)),fwidth(v.local.y),c.arenaCenter.xy);
    } else if (role == 0u && s.tower.y > 0.f) {
        light += columnSpill(v.world,n,albedo.rgb,uint(s.tower.w),s.tower.y,s.tower.z,c.arenaCenter.xy);
    }
    if (role >= 7u && role <= 9u && s.tower.z > 0.f) {
        uint stage = uint(s.tower.z);
        float3 color = coreLights(stage, role, uint(s.tower.y), uint(s.paint.z),
                                  uint(s.paint.w), s.tower.w, s.emission.rgb);
        bool whiteScale = role == 7u && stage != 8u && all(color == color.rrr);
        emission = color * (whiteScale ? 6.8f : s.emission.w);
    }
    if (role == 0u || role == 1u || (role >= 7u && role <= 14u))
        emission *= lampOutput(1.f);
    if (s.robot.z != 0.f) light *= .12f;
    if (s.robot.z > 0.f) {
        float mask = float(paint.sample(tex, armorUv(v.uv, s.robot.z)).r);
        if (dot(v.normal, eye) > 0.f) emission = armorRadiance(uint(s.robot.w)) * mask;
    }
    if (s.robot.y >= 0 && s.robot.y < 1.f) {
        float x = saturate(v.uv.x);
        float position = s.healthSweep >= 0.f ? x : abs(x-.5f)*2.f;
        if (s.healthSweep >= 0.f && s.healthSweep < 1.f) {
            float sweep = fract(s.healthSweep - position / max(s.robot.y, .001f));
            emission *= .58f + 1.25f * (1.f - smoothstep(.02f,.39f,sweep));
        }
        emission *= s.robot.y == 0.f ? 0.f : 1.f - smoothstep(s.robot.y - .004f,s.robot.y + .004f,position);
    }
    return half4(half3(max(light + emission, 0.f)), 1.h);
}

// The inner light column writes depth. Composite the transparent wall last so
// it transmits both that column and the moving links visible through it.
fragment half4 crystal(Varying v [[stage_in]], constant Camera &c [[buffer(1)]], constant Surface &s [[buffer(2)]],
                       texture2d<half> baseMap [[texture(0)]], texture2d<half> emissionMap [[texture(1)]]) {
    if (s.pbr.w > 0.f) {
        constexpr sampler tex(coord::normalized,address::repeat,filter::linear,mip_filter::linear);
        float4 glass = s.color * float4(baseMap.sample(tex,v.uv));
        float3 emission = s.emission.rgb * s.emission.w * float3(emissionMap.sample(tex,v.uv).rgb);
        return half4(half3(venueFill(glass.rgb,s.pbr.w) + venueEmission(emission,c.lighting.x > 0.f)),half(glass.a));
    }
    float3 n = normalize(v.normal), eye = normalize(c.eye.xyz-v.world);
    float facing = dot(n,eye);
    if (facing <= 0.f) discard_fragment();
    float4 wall = crystalWall(uint(s.tower.w),v.local.y,s.tower.y,s.tower.z,saturate(facing));
    float fresnel = .04f + .96f*powr(1.f-saturate(facing),4.f);
    float3 tint = float3(.055f,.075f,.095f) * (.25f + .75f*fresnel);
    float3 reflected = reflect(-eye,n);
    float spec = .55f*powr(saturate(reflected.y),20.f)
               + .85f*powr(saturate(dot(reflected,normalize(float3(.44f,.38f,.81f)))),42.f)
               + .55f*powr(saturate(dot(reflected,normalize(float3(-.76f,.46f,-.45f)))),32.f);
    tint += float3(.82f,.90f,1.f)*(spec*(.30f+.85f*fresnel));
    return half4(half3(tint + wall.rgb), half(wall.a));
}

struct Shot { float4 center, velocity, state; };
struct Ball {
    float4 clip [[position]];
    float2 uv, axis;
    float4 state; // exposure trail, phosphor charge, radius, resting
    float luminous [[flat]];
    float extent [[flat]];
};
constant float2 corners[] = {{-1,-1},{1,-1},{1,1},{-1,-1},{1,1},{-1,1}};
vertex Ball projectile(const device Shot *shots [[buffer(0)]], constant Camera &c [[buffer(1)]],
                       constant float &time [[buffer(3)]],
                       uint vertexIndex [[vertex_id]], uint instance [[instance_id]]) {
    const auto shot = shots[instance];
    const bool sleeping = shot.state.x > 0.f;
    float2 corner = corners[vertexIndex];
    float3 relative = shot.center.xyz - c.eye.xyz;
    float depth = dot(relative,c.forward.xyz);
    float radius = max(shot.center.w, 1.8f * depth * c.dimensions.y / c.up.w);
    float3 delta = shot.velocity.xyz * (sleeping ? 0.f : min(c.dimensions.w,shot.state.z));
    // Project the shutter segment at the head depth. Clip the tail before
    // dividing so an FPV muzzle crossing the near plane never fills the frame.
    float dz = dot(delta,c.forward.xyz);
    if (dz > 0) delta *= saturate((depth - c.eye.w) / dz);
    float tailDepth = max(c.eye.w,depth - dot(delta,c.forward.xyz));
    float3 motion = delta - (relative-delta) * ((depth-tailDepth) / tailDepth);
    float2 screen = float2(dot(motion,c.right.xyz),dot(motion,c.up.xyz));
    float span = length(screen);
    float2 axis = span > 1.e-6f ? screen / span : float2(1,0);
    float trail = span / radius;
    float age = sleeping ? max(0.f,time - shot.state.y) : shot.state.z;
    float charge = shot.velocity.w * (.70f * exp2(-age / .9f) + .30f * exp2(-age / 3.5f));
    float extent = sleeping || c.lighting.x > 0.f ? 1.f : 1.f + .6f * charge;
    float2 uv = corner * extent - float2(corner.x < 0 ? trail : 0.f,0.f);
    float2 offset = radius * (axis * uv.x + float2(-axis.y,axis.x) * uv.y);
    float3 p = shot.center.xyz + c.right.xyz * offset.x + c.up.xyz * offset.y;
    return {projection(p,c),uv,axis,{trail,charge,shot.center.w,shot.state.x},shot.velocity.w,extent};
}

float dimpleLighting(float2 xy) {
    float2 grid = xy * 7.f;
    float aa = max(length(dfdx(grid)),length(dfdy(grid)));
    grid.x += .5f * fmod(abs(floor(grid.y)),2.f);
    float2 d = fract(grid) - .5f;
    float shape = 1 - smoothstep(.2f,.46f,length(d));
    return 1 - (.14f + .56f*d.y) * shape * (1 - smoothstep(.14f,.5f,aa));
}

fragment half4 projectileColor(Ball b [[stage_in]]) {
    float charge = b.state.y;
    bool heavy = b.state.z > .02f;
    bool sleeping = b.state.w > 0.f;
    float2 segment = b.uv - float2(clamp(b.uv.x,-b.state.x,0.f),0);
    float r = length(segment);
    float edge = max(.015f,fwidth(r));
    float2 xy = b.axis * segment.x + float2(-b.axis.y,b.axis.x) * segment.y;
    float3 n = float3(xy,sqrt(saturate(1-r*r)));
    float diffuse = .24f + .73f * saturate(dot(n,normalize(float3(-.30f,.75f,.63f))));
    if (heavy) diffuse *= dimpleLighting(xy);
    const bool phosphor = b.luminous > 0.f;
    const float3 heavyChroma = float3(.19f,.97f,.52f);
    float3 base = heavy ? (phosphor ? float3(.445f,.896f,.638f) : float3(.95f,.97f,.99f))
                        : float3(.58f,.75f,.40f);
    float3 emission = charge * (heavy ? heavyChroma : float3(.08f,1.f,.68f));
    if (sleeping) {
        if (r > 1) discard_fragment();
        // Same stable, opaque material as the Web depth-writing resting pass.
        if (heavy && phosphor) emission = .72f * heavyChroma;
        return half4(half3(base * diffuse + emission),1.h);
    }
    if (r > b.extent) discard_fragment();
    float coverage = saturate(.5f + (1-r)/edge);
    float head = saturate(.5f + (1-length(b.uv))/edge);
    float3 color = base * diffuse;
    float opacity = 1;
    if (phosphor) {
        float rim = powr(1.f-n.z,1.6f);
        float glint = powr(saturate(dot(n,normalize(float3(-.3f,.45f,.83f)))),72.f);
        color = emission * (.55f + 2.85f * diffuse + 1.35f * rim) + float3(glint * 2.35f);
        if (heavy) opacity = .68f + .25f * rim;
    }
    // Integrate the visible chord over the shutter interval. A long exposure
    // spreads the same energy along the path, fading at the trailing edge.
    float chord = sqrt(saturate(1.f - b.uv.y*b.uv.y));
    float span = min(0.f,b.uv.x + chord) - max(-b.state.x,b.uv.x - chord);
    float dwell = saturate(span / max(.001f,b.state.x));
    if (b.extent <= 1.f) {
        // White TPE and industrial captures use the physical shutter only.
        float alpha = (phosphor ? .78f : .39f) * dwell;
        float3 tail = phosphor ? emission * 1.9f : base * .67f;
        return half4(half3(mix(tail,color,head)),half(coverage * mix(alpha,opacity,head)));
    }
    float core = 1.f - smoothstep(.35f,1.f,r);
    float halo = 1.f - smoothstep(.55f,b.extent,r);
    float headHalo = 1.f - smoothstep(.55f,b.extent,length(b.uv));
    float tailFade = smoothstep(0.f,heavy ? .20f : .09f,(b.uv.x + b.state.x) / max(.001f,b.state.x));
    float trailAlpha = .78f * max(.64f,dwell) * tailFade * (.86f * core + .14f * halo);
    float3 tail = 6.8f * mix(emission,emission.ggg,.08f) * mix(float3(.65f,1.f,.94f),float3(1.f),core);
    head *= coverage;
    return half4(half3(mix(tail,color,head)),half(mix(max(trailAlpha,.14f * headHalo),opacity,head)));
}

struct Quad { float4 position [[position]]; float2 uv; };
vertex Quad fullscreen(uint i [[vertex_id]]) {
    float2 uv = float2((i<<1)&2, i&2);
    return {float4(uv*float2(2,-2)+float2(-1,1),0,1), uv};
}
fragment half4 grade(Quad v [[stage_in]], texture2d<half> frame [[texture(0)]],
                     constant Camera &c [[buffer(1)]]) {
    constexpr sampler smp(coord::normalized,address::clamp_to_edge,filter::linear);
    float3 rgb = float3(frame.sample(smp,v.uv).rgb);
    if (c.white.w > 0) {
        float3 glow = 0;
        for (int i = -2; i <= 2; ++i)
            for (int j = -2; j <= 2; ++j) {
                float2 offset = float2(i,j) * 1.65f;
                float3 tap = float3(frame.sample(smp, v.uv + offset*c.dimensions.xy).rgb);
                float peak = max(max(tap.r,tap.g),tap.b) * c.grade.x;
                glow += tap * bloomWeight(peak,c.white.z) / (1.f + dot(offset,offset));
            }
        rgb += glow * c.white.w * .42f;
    }
    rgb *= c.grade.x * float3(1+c.white.x,1-c.white.y,1-c.white.x);
    bool sensor = c.lighting.x > 0.f || c.lighting.y >= 2.f;
    rgb = sensor ? aces(max(rgb-.0015f,0.f)) : agx(max(rgb,0.f)*2.12f);
    rgb = powr(saturate(rgb),float3(c.grade.w));
    rgb = mix(float3(dot(rgb,float3(.25f,.625f,.125f))),rgb,c.grade.z*(sensor ? 1.f : 1.025f));
    float pivot = sensor ? .18f : .10f;
    // BGRA8Unorm_sRGB applies the display transfer function once at the render target.
    // Roll the contrast offset off near black to retain dark surface detail.
    float offset = pivot*(c.grade.y-1.f);
    float3 output = rgb*c.grade.y - (sensor ? float3(offset) : min(float3(offset),max(rgb,0.f)*.62f));
    return half4(half3(saturate(output)),1.h);
}
