#include "material.hlsli"

float3 env(float3 dir,float lod){return filteredProbe(Environment,Environment_sampler,dir,lod);}
// The 1024x512 lat-long probe has 512/pi texels per radian. GGX alpha
// describes an angular footprint; texture LOD is its logarithmic diameter.
float probeLod(float rough) { return log2(1.0 + (512.0/3.141593)*rough*rough); }
SamplerComparisonState Shadow_sampler;
float visibility(float3 p,float3 n){
    float3 lightDir=float3(0,1,0);
    float nl=saturate(dot(n,lightDir));
    float worldTexel=2.*(arenaBounds.z<-.5 ? 22. : max(4.,max(arenaBounds.x,arenaBounds.y)+1.2))/settings.z;
    float bias=renderClockSec.y==2. ? .004+.008*(1.-nl) : worldTexel*(.23+.74*sqrt(saturate(1.-nl*nl)));
    float4 clip=shadowClip(p+n*bias); float2 uv=clip.xy*float2(.5,-.5)+.5;
    if(any(abs(clip.xy)>=1)||clip.z<=0||clip.z>=1)return 1;
    int radius=int(cameraFx.w);
    int size=(int)settings.z; int2 center=int2(uv*size); float s=0;
    if (renderClockSec.y!=2.) {
        // Hardware bilinear comparison PCF on all GPUs: 4 taps (standard) or 9 Gaussian taps (fine)
        // replaces 16/36 scalar Shadow.Load fetches with smoother continuous penumbras.
        float invSize=1./float(size);
        float zRef=clip.z-.00004;
        if (radius<=1) {
            float2 h=.5*invSize;
            s+=Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(-h.x,-h.y),zRef);
            s+=Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2( h.x,-h.y),zRef);
            s+=Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(-h.x, h.y),zRef);
            s+=Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2( h.x, h.y),zRef);
            return s*.25;
        } else {
            float stepUv=1.15*invSize;
            static const float kW[3]={.125,.22,.125};
            static const float kD=.07;
            s+=kD  *Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(-stepUv,-stepUv),zRef);
            s+=kW[0]*Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(0.,    -stepUv),zRef);
            s+=kD  *Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2( stepUv,-stepUv),zRef);
            s+=kW[0]*Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(-stepUv, 0.   ),zRef);
            s+=kW[1]*Shadow.SampleCmpLevelZero(Shadow_sampler,uv,                       zRef);
            s+=kW[2]*Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2( stepUv, 0.   ),zRef);
            s+=kD  *Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(-stepUv, stepUv),zRef);
            s+=kW[2]*Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2(0.,     stepUv),zRef);
            s+=kD  *Shadow.SampleCmpLevelZero(Shadow_sampler,uv+float2( stepUv, stepUv),zRef);
            return s;
        }
    } else {
        [loop] for(int y=-radius;y<=radius;y++) [loop] for(int x=-radius;x<=radius;x++) {
            int2 texel=clamp(center+int2(x,y),0,size-1);
            s+=clip.z-.00004 <= Shadow.Load(int3(texel,0)).x ? 1:0;
        }
    }
    return s/((radius*2+1)*(radius*2+1));
}
float3 direct(float3 N,float3 V,float3 L,float3 albedo,float metal,float rough,float3 flux){
    float nl=dot(N,L);
    if(nl<=0.) return 0;
    float3 H=safeUnit(V+L,N); float nv=max(dot(N,V),.001),nh=saturate(dot(N,H)),vh=saturate(dot(V,H));
    float a=rough*rough, a2=a*a, dh=nh*nh*(a2-1)+1;
    float D=a2/max(3.141593*dh*dh,.00001);
    float vis=.5/max(nl*sqrt(nv*nv*(1-a2)+a2)+nv*sqrt(nl*nl*(1-a2)+a2),.0001);
    float3 F0=lerp(.04,albedo,metal), F=F0+(1-F0)*pow(1-vh,5);
    return ((1-F)*(1-metal)*albedo*.31831+D*vis*F)*flux*nl;
}
Texture2D VisibilityAO, SpecularLight, DiffuseLight, RawVisibilityAO, RawSpecular, RawDiffuse, RayGuide, SsaoMap;
Texture2D CourtReflection;
SamplerState CourtReflection_sampler;
StructuredBuffer<ArmorEmitter> Emitters;
StructuredBuffer<uint2> LightCells;
float3 simulatedIrradiance(float3 p,float3 n) {
    int2 cell=int2(floor(p.xz+32.));
    if(any(cell<0)||any(cell>=64)) return 0;
    uint2 region=LightCells[cell.y*64+cell.x];
    float3 result=0;
    [loop] for(uint i=region.x;i<region.x+region.y;i++) {
        ArmorEmitter e=Emitters[i];
        float3 delta=transformPosition(e.position,e.animation.x,false)-p;
        float d2=dot(delta,delta);
        if(d2<.0001 || d2>2.25) continue;
        float3 L=delta*rsqrt(d2);
        float visible=dot(e.outward,e.outward)>.5 ? saturate(dot(transformNormal(e.outward,e.animation.x),-L)) : 1.;
        if(visible<=0) continue;
        if(e.azimuth<=3.1416) {
            float sn,cs; sincos(e.azimuth,sn,cs);
            visible=smoothstep(-.28,.48,dot(-L.xz,float2(cs,sn))+.18*L.y);
        }
        result+=visible*propEmission(float4(e.radiance,1),e.animation,e.position)*(e.area*saturate(dot(n,L))/(3.14159*d2+e.area))*(1-smoothstep(1.,2.25,d2));
    }
    uint dynCount = min(uint(dynamicLightMeta.x), 56u);
    [loop] for(uint k=0; k<dynCount; ++k) {
        float4 lp = dynamicLightPos[k];
        float4 ld = dynamicLightDir[k];
        float3 delta = lp.xyz - p;
        float d2 = dot(delta, delta);
        if (d2 < .0001 || d2 > 2.25) continue;
        float3 L = delta * rsqrt(d2);
        result += robotIrradiance(ld, L, d2, lp.w) * (lp.w * saturate(dot(n, L)) / (3.14159 * d2 + lp.w)) * (1. - smoothstep(1., 2.25, d2));
    }
    return result;
}
float sampleRasterAo(int3 px, float viewZ, float3 N) {
    float centerZ = DepthZ.Load(px).x;
    if (centerZ > 0. && abs(centerZ - viewZ) < max(.012, .008 * viewZ))
        return SsaoMap.Load(px).r;
    uint sW, sH;
    SsaoMap.GetDimensions(sW, sH);
    int2 maxPx = int2(int(sW) - 1, int(sH) - 1);
    float aoSum = 0., wSum = 0.;
    [unroll] for (int ty = -1; ty <= 1; ++ty) [unroll] for (int tx = -1; tx <= 1; ++tx) {
        int2 tp = clamp(px.xy + int2(tx, ty), int2(0, 0), maxPx);
        int3 tpi = int3(tp, 0);
        float gz = DepthZ.Load(tpi).x;
        if (gz <= 0.) continue;
        float zDiff = abs(gz - viewZ);
        if (zDiff > max(.045, .025 * viewZ)) continue;
        float3 gn = Normals.Load(tpi).xyz;
        float nd = abs(dot(gn, N));
        if (nd < .25) continue;
        float w = exp2(-zDiff / max(.012, .008 * viewZ)) * pow(nd, 4.);
        aoSum += w * SsaoMap.Load(tpi).r;
        wSum += w;
    }
    return wSum > 1e-4 ? (aoSum / wSum) : .55;
}
float4 shadeSurface(Vertex v,GBuffer surface) {
    int3 px=int3(v.pos.xy,0);
    float2 uv=v.pos.xy*lens.zw;
    float3 Nraw=surface.normal.xyz;
    float3 dNdxRaw=ddx(Nraw), dNdyRaw=ddy(Nraw);
    float3 N=Nraw, V=safeUnit(now.eye.xyz-v.p,N);
    // The CAD asset includes two-sided plates. Shade the visible side of
    // each plate consistently with the normal used by the ray pass.
    if (dot(N,V)<0) N=-N;
    float rough=surface.normal.w, metal=surface.base.a;
    if (calibratedCamera()) {
        float variance=dot(ddx(N),ddx(N))+dot(ddy(N),ddy(N));
        rough=sqrt(min(1.,rough*rough+min(.14,.25*variance)));
    } else {
        // Evaluate normal variance BEFORE the two-sided flip so thin double-sided
        // CAD silhouettes never spike ddx(N) to 2.0 across a 2x2 pixel quad.
        rough=filteredRoughness(rough,dNdxRaw,dNdyRaw);
    }
    float3 base=surface.base.rgb, R=reflect(-V,N);
    float nv=saturate(dot(N,V));
    float3 f0=lerp(.04,base,metal);
    // Rough dark microfacets lose grazing reflectance to Smith masking; quadratic
    // roughness attenuation removes white rim glare on carbon/anodized/vent bevels.
    float grazingMax=calibratedCamera() ? (1.-rough) : (1.-rough)*(1.-rough);
    float3 F=f0+(max(f0,grazingMax)-f0)*pow(1.-nv,5.);
    bool diffuser=surface.emissive.w<0;
    bool court=surface.emissive.w==2. && N.y>.96 && renderClockSec.z>.5;
    float coat=surface.emissive.w==2. ? 0. : max(0.,surface.emissive.w);
    float3 keyDir=float3(0,1,0);
    float key=(arenaBounds.z < -0.5) ? 1.0 : (1-smoothstep(0,5,length(max(abs(v.p.xz)-arenaBounds.xy,0))));
    float shadow=1, ao=1;
    float3 envSpec=env(R,probeLod(rough));
    float3 spec=envSpec, indirect=0, rawOrDenoisedSpec=spec;
    bool hasIndirect=false;
    if (temporal.y>=2) {
        uint rtW, rtH, gW, gH;
        VisibilityAO.GetDimensions(rtW, rtH);
        DepthZ.GetDimensions(gW, gH);
        bool raw=settings.y==8 || (settings.y==7 && uv.x<.5);
        int2 maxRt=int2(int(rtW)-1,int(rtH)-1);
        int2 centerRt=clamp((rtW==gW && rtH==gH) ? px.xy : int2(floor(uv*float2(rtW,rtH))), int2(0,0), maxRt);
        bool rtResolved=false;
        if (rtW!=gW || rtH!=gH) {
            // 2x2 plane-distance joint bilateral upsample for reduced-resolution HW RT:
            // keeps grazing floors/ledges smooth while strictly rejecting cross-silhouette bleed.
            float2 rtPos=uv*float2(rtW,rtH)-.5;
            int2 rtBase=int2(floor(rtPos));
            float2 rtFrac=frac(rtPos);
            float2 occSum=0; float3 specSum=0, indSum=0;
            float wSum=0;
            float planeTol=max(.024,.014*v.viewZ);
            float planeScale=max(.005,.003*v.viewZ);
            float zTolU=max(.20,.09*v.viewZ);
            [unroll] for(int oy=0;oy<=1;++oy) [unroll] for(int ox=0;ox<=1;++ox) {
                int2 tp=clamp(rtBase+int2(ox,oy),int2(0,0),maxRt);
                int3 tpi=int3(tp,0);
                float4 gd=RayGuide.Load(tpi);
                if (gd.w<=0.) continue;
                float zDiff=abs(gd.w-v.viewZ);
                float nd=abs(dot(gd.xyz,N));
                if (zDiff>zTolU || nd<.35) continue;
                int2 gp=clamp(int2(floor((float2(tp)+.5)*float2(gW,gH)/float2(rtW,rtH))),int2(0,0),int2(int(gW)-1,int(gH)-1));
                float2 gUv=(float2(gp)+.5)/float2(gW,gH);
                float2 gXy=(gUv*float2(2,-2)+float2(-1,1))/lens.xy;
                float3 rtWorld=now.eye.xyz+gd.w*(now.forward.xyz+now.right.xyz*gXy.x+now.up.xyz*gXy.y);
                float planeDist=abs(dot(rtWorld-v.p,N));
                if (planeDist>planeTol) continue;
                float bw=(ox==0 ? 1.-rtFrac.x : rtFrac.x)*(oy==0 ? 1.-rtFrac.y : rtFrac.y);
                float w=max(bw,.02)*exp2(-planeDist/planeScale-zDiff/zTolU)*pow(nd,6.);
                occSum+=w*(raw?RawVisibilityAO.Load(tpi).rg:VisibilityAO.Load(tpi).rg);
                specSum+=w*(raw?RawSpecular.Load(tpi).rgb:SpecularLight.Load(tpi).rgb);
                indSum+=w*(raw?RawDiffuse.Load(tpi).rgb:DiffuseLight.Load(tpi).rgb);
                wSum+=w;
            }
            if (wSum>1e-4) {
                float invW=1./wSum;
                float2 occ=occSum*invW;
                shadow=occ.x; ao=occ.y;
                float3 traced=specSum*invW;
                rawOrDenoisedSpec=traced;
                float tailOcc=calibratedCamera() ? 1. : ao*lerp(.35,1.,shadow);
                float tailMix=calibratedCamera()
                    ? (metal*saturate(1.8*rough)*lerp(.45,1.,ao))
                    : (metal*saturate(1.1*rough)*ao*.45);
                spec=lerp(traced, envSpec*tailOcc, tailMix);
                indirect=indSum*invW;
                hasIndirect=true;
                rtResolved=true;
            }
        }
        int3 centerIdx=int3(centerRt,0);
        float4 centerGd=RayGuide.Load(centerIdx);
        float centerZ=centerGd.w>0. ? centerGd.w : DepthZ.Load(px).x;
        float zTol=max(.008,.005*v.viewZ);
        if (!rtResolved && centerZ>0. && abs(centerZ-v.viewZ)<zTol &&
            (centerGd.w<=0. || abs(dot(centerGd.xyz,N))>.35)) {
            float2 occ=raw?RawVisibilityAO.Load(centerIdx).rg:VisibilityAO.Load(centerIdx).rg;
            shadow=occ.x; ao=occ.y;
            float3 traced=raw?RawSpecular.Load(centerIdx).rgb:SpecularLight.Load(centerIdx).rgb;
            rawOrDenoisedSpec=traced;
            // Occlude the broad studio GGX tail by local shadow & AO so dark shadowed
            // anodized metal never leaks unoccluded bright ceiling skybox.
            float tailOcc=calibratedCamera() ? 1. : ao*lerp(.35,1.,shadow);
            float tailMix=calibratedCamera()
                ? (metal*saturate(1.8*rough)*lerp(.45,1.,ao))
                : (metal*saturate(1.1*rough)*ao*.45);
            spec=lerp(traced, envSpec*tailOcc, tailMix);
            indirect=raw?RawDiffuse.Load(centerIdx).rgb:DiffuseLight.Load(centerIdx).rgb;
            hasIndirect=true;
            rtResolved=true;
        }
        if (!rtResolved) {
            // MSAA silhouette or subpixel grille bar where 1x G-Buffer center missed foreground:
            // 1) Bilateral 3x3 search for matching foreground surface samples.
            // 2) If all neighbors miss, fall back to conservative local shadow/cavity occlusion
            //    (NEVER unoccluded sky shadow=1, ao=1, spec=env(R)).
            float2 occSum=0; float3 specSum=0, indSum=0;
            float wSum=0;
            float minShadow=1., sumShadow=0., sumAo=0., localCount=0.;
            float nearMinShadow=1.;
            bool hasNearShadow=false;
            float3 localSpecSum=0;
            float nearSpan=max(.12,.08*v.viewZ);
            [unroll] for(int ty=-1;ty<=1;++ty) [unroll] for(int tx=-1;tx<=1;++tx) {
                int2 tp=clamp(centerRt+int2(tx,ty),int2(0,0),maxRt);
                int3 tpi=int3(tp,0);
                float4 gd=RayGuide.Load(tpi);
                float gz=gd.w>0. ? gd.w : ((rtW==gW && rtH==gH) ? DepthZ.Load(tpi).x : 0.);
                if (gz<=0.) continue;
                float2 nOcc=raw?RawVisibilityAO.Load(tpi).rg:VisibilityAO.Load(tpi).rg;
                float3 nSpec=raw?RawSpecular.Load(tpi).rgb:SpecularLight.Load(tpi).rgb;
                if (gz>=v.viewZ-nearSpan && gz<=v.viewZ+max(.45,.20*v.viewZ)) {
                    nearMinShadow=min(nearMinShadow,nOcc.x);
                    hasNearShadow=true;
                }
                if (abs(gz-v.viewZ)<=nearSpan) {
                    minShadow=min(minShadow,nOcc.x);
                    sumShadow+=nOcc.x;
                    sumAo+=nOcc.y;
                    localSpecSum+=nSpec;
                    localCount+=1.;
                }
                if (tx==0 && ty==0) continue;
                float zDiff=abs(gz-v.viewZ);
                float nd=gd.w>0. ? abs(dot(gd.xyz,N)) : .7;
                if (zDiff<max(.045,.025*v.viewZ) && nd>.25) {
                    float spatial=(abs(tx)+abs(ty)==1) ? 1. : .65;
                    float zw=exp2(-zDiff/max(.010,.006*v.viewZ));
                    float nw=pow(nd,4.);
                    float w=spatial*zw*nw;
                    occSum+=w*nOcc;
                    specSum+=w*nSpec;
                    indSum+=w*(raw?RawDiffuse.Load(tpi).rgb:DiffuseLight.Load(tpi).rgb);
                    wSum+=w;
                }
            }
            if (wSum>1e-4) {
                float invW=1./wSum;
                float2 occ=occSum*invW;
                shadow=occ.x; ao=occ.y;
                float3 traced=specSum*invW;
                rawOrDenoisedSpec=traced;
                float tailOcc=calibratedCamera() ? 1. : ao*lerp(.35,1.,shadow);
                float tailMix=calibratedCamera()
                    ? (metal*saturate(1.8*rough)*lerp(.45,1.,ao))
                    : (metal*saturate(1.1*rough)*ao*.45);
                spec=lerp(traced, envSpec*tailOcc, tailMix);
                indirect=indSum*invW;
                hasIndirect=true;
            } else if (localCount>0.) {
                float avgShadow=sumShadow/localCount;
                float avgAo=sumAo/localCount;
                float3 avgSpec=localSpecSum/localCount;
                shadow=lerp(minShadow,avgShadow,.30);
                ao=min(avgAo,.45);
                float3 conservativeEnv=env(R,max(probeLod(rough),4.4))*(ao*lerp(.20,.80,shadow));
                spec=lerp(avgSpec,conservativeEnv,.40);
                rawOrDenoisedSpec=spec;
            } else {
                shadow=hasNearShadow ? min(nearMinShadow,.65) : .65;
                ao=.38;
                spec=env(R,max(probeLod(rough),4.5))*(ao*lerp(.20,.75,shadow));
                rawOrDenoisedSpec=spec;
            }
        }
    } else {
        if(settings.z>1) shadow=visibility(v.p,N);
        if(settings.x>=3) ao=sampleRasterAo(px,v.viewZ,N);
        if(!calibratedCamera()) {
            // Distant sky/ceiling probe lacks local shadow occlusion; attenuate in shadowed
            // recesses so vents and under-chassis grilles never reflect unoccluded ceiling light.
            spec=envSpec*lerp(.20,1.,shadow);
        }
    }
    if (settings.y==7 && temporal.y>=2) {
        // Dedicated RT Raw | Denoised lighting comparison: keep genuine RT shadow,
        // AO, diffuse GI and reflection buffers unobstructed by analytic fill lamps
        // or pitch-black albedos so raw stochastic variance vs denoised output is clear.
        float3 clay=lerp(float3(.56,.58,.61),base,.18);
        float nl=saturate(dot(N,keyDir));
        float3 rtDirect=clay*(1.-.35*metal)*float3(.94,.98,1.05)*lerp(.25,1.85,key)*nl*shadow;
        float3 rtAmbient=clay*(.62*ao+(hasIndirect ? indirect*(rayMix.y>0 ? .62 : .28) : 0.));
        float3 rtRefl=rawOrDenoisedSpec*lerp(.10,.45,metal)*(1.-.65*rough)*lerp(.35,1.,ao);
        float3 glow=surface.emissive.rgb;
        return float4(100*((rtDirect+rtAmbient+rtRefl)*lerp(.28,1.,key)*inspection.y+glow*.22),1);
    }
    float3 ambient=base*(1-metal)*(.018+
        ((hasIndirect && rayMix.y>0) ? indirect : env(N,7))*.18);
    if(hasIndirect && rayMix.y<=0)
        ambient+=base*(1-metal)*indirect*.18;
    if(temporal.y==1)
        ambient+=base*(1-metal)*simulatedIrradiance(v.p,N)*11.7*rayMix.z;
    // The clear top film covers a rough pigmented substrate. Its directional
    // reflectance stays low on the matte PVC; metal retains its full Fresnel term.
    if(diffuser) {
        // Milky covers scatter incident light over a broad lobe. A single bright
        // emitter in the narrow reflection quadrature would read as a lit diode.
        float3 diffuseProbe=env(N,7);
        float3 spill=max(ambient-base*(.018+.18*diffuseProbe),0.);
        ambient=base*(.15+.18*diffuseProbe)+spill/(1.+spill*22.);
        spec=env(R,6);
    }
    float3 reflected=spec*lerp(F,.022+.11*F,coat)*(1-.22*rough);
    float specOcc=calibratedCamera()
        ? lerp(.32,1.,ao)
        : saturate(pow(saturate(nv+ao),exp2(-16.*rough-1.))-1.+ao);
    // Retain the broad environment tail outside the planar footprint.
    float3 c=ambient*lerp(.32,1.,ao)+reflected*(court ? .44 : 1.)*(calibratedCamera() ? lerp(.32,1.,ao) : lerp(.24,1.,specOcc));
    // A single projected shadow map approximates the coverage of the lamp bank.
    // Match its integrated key energy to the area-sampled hardware path.
    float keyEnergy=temporal.y<2 ? 1.025 : 1.;
    c+=direct(N,V,keyDir,base,metal,rough,float3(.90,.97,1.10)*lerp(.10,5.8,key)*shadow*keyEnergy);
    float3 rim=normalize(float3(.64,.32,-.71));
    float rimOcc=calibratedCamera() ? 1. : (lerp(.20,1.,shadow)*lerp(.25,1.,ao));
    c+=direct(N,V,rim,base,metal,max(calibratedCamera() ? .32 : .36,rough),float3(.68,.85,1.12)*(.25+.7*key)*rimOcc);
    // Integrate broad, camera-independent broadcast softboxes using the closest
    // direction on their angular disks. Finite emitter size bounds peak radiance.
    const float3 bank[2]={float3(.44,.35,.83),float3(-.79,.48,-.38)};
    float bankOcc=calibratedCamera() ? 1. : (lerp(.15,1.,shadow)*specOcc);
    float bankWrap=calibratedCamera() ? .22 : .08;
    float bankGain=calibratedCamera() ? .70 : .52;
    [unroll] for(int b=0;b<2;b++) {
        float3 L=normalize(bank[b]);
        float3 closest=normalize(L+clamp(length(R-L),0,.34)*safeUnit(R-L,N));
        float spread=saturate(1-length(closest-R)*.58);
        c+=F*lerp(1,.35,coat)*pow(spread,4)*saturate(bankWrap+dot(N,L))*(1-rough)*(1-rough)*bankGain*bankOcc*(b==0?float3(.94,1.0,1.08):float3(.63,.72,.9));
    }
    if (integratedGpu) {
        // Approximate the broad bank by a diffuse fill, retaining the specular key and rim lights.
        float3 fill=normalize(float3(-v.p.x*.32,8.83-v.p.y,-v.p.z*.52));
        float flux=1.38-.52*saturate(dot(v.p.xz*v.p.xz,float2(.0045,.010)));
        c+=base*(1-metal)*.3056*flux*saturate(dot(N,fill))*lerp(calibratedCamera() ? .6 : lerp(.16,.36,ao),1.,shadow);
    } else {
        float2 lampOrigin = (arenaBounds.z < -0.5) ? floor(now.eye.xz / 6.0) * 6.0 : float2(0.0, 0.0);
        float lampShadowFloor=calibratedCamera() ? .6 : lerp(.16,.36,ao);
        [unroll] for(int x=-2;x<=2;x++) [unroll] for(int j=-1;j<=1;j++) {
            float3 delta=float3(lampOrigin.x+6*x,8.83,lampOrigin.y+6*j)-v.p;
            float d2=max(dot(delta,delta),1); float3 L=delta*rsqrt(d2);
            c+=direct(N,V,L,base,metal,rough,18./d2*saturate(L.y)*lerp(lampShadowFloor,1.,shadow));
        }
    }
    c+=coat*direct(N,V,keyDir,.04,0,.18,shadow*1.2);
    if (arenaBounds.z > 0.5) {
        float3 chamber=abs(float3(abs(v.p.x)-13.08,v.p.y-.719,abs(v.p.z)-6.71));
        float lampWeight=saturate(1.-max(max(chamber.x*1.55,chamber.y*1.45),chamber.z*3.3));
        c+=base*float3(2.8,2.67,2.5)*lampWeight*deviceLights[v.p.x<0 ? 1 : 0].w;
    }
    // Spill fades beyond the playing area; practical fixtures and LEDs keep
    // their own luminance. Preserve luminous saturated fringes around the core.
    // The open studio keeps the virtual lamp bank and a broad cool backlight.
    if(optics.w<.5) {
        float wrap=saturate(.5+.5*dot(N,normalize(float3(-.6,.36,.7))));
        c+=base*(1.-metal)*float3(.24,.27,.31)*wrap*ao;
    }
    if (court) {
        // The mirror and primary projections coincide exactly on the receiver.
        // Integrate a wider lobe for saturated lamps and track occluders touching
        // the deck through the mirror's area-averaged alpha channel.
        uint width, height;
        CourtReflection.GetDimensions(width,height);
        float lod=log2(max(1.,height*.034*rough*rough));
        float4 image=CourtReflection.SampleLevel(CourtReflection_sampler,uv,lod);
        float3 halo=CourtReflection.SampleLevel(CourtReflection_sampler,uv,lod+1.55).rgb;
        float fresnel=.038+.165*pow(1.-saturate(dot(N,V)),5.);
        float3 response=lerp(image.rgb,halo,.22*rough);
        c*=1.-.18*saturate(image.a);
        c+=fresnel*(1.-.22*rough)*response;
    }
    float3 glow=surface.emissive.rgb;
    float peak=max(glow.r,max(glow.g,glow.b));
    float3 shaded=100*(c*lerp(.16,1.,key)*inspection.y+glow+cameraFx.y*max(peak-8.,0.));
    if (arenaBounds.z < -0.5) {
        float fogDist = length(v.p.xz - now.eye.xz);
        float fogFactor = smoothstep(32.0, 94.0, fogDist);
        float3 horizonCol = float3(10.5, 13.0, 17.0);
        shaded = lerp(shaded, horizonCol, fogFactor);
    }
    return float4(shaded,1);
}
