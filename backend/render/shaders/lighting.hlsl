#include "lighting.hlsli"

float4 StudioPS(Vertex v):SV_Target {
    float cutoutAlpha = 1.;
    GBuffer surface = sampleMaterial(v, cutoutAlpha);
    float3 value=shadeSurface(v,surface).rgb;
    return float4(all(isfinite(value)) ? clamp(value,0.,60000.) : float3(0,0,0), cutoutAlpha);
}
float4 DeferredPS(Screen screen):SV_Target {
    int3 pixel=int3(screen.pos.xy,0);
    Vertex vertex=(Vertex)0;
    vertex.pos=screen.pos;
    vertex.viewZ=DepthZ.Load(pixel).x;
    if(vertex.viewZ<=0) discard;
    vertex.p=now.eye.xyz+viewRay(screen.uv)*vertex.viewZ;
    GBuffer surface=(GBuffer)0;
    surface.base=Albedo.Load(pixel);
    surface.normal=Normals.Load(pixel);
    surface.emissive=Glow.Load(pixel);
    return shadeSurface(vertex,surface);
}
