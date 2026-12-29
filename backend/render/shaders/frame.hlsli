#include "props.hlsli"

float4 project(float3 world, Pose camera) {
    float3 d=world-camera.eye.xyz;
    float z=dot(d,camera.forward.xyz);
    // Reversed-Z: near -> NDC 1.0, far -> NDC 0.0 for high mid/far depth precision.
    return float4(dot(d,camera.right.xyz)*lens.x,dot(d,camera.up.xyz)*lens.y,(clipPlanes.y-z)*clipPlanes.z,z);
}
struct Screen {float4 pos:SV_POSITION; float2 uv:TEXCOORD0;};
float3 aces(float3 x){return saturate(x*(2.51*x+.03)/(x*(2.43*x+.59)+.14));}
float3 display(float3 c){return lerp(12.92*c,1.055*pow(max(c,0),1./2.4)-.055,step(.0031308,c));}
Texture2D Albedo, Normals, DepthZ, Velocity, Glow, Environment, Shadow, Hdr, Bloom;
SamplerState Environment_sampler,Hdr_sampler,Bloom_sampler;
float luma(float3 c) { return dot(c,float3(.25,.625,.125)); }
float3 viewRay(float2 uv){
    float2 xy=(uv*float2(2,-2)+float2(-1,1))/lens.xy;
    return now.forward.xyz+now.right.xyz*xy.x+now.up.xyz*xy.y;
}
float3 finiteColor(float3 value) {
    return all(isfinite(value)) ? clamp(value,0.,60000.) : float3(0,0,0);
}
// Single-sample sensor output bypasses the main HDR grading pass. Apply its
// shutter, analogue gain and colour profile to geometry and rounds alike.
float3 sensorColor(float3 radiance) {
    float3 c = radiance * optics.x * float3(1.+colorGrade.x,1.-colorGrade.w,1.-colorGrade.x);
    c = pow(saturate(aces(max(c-.0015,0.))),1./max(optics.z,.65));
    c = lerp(luma(c).xxx,c,colorGrade.z);
    return display(saturate(finiteColor((c-.18)*colorGrade.y+.18)));
}
