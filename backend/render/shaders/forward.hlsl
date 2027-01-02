#include "material.hlsli"

float4 TransparentPS(Vertex v):SV_Target {
    float4 surface = BaseMap.Sample(BaseMap_sampler, v.uv) * tint;
    if (factors.w < 0. && factors.w > -1.) {
        float3 glass = sampledEmission(v.local, v.boneSlot, v.uv);
        if (settings.x == 1.) return float4(display(surface.rgb * -factors.w + glass), surface.a);
        glass += venueFill(surface.rgb, -factors.w);
        if (settings.x == 0.) return float4(sensorColor(100. * glass), surface.a);
        return float4(100. * glass, surface.a);
    }
    if (animation.y==10) {
        float3 normal=safeUnit(v.n,float3(1,0,0));
        float3 eye=safeUnit(now.eye.xyz-v.p,float3(1,0,0));
        float facing=dot(normal,eye);
        if(facing<=0) discard;
        uint team=uint(animation.z);
        float4 tower=towerState[team];
        float4 wall=crystalWall(team,v.local.y,tower.x,tower.z,saturate(facing));
        float fresnel=.04+.96*pow(1.-saturate(facing),4.);
        float3 R=reflect(-eye,normal);
        float spec=.55*pow(saturate(R.y),20.)
                  +.85*pow(saturate(dot(R,normalize(float3(.44,.38,.81)))),42.)
                  +.55*pow(saturate(dot(R,normalize(float3(-.76,.46,-.45)))),32.);
        float3 glass=float3(.055,.075,.095)*(.25+.75*fresnel)+float3(.82,.90,1.)*(spec*(.30+.85*fresnel));
        float3 radiance=100.*(wall.rgb+glass);
        float3 result=settings.x==1 ? display(aces(.01*radiance)) : radiance;
        if(settings.x==0) result=sensorColor(radiance);
        return float4(result,wall.a);
    }
    float3 radiance = surface.rgb * 85.;
    return float4(settings.x == 1 ? display(.042+.85*surface.rgb) : radiance, surface.a);
}
struct ForwardVertex {
    float4 pos:SV_POSITION;
    float2 uv:TEXCOORD0;
    float light:TEXCOORD1;
    float3 local:TEXCOORD2;
    nointerpolation uint boneSlot:TEXCOORD3;
    float3 worldPos:TEXCOORD4;
    float viewSide:TEXCOORD5;
};
ForwardVertex ForwardVS(Input v) {
    ForwardVertex o;
    float3 p=transformVertexPos(v.p,animation.x,v.instanceSlot,false);
    o.pos=project(p,now); o.uv=v.uv; o.local=v.p; o.boneSlot=v.instanceSlot; o.worldPos=p;
    float3 N=transformVertexNormal(v.n,animation.x,v.instanceSlot);
    float3 facing=dot(N,now.forward.xyz)>0 ? -N : N;
    float key=saturate(dot(facing,-now.forward.xyz*.74+now.up.xyz*.54-now.right.xyz*.4));
    float rim=pow(saturate(1-abs(dot(N,now.forward.xyz))),3);
    o.viewSide=dot(N,now.eye.xyz-p);
    o.light=.49+.09*facing.y+.41*key+.045*rim;
    return o;
}
float4 ForwardPS(ForwardVertex v):SV_Target {
    if (uint(animation.y) == 18u) {
        float unusedRough = 0.6;
        float3 gridCol = infiniteLabGridAlbedo(v.worldPos.xz, now.eye.xyz, unusedRough);
        if (settings.x == 0.) return float4(display(aces(gridCol * max(v.light, .78) * 100. * optics.x)), 1);
        return float4(display(saturate((.04 + .72 * gridCol) * max(v.light, 0.78))), 1);
    }
    float4 baseSample=BaseMap.Sample(BaseMap_sampler,v.uv);
    float cutoutAlpha=sampleCutoutAlpha(baseSample.a);
    float3 textureColor=baseSample.rgb;
    // Keep high-contrast artwork on white materials while previewing solid swatches
    // without the darkening caused by the scene's PBR texture maps.
    float3 base=tint.rgb*lerp(1.,textureColor,step(.95,max(tint.r,max(tint.g,tint.b))));
    base=fieldPaint(base,v.worldPos);
    float3 glow=sampledEmission(v.local, v.boneSlot, v.uv);
    if (factors.w < 0. && factors.w > -1.) {
        float3 hall = tint.rgb * textureColor * -factors.w * v.light + glow;
        return float4(settings.x == 0. ? sensorColor(100. * hall) : display(hall), cutoutAlpha);
    }
    if (v.viewSide <= 0. && frontLamp(animation.y)) glow=0.;
    base=diffuserColor(base,animation.y,glow);
    if (settings.x == 0.) {
        // Exposure uses the same shutter and analogue gain as the PBR camera. Keep
        // emitter radiance linear until after integration, including the armour LEDs.
        float3 radiance = base * v.light + glow;
        return float4(sensorColor(radiance * 100.), cutoutAlpha);
    }
    if (v.boneSlot > 0u) glow /= max(emission.a, 1.);
    float3 solid=.032+.63*saturate(base)+.12*sqrt(saturate(base));
    return float4(display(saturate(solid*v.light+glow)), cutoutAlpha);
}
