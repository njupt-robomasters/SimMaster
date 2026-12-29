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

struct Shot { float4 center, velocity; };
struct Ball { float4 clip [[position]]; float2 uv; float glow, caliber; };
constant float2 corners[] = {{-1,-1},{1,-1},{1,1},{-1,-1},{1,1},{-1,1}};
vertex Ball projectile(const device Shot *shots [[buffer(0)]], constant Camera &c [[buffer(1)]],
                       uint vertexIndex [[vertex_id]], uint instance [[instance_id]]) {
    auto shot = shots[instance];
    float2 corner = corners[vertexIndex];
    float depth = dot(shot.center.xyz - c.eye.xyz, c.forward.xyz);
    float size = max(shot.center.w, .95f * depth * c.dimensions.y / c.up.w);
    float3 p = shot.center.xyz + (c.right.xyz*corner.x + c.up.xyz*corner.y) * size;
    return {projection(p,c),corner,shot.velocity.w,shot.center.w};
}
fragment half4 projectileColor(Ball b [[stage_in]]) {
    float r2 = dot(b.uv,b.uv);
    if (r2 > 1) discard_fragment();
    float3 n = float3(b.uv,sqrt(saturate(1-r2)));
    float diffuse = .33f + .60f * saturate(dot(n,normalize(float3(-.3f,.8f,.7f))));
    if (b.caliber > .02f) {
        float2 pattern = fract(b.uv * 8.f) - .5f;
        diffuse *= 1 - .12f * (1.f-smoothstep(.1f,.4f,length(pattern))) * (1.f-saturate(fwidth(b.uv.x)*8.f));
    }
    float3 color = b.caliber > .02f && b.glow == 0.f ? float3(diffuse) : float3(.34f,.91f,.52f)*diffuse;
    color += b.glow * float3(.26f,1.0f,.60f);
    float opacity = 1;
    if (b.caliber > .02f && b.glow > 0.f) {
        float rim = powr(1.f-n.z,1.6f);
        float glint = powr(saturate(dot(n,normalize(float3(-.3f,.45f,.83f)))),65.f);
        color = float3(.19f,.97f,.52f) * b.glow * (.19f + .59f*diffuse + .26f*rim) + glint * 1.4f;
        opacity = .60f + .31f * rim;
    }
    return half4(half3(color),half(opacity));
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
