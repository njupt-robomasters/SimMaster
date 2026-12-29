#include <metal_stdlib>
#if RENDER_METAL_RAY
#include <metal_raytracing>
using namespace metal::raytracing;
#endif
using namespace metal;

struct Vertex {
    packed_float3 pos;
    packed_float3 normal;
    float2 uv;
};
struct Camera {
    float4 eye, right, up, forward; // w: near, focal/aspect, focal, far
    float4 grade, white, dimensions;
};
struct Surface {
    float4x4 model;
    float4 color, emission, paint, pbr, robot;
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
float4 lightProjection(float3 world) {
    return float4(world.x / 15.f, world.z / 9.f, .25f + world.y * .125f, 1);
}
vertex float4 shadow(const device Vertex *v [[buffer(0)]], constant Surface &s [[buffer(2)]], uint index [[vertex_id]]) {
    return lightProjection((s.model * float4(v[index].pos,1)).xyz);
}

float shadowFactor(float3 p, depth2d<float> shadow) {
    constexpr sampler smp(coord::normalized, address::clamp_to_edge, filter::linear, compare_func::greater_equal);
    float3 l = lightProjection(p).xyz;
    float2 uv = l.xy * float2(.5f,-.5f) + .5f;
    if (any(abs(l.xy) >= 1.f)) return 1;
    float sum = 0;
    for (int i = -1; i <= 1; ++i)
        for (int j = -1; j <= 1; ++j)
            sum += shadow.sample_compare(smp, uv + float2(i,j) * (1.f / shadow.get_width()), l.z + .0009f);
    return mix(.44f,1.f,sum/9.f);
}

fragment half4 shade(Varying v [[stage_in]],
                     constant Camera &c [[buffer(1)]], constant Surface &s [[buffer(2)]],
                     texture2d<half> baseMap [[texture(0)]], texture2d<half> paint [[texture(1)]],
                     depth2d<float> shadows [[texture(2)]]
#if RENDER_METAL_RAY
                     , primitive_acceleration_structure scene [[buffer(3)]]
#endif
                     ) {
    constexpr sampler tex(coord::normalized, address::repeat, filter::linear, mip_filter::linear, max_anisotropy(8));
    float2 uv = v.uv;
    if (s.robot.z > 0.f) uv.x = (s.robot.z - 1 + mix(.008f,.992f,uv.x)) / 6;
    float4 albedo = s.color * float4(baseMap.sample(tex, uv));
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
    float3 n = normalize(v.normal);
    float3 eye = normalize(c.eye.xyz - v.world);
    if (dot(n,eye) < 0) n = -n;
    float roughness = clamp(s.pbr.x,.07f,1.f), metal = saturate(s.pbr.y);
    if (s.robot.x > 0.f) {
        float2 weave = (v.local.xy + v.local.zz) * 187.f;
        float attenuation = 1 - smoothstep(.15f,.5f,length(fwidth(weave)));
        albedo.rgb *= 1 + attenuation * sin(weave.x * 6.283f) * sin(weave.y * 6.283f) * .35f;
    }
    float visibility = c.dimensions.z > 0 && s.pbr.w < .5f ? shadowFactor(v.world + n * .002f,shadows) : 1.f;
#if RENDER_METAL_RAY
    if (s.pbr.w < .5f && n.y > -.1f) {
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
    float3 r = reflect(-eye,n);
    float diffuse = (.43f + .95f * saturate(n.y) + .16f*abs(n.z)) * visibility;
    float3 f0 = mix(float3(.035f),albedo.rgb,metal);
    float3 fresnel = f0 + (1 - f0) * powr(saturate(1-dot(n,eye)),5.f);
    float spec = powr(saturate(r.y),mix(58.f,3.f,roughness)) + .55f * powr(abs(r.x),8.f) + .21f*abs(r.z);
    float3 light = albedo.rgb * diffuse * (1 - .40f*metal) +
                   (spec * visibility + .16f) * fresnel * (1.1f - .93f*roughness);
    if (s.pbr.w > .5f) light *= .035f;
    float3 emission = s.emission.rgb * s.emission.w;
    if (s.robot.y >= 0) {
        float x = saturate(v.local.z / .285f + .5f);
        emission *= 1.f - smoothstep(s.robot.y - .004f,s.robot.y + .004f,abs(x-.5f)*2.f);
    }
    return half4(half3(max(light + emission, 0.f)), 1.h);
}

struct Shot { float4 center, velocity, state; };
struct Ball {
    float4 clip [[position]];
    float2 uv, axis;
    float4 state; // exposure trail, phosphor charge, radius, resting
    float luminous [[flat]];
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
    float extent = sleeping ? 1.f : 1.f + .4f * charge;
    float2 uv = corner * extent - float2(corner.x < 0 ? trail : 0.f,0.f);
    float2 offset = radius * (axis * uv.x + float2(-axis.y,axis.x) * uv.y);
    float3 p = shot.center.xyz + c.right.xyz * offset.x + c.up.xyz * offset.y;
    return {projection(p,c),uv,axis,{trail,charge,shot.center.w,shot.state.x},shot.velocity.w};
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
    float3 emission = charge * (heavy ? heavyChroma : float3(48.f/310.f,1.f,178.f/310.f));
    if (sleeping) {
        if (r > 1) discard_fragment();
        // Same stable, opaque material as the Web depth-writing resting pass.
        if (heavy && phosphor) emission = .72f * heavyChroma;
        return half4(half3(base * diffuse + emission),1.h);
    }
    float extent = 1.f + .4f * charge;
    if (r > extent) discard_fragment();
    if (r > 1) {
        float halo = saturate((extent - r) / max(extent - 1.f,.001f));
        return half4(half3(emission),half(.12f * halo * halo));
    }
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
    float trailAlpha = (phosphor ? .78f : .39f) * saturate(span / max(.001f,b.state.x));
    float3 tail = phosphor ? emission * 1.9f : base * .67f;
    return half4(half3(mix(tail,color,head)),half(coverage * mix(trailAlpha,opacity,head)));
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
                float peak = max(max(tap.r,tap.g),tap.b);
                glow += tap * saturate((peak-c.white.z) / max(peak,.01f)) / (1.f + dot(offset,offset));
            }
        rgb += glow * c.white.w * .42f;
    }
    rgb *= c.grade.x * float3(1+c.white.x,1+c.white.y,1-c.white.x);
    rgb = mix(float3(dot(rgb,float3(.2126f,.7152f,.0722f))),rgb,c.grade.z);
    rgb = max((rgb - .18f)*c.grade.y + .18f,0.f);
    float peak = max(max(rgb.r,rgb.g),rgb.b);
    if (peak > .65f) rgb *= (.65f + .35f*(1-exp(-(peak-.65f)*2.86f))) / peak;
    return half4(half3(powr(saturate(rgb), float3(c.grade.w))),1.h);
}
