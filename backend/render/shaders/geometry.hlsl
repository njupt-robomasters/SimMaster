#include "material.hlsli"

Vertex GeometryVS(Input v) {
    Vertex o;
    float3 world = transformVertexPos(v.p, animation.x, v.instanceSlot, false);
    o.pos=project(world, now); o.viewZ=o.pos.w; o.p=world;
    o.n=transformVertexNormal(v.n, animation.x, v.instanceSlot); o.uv=v.uv; o.local=v.p;
    o.boneSlot=v.instanceSlot;
    return o;
}
float4 DepthPreVS(Input v):SV_POSITION {
    float3 world = transformVertexPos(v.p, animation.x, v.instanceSlot, false);
    return project(world, now);
}
struct DepthNormalOut { float4 normal : SV_Target0; float viewZ : SV_Target1; };
DepthNormalOut DepthPS(Vertex v) {
    DepthNormalOut o;
    o.normal = float4(safeUnit(v.n, float3(0, 1, 0)), 0.);
    o.viewZ = v.viewZ;
    return o;
}
float4 ShadowVS(Input v):SV_POSITION {return shadowClip(transformVertexPos(v.p, animation.x, v.instanceSlot, false));}
void CutoutDepthPS(Vertex v) {
    clip(BaseMap.Sample(BaseMap_sampler, v.uv).a - .5);
}

GBuffer GeometryPS(Vertex v) { return sampleMaterial(v); }
GBuffer GeometryRtPS(Vertex v) { return sampleMaterialRt(v); }
