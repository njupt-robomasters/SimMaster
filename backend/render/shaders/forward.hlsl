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
        float level=towerState[team].x;
        float h=saturate((v.local.y-.7096)/.299);
        float lit=level>0 ? 1.-smoothstep(level-.015,level+.025,h) : 0.;
        float bleed=level>0 ? exp2(-4.8*max(0.,h-level)) : 0.;
        float2 axisXZ=float2(team==0 ? 11.611 : -11.611, 0.);
        float2 relXZ=v.local.xz-axisXZ;
        float2 radXZ=safeUnit(float3(relXZ.x,0.,relXZ.y),float3(1,0,0)).xz;
        bool outerWall=dot(normal.xz,radXZ)>=0.;
        float3 tcol=teamColor(team)*smoothstep(0.,.14,towerState[team].z);
        if(!outerWall) {
            // Subtle back-wall optical depth inside the hollow crystal tube.
            float3 back=float3(.018,.024,.032)+tcol*(.55*lit+.28*bleed);
            float alpha=.12+.08*pow(1.-saturate(facing),2.);
            float3 rad=100.*back;
            return float4(settings.x==1 ? display(aces(.01*rad)) : rad, alpha);
        }
        float2 eyeXZ=safeUnit(float3(eye.x,0.,eye.z),float3(1,0,0)).xz;
        float facingH=saturate(dot(radXZ,eyeXZ));
        float u=sqrt(saturate(1.-facingH*facingH));
        float fresnel=.04+.96*pow(1.-saturate(facing),4.);
        float3 R=reflect(-eye,normal);
        float spec=.55*pow(saturate(R.y),20.)
                  +.85*pow(saturate(dot(R,normalize(float3(.44,.38,.81)))),42.)
                  +.55*pow(saturate(dot(R,normalize(float3(-.76,.46,-.45)))),32.);
        float halo=exp2(-4.2*u*u);
        float rimPipe=pow(u,5.)*(1.45*lit+.75*bleed);
        float endCouple=level>0 ? exp2(-12.*h)*.55+(level>.96 ? exp2(-12.*(1.-h))*.35 : 0.) : 0.;
        float3 scattered=tcol*((.28+3.2*halo)*lit+(.14+1.55*halo)*bleed+endCouple)+tcol*rimPipe;
        scattered+=(team==0 ? float3(.24,.12,.08) : float3(.08,.20,.24))*pow(halo,2.5)*lit;
        float3 glass=float3(.055,.075,.095)*(.25+.75*fresnel)+float3(.82,.90,1.)*(spec*(.30+.85*fresnel));
        float3 radiance=100.*(scattered+glass);
        float alpha=saturate(.14+.16*halo*lit+.12*halo*bleed+.46*fresnel+.20*spec);
        return float4(settings.x==1 ? display(aces(.01*radiance)) : radiance, alpha);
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
