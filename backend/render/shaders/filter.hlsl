#include "props.hlsli"

// Unjittered primary samples. Visibility and ambient occlusion share storage only.
Texture2D<float2> RawVA, Velocity, OldVA;
Texture2D<float4> RawSpec, RawGI, OldSpec, OldGI, OldGuide, Normals;
Texture2D<float> DepthZ;
RWTexture2D<float2> Result;
RWTexture2D<float4> FilterSpec, FilterGI, Guide;
int2 gbufCoord(int2 rtPx, int2 rtSize, int2 gSize) {
    int2 coord = rtPx;
    if (any(rtSize != gSize))
        coord = clamp(int2(floor((float2(rtPx) + .5) * float2(gSize) / max(float2(rtSize), 1.))), 0, gSize - 1);
    return coord;
}
[numthreads(8,8,1)] void FilterCS(uint3 id:SV_DispatchThreadID) {
    uint uw=0, uh=0, ugW=0, ugH=0;
    Result.GetDimensions(uw, uh);
    DepthZ.GetDimensions(ugW, ugH);
    int2 p=id.xy, size=int2(uw, uh), gSize=int2(ugW, ugH);
    if(any(p>=size))return;
    int2 gp=gbufCoord(p, size, gSize);
    float4 nr=Normals[gp]; float z=DepthZ[gp]; Guide[p]=float4(nr.xyz,z);
    float2 va=RawVA[p], vaLo=va, vaHi=va, vaWeight=1;
    float3 spec=RawSpec[p].rgb, specLo=spec, specHi=spec;
    float3 gi=RawGI[p].rgb, giLo=gi, giHi=gi;
    if(rayMix.x==0 || z<=0) {
        Result[p]=va; FilterSpec[p]=float4(spec,1); FilterGI[p]=float4(gi,1); return;
    }
    float2 gUv=(float2(gp)+.5)/float2(gSize);
    float2 xy=(gUv*float2(2,-2)+float2(-1,1))/lens.xy;
    float3 world=now.eye.xyz+z*(now.forward.xyz+now.right.xyz*xy.x+now.up.xyz*xy.y);
    float specWeight=1,giWeight=1;
    float planeScale=max(.004,.002*z);
    float depthScale=max(.18,.08*z);
    [unroll] for(int y=-1;y<=1;y++) [unroll] for(int x=-1;x<=1;x++) {
        if(x==0 && y==0)continue;
        int2 q=clamp(p+int2(x,y),0,size-1);
        int2 gq=gbufCoord(q, size, gSize);
        float qz=DepthZ[gq];
        if(qz<=0) continue;
        float4 n=Normals[gq];
        float2 qUv=(float2(gq)+.5)/float2(gSize);
        float2 qXy=(qUv*float2(2,-2)+float2(-1,1))/lens.xy;
        float3 qWorld=now.eye.xyz+qz*(now.forward.xyz+now.right.xyz*qXy.x+now.up.xyz*qXy.y);
        float planeDist=abs(dot(qWorld-world,nr.xyz));
        float edge=pow(saturate(dot(n.xyz,nr.xyz)),24)*exp2(-planeDist/planeScale-abs(qz-z)/depthScale);
        if(edge<.06) continue;
        float2 occ=RawVA[q]; float2 weight=edge*float2(.42,.90);
        va+=weight*occ; vaWeight+=weight; vaLo=min(vaLo,occ); vaHi=max(vaHi,occ);
        float3 r=RawSpec[q].rgb; float sw=edge*saturate((nr.w-.18)*1.6)*saturate(1-8*abs(nr.w-n.w));
        spec+=sw*r;specWeight+=sw; specLo=min(specLo,r);specHi=max(specHi,r);
        if(temporal.y>1.5){float3 g=RawGI[q].rgb;gi+=edge*g;giWeight+=edge;giLo=min(giLo,g);giHi=max(giHi,g);}
    }
    va/=vaWeight; spec/=specWeight; gi/=giWeight;
    // Wider spatial support only for visibility on a common surface. Leave
    // reflections and primary geometry at their native pixel footprints.
    [unroll] for(int j=0;j<8;j++) {
        const int2 ring[8]={int2(-2,0),int2(2,0),int2(0,2),int2(0,-2),
                           int2(2,2),int2(-2,-2),int2(2,-2),int2(-2,2)};
        int2 q=clamp(p+ring[j],0,size-1);
        int2 gq=gbufCoord(q, size, gSize);
        float qz=DepthZ[gq];
        if(qz<=0) continue;
        float2 qUv=(float2(gq)+.5)/float2(gSize);
        float2 qXy=(qUv*float2(2,-2)+float2(-1,1))/lens.xy;
        float3 qWorld=now.eye.xyz+qz*(now.forward.xyz+now.right.xyz*qXy.x+now.up.xyz*qXy.y);
        float planeDist=abs(dot(qWorld-world,nr.xyz));
        float edge=pow(saturate(dot(Normals[gq].xyz,nr.xyz)),32)*exp2(-planeDist/(planeScale*1.35)-abs(qz-z)/depthScale);
        float2 w=edge*float2(.52,.60);
        va=(va*vaWeight+RawVA[q]*w)/(vaWeight+w);
        vaWeight+=w;
    }
    float2 motion=Velocity[gp];
    float2 oldPos=(gUv+motion)*float2(size)-.5;
    int2 oldBase=int2(floor(oldPos));
    float2 oldFrac=frac(oldPos);
    float len=1;
    if(temporal.z>0 && z>0 && all(oldBase>=-1) && all(oldBase<size)) {
        float expected=dot(world-previous.eye.xyz,previous.forward.xyz);
        float zTol=max(.004,.0025*z);
        float2 histVa=0; float4 histSpec=0; float3 histGi=0;
        float wSum=0;
        [unroll] for(int oy=0; oy<=1; ++oy) [unroll] for(int ox=0; ox<=1; ++ox) {
            int2 tp=oldBase+int2(ox,oy);
            if(any(tp<0) || any(tp>=size)) continue;
            float4 other=OldGuide[tp];
            float nd=dot(other.xyz,nr.xyz);
            float zd=abs(other.w-expected);
            if(other.w<=0. || nd<=.94 || zd>=zTol*1.5) continue;
            float bw=(ox==0 ? 1.-oldFrac.x : oldFrac.x)*(oy==0 ? 1.-oldFrac.y : oldFrac.y);
            float nw=saturate((nd-.94)/.06);
            float zw=exp2(-zd/max(zTol,1e-5));
            float w=bw*nw*zw;
            if(w<=1e-5) continue;
            histVa+=w*OldVA[tp];
            histSpec+=w*OldSpec[tp];
            if(temporal.y>1.5) histGi+=w*OldGI[tp].rgb;
            wSum+=w;
        }
        if(wSum>1e-4) {
            float invW=1./wSum;
            histVa*=invW;
            histSpec*=invW;
            histGi*=invW;
            float travel=length(motion*float2(size));
            float staticness=1.-saturate(travel/1.5);
            len=min(histSpec.a+1.,lerp(2.,20.,staticness));
            float maxBlend=rayMix.w>.5 ? lerp(rayMix.w,max(rayMix.w,.93),staticness) : rayMix.w;
            float blend=min(maxBlend,1.-1./len);
            float2 vaPad=.08*staticness;
            va=lerp(va,clamp(histVa,saturate(vaLo-vaPad),saturate(vaHi+vaPad)),blend);
            float3 specPad=max(specHi-specLo,.015)*(.25*staticness);
            spec=lerp(spec,clamp(histSpec.rgb,max(specLo-specPad,0.),specHi+specPad),blend*lerp(.28,1,nr.w));
            if(temporal.y>1.5) {
                float3 giPad=max(giHi-giLo,.015)*(.25*staticness);
                gi=lerp(gi,clamp(histGi,max(giLo-giPad,0.),giHi+giPad),blend);
            }
        }
    }
    Result[p]=va; FilterSpec[p]=float4(spec,len); FilterGI[p]=float4(gi,1);
}

StructuredBuffer<ArmorEmitter> Emitters;
StructuredBuffer<uint2> LightCells;
RWStructuredBuffer<ArmorEmitter> ActiveEmitters;
RWStructuredBuffer<uint2> ActiveLightCells;

[numthreads(8,8,1)] void CompactLightCellsCS(uint3 id:SV_DispatchThreadID) {
    if(id.x>=64 || id.y>=64) return;
    uint idx=id.y*64+id.x;
    uint2 region=LightCells[idx];
    uint writePos=region.x;
    [loop] for(uint i=region.x; i<region.x+region.y; i++) {
        ArmorEmitter e=Emitters[i];
        if(e.area<=0) continue;
        float3 rad=e.coverage * propEmission(float4(e.radiance,1), e.animation, e.position);
        if(max(rad.r, max(rad.g, rad.b))<=1e-5) continue;
        e.position=transformPosition(e.position, e.animation.x, false);
        if(dot(e.outward, e.outward)>.5) e.outward=transformNormal(e.outward, e.animation.x);
        e.radiance=rad;
        e.animation=0;
        ActiveEmitters[writePos++]=e;
    }
    ActiveLightCells[idx]=uint2(region.x, writePos-region.x);
}
