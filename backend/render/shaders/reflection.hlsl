#include "material.hlsli"

cbuffer Mirror {
    float4 plane; // unit world normal and offset
    float4 projection; // reversed-Z scale, signed half of the court
};
struct MirrorInput {
    float3 p : ATTRIB0;
    float3 n : ATTRIB1;
    float2 uv : ATTRIB2;
    uint instanceSlot : ATTRIB3;
    float4 base : ATTRIB4;
    float4 emitter : ATTRIB5;
    float4 binding : ATTRIB6;
};
struct MirrorVertex {
    float4 pos : SV_POSITION;
    float3 local : TEXCOORD0;
    float3 normal : TEXCOORD1;
    float2 distances : TEXCOORD2;
    nointerpolation uint robotIndex : TEXCOORD3;
    nointerpolation float4 base : TEXCOORD4;
    nointerpolation float4 emitter : TEXCOORD5;
    nointerpolation float4 binding : TEXCOORD6;
    float2 uv : TEXCOORD7;
};

MirrorVertex MirrorVS(MirrorInput v) {
    MirrorVertex o;
    float3 world=transformPosition(v.p,v.binding.x,false);
    o.robotIndex=0;
    if (v.instanceSlot>0u) {
        BoneSlot b=BoneTransforms[v.instanceSlot];
        float4 p=float4(v.p,1.);
        world=float3(dot(b.cur0,p),dot(b.cur1,p),dot(b.cur2,p));
        o.robotIndex=uint(b.meta.x);
    }
    float distance=dot(plane,float4(world,1.));
    float3 mirrored=world-2.*distance*plane.xyz;
    o.pos=project(mirrored,now);
    // In reversed-Z the near clip is z=w. Replacing that row with the
    // reflecting plane clips submerged geometry before rasterisation.
    o.pos.z=o.pos.w-projection.x*(distance-.002);
    float eyeDistance=dot(plane,float4(now.eye.xyz,1.));
    // Sign of (z - arenaCenterZ) where the eye-to-mirrored-point ray crosses the plane.
    float side=eyeDistance*(mirrored.z-arenaCenter.y)+distance*(now.eye.z-arenaCenter.y);
    o.distances=float2(distance,side*projection.y);
    o.local=v.p;
    o.uv=v.uv;
    o.normal=transformVertexNormal(v.n,v.binding.x,v.instanceSlot);
    o.base=v.base;
    o.emitter=v.emitter;
    o.binding=v.binding;
    return o;
}

float4 MirrorPS(MirrorVertex v):SV_Target {
    clip(v.distances.y);
    float3 albedo=v.base.rgb;
    float3 reflectedEye=now.eye.xyz-2.*dot(plane,float4(now.eye.xyz,1.))*plane.xyz;
    float face=saturate(dot(v.normal,safeUnit(reflectedEye-v.local,float3(0,1,0))));
    float3 light=surfaceEmission(v.emitter,v.binding,v.local,v.robotIndex,fwidth(v.local),face);
    if (armorScreen(v.binding.y)) {
        float2 uv = armorUv(v.uv, screenTile(v.binding.y, v.robotIndex));
        light *= EmissionMap.Sample(EmissionMap_sampler, uv).r;
    }
    float3 body=albedo*(.36+.76*saturate(v.normal.y));
    float peak=max(light.r,max(light.g,light.b));
    float3 radiance=body+light/(1.+peak*.035);
    return float4(radiance,1.-smoothstep(.015,.18,v.distances.x));
}
