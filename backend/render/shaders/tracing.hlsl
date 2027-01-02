#include "props.hlsli"

RaytracingAccelerationStructure World;
struct SurfaceHit { float3 n; uint material; };
struct Material { float4 baseMetal, emission, animation; };
StructuredBuffer<SurfaceHit> Surfaces;
StructuredBuffer<Material> Palette;
StructuredBuffer<ArmorEmitter> Emitters;
StructuredBuffer<uint2> LightCells;
Texture2D<float4> Normals;
Texture2D<float4> Albedo;
Texture2D<float4> Glow;
Texture2D<float> DepthZ;
Texture2D<float4> Environment;
Texture2D<float4> FieldPaint, ArmorMask;
SamplerState SkySampler;
RWTexture2D<float2> Result;
RWTexture2D<float4> Specular, Diffuse;
float3 studio(float3 dir,float rough) {
    // Match the angular GGX footprint used by the forward pass for this 1K probe.
    float lod=log2(1.0 + (512.0/3.141593)*rough*rough);
    return filteredProbe(Environment,SkySampler,dir,lod);
}
uint hash(uint v) { v ^= v >> 16; v *= 0x7feb352du; v ^= v >> 15; v *= 0x846ca68bu; return v^(v>>16); }
float random(inout uint state) { state=hash(state+0x9e3779b9u); return (state>>8)*(1./16777216.); }
RayDesc ray(float3 p,float3 direction,float distance) {
    RayDesc r; r.Origin=p; r.Direction=direction; r.TMin=.0006; r.TMax=distance; return r;
}
uint rayInstanceMask() {
    uint m = uint(dynamicLightMeta.y);
    return m != 0u ? m : 255u;
}
float blockedDistance(RayDesc r) {
    RayQuery<RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH | RAY_FLAG_FORCE_OPAQUE> q;
    q.TraceRayInline(World,0,rayInstanceMask(),r); while(q.Proceed()) {}
    return q.CommittedStatus()==COMMITTED_TRIANGLE_HIT ? q.CommittedRayT() : r.TMax;
}

float3 ledIrradiance(float3 p,float3 n,bool localBounce,bool twoSamples,inout uint seed);
float3 incident(RayDesc r,float rough,bool diffuseBounce,inout uint seed) {
    RayQuery<RAY_FLAG_FORCE_OPAQUE> q; q.TraceRayInline(World,0,rayInstanceMask(),r); while(q.Proceed()) {}
    float3 probe = studio(r.Direction,rough);
    if(q.CommittedStatus()!=COMMITTED_TRIANGLE_HIT) return probe;
    uint rawId=q.CommittedInstanceID();
    uint surfBase=(rawId & 0x3FFFFu) << 6u;
    uint robotIndex=rawId >> 18u;
    SurfaceHit hit=Surfaces[surfBase+q.CommittedPrimitiveIndex()];
    Material m=Palette[hit.material]; float3 p=r.Origin+r.Direction*q.CommittedRayT();
    float3x4 o2w=q.CommittedObjectToWorld3x4();
    float3 n=safeUnit(float3(dot(o2w[0].xyz,hit.n),dot(o2w[1].xyz,hit.n),dot(o2w[2].xyz,hit.n)),float3(0,1,0));
    bool backFace=dot(n,r.Direction)>0;
    if(backFace) n=-n;
    float3 key=float3(0,1,0);
    // Nearby LEDs are integrated by area. Avoid counting a second, noisy
    // emissive hit in the same footprint when tracing the diffuse hemisphere.
    float3 local=q.CommittedObjectRayOrigin()+q.CommittedObjectRayDirection()*q.CommittedRayT();
    float4 anim=m.animation;
    if (printedDeck(anim)) {
        float2 uv = p.xz * m.emission.xy + m.emission.zw;
        float cone = rough * rough * q.CommittedRayT();
        uint w, h;
        FieldPaint.GetDimensions(w, h);
        float lod = clamp(log2(1. + cone * m.emission.x * float(w)), 0., 5.);
        m.baseMetal.rgb = applyFieldPaint(m.baseMetal.rgb, FieldPaint.SampleLevel(SkySampler, uv, lod).rgb);
    }
    float3 emission=surfaceEmission(m.emission,anim,local,robotIndex,0.,saturate(dot(n,-r.Direction)));
    if (backFace && frontLamp(anim.y)) emission=0.;
    if (armorScreen(anim.y)) {
        // The shared CAD face has planar UVs. Derive them from its material
        // origin rather than adding texture coordinates to every BLAS hit.
        float3 right = safeUnit(cross(float3(0,1,0), hit.n), float3(1,0,0));
        float3 delta = local - m.emission.xyz;
        float2 st = .5 + float2(dot(delta,right) / .115, -dot(delta,cross(hit.n,right)) / .100);
        float2 uv = armorUv(st, screenTile(anim.y, robotIndex));
        float lod = min(9., log2(1. + rough * rough * q.CommittedRayT() * (512. / .100)));
        emission *= diffuseBounce ? 0. : ArmorMask.SampleLevel(SkySampler, uv, lod).r;
    }
    m.baseMetal.rgb=diffuserColor(m.baseMetal.rgb,anim.y,emission);
    if(m.emission.a>30. && all(abs(p.xz-arenaCenter.xy)<2.)) {
        float side = m.emission.r > m.emission.b ? -1. : 1.;
        emission *= step(0.,-side*(r.Direction.x+r.Direction.z));
    }
    if(diffuseBounce && m.emission.a>=14.) emission*=smoothstep(1.,1.5,q.CommittedRayT());
    float3 radiance=m.baseMetal.rgb*(1-m.baseMetal.a)*(.10+1.35*saturate(dot(n,key)));
    if(diffuseBounce && q.CommittedRayT()<2.5)
        radiance+=m.baseMetal.rgb*(1.-m.baseMetal.a)*ledIrradiance(p+.001*n,n,false,false,seed)*7.;
    radiance+=studio(reflect(r.Direction,n),.45)*lerp(.04,m.baseMetal.rgb,m.baseMetal.a);
    // Studio fill reflected by the far venue, continuous through the maximum trace distance.
    float distance = q.CommittedRayT();
    // The venue probe represents the luminous banks around the distant stands.
    // Nearby geometry retains its radiance and contact occlusion.
    // At the secondary hit, approximate unresolved rough-lobe radiance with
    // the filtered hall environment. Keep nearby occluders and emissive hits.
    float farField = diffuseBounce ? smoothstep(4.,12.,distance) : smoothstep(.8,12.,distance);
    float footprint = diffuseBounce ? 0. : saturate(rough * rough * distance * 2.5);
    // A narrow LED cannot fill the footprint of a rough specular ray. Keep the
    // near-field area-light integral and fade unresolved specular impulses.
    if (!diffuseBounce) {
        float cone = rough * rough * distance;
        const float emitterRadius = .06;
        emission *= rcp(1. + cone * cone / (emitterRadius * emitterRadius));
        if (anim.y == 19. || anim.y == 20.) {
            // Integrate the narrow LI01 strip or auxiliary diffuser.
            float halfWidth = anim.y == 19. ? .010 : .002;
            emission *= halfWidth * rsqrt(halfWidth * halfWidth + cone * cone);
        }
    }
    return emission + lerp(radiance,probe,max(farField,footprint));
}
float evalLedVisibility(ArmorEmitter e, float3 p, float3 n, bool localBounce) {
    float3 d=e.position-p;
    float d2=dot(d,d);
    float distance=sqrt(max(d2,1e-8));
    float3 L=d/distance;
    float limit=max(.001,distance-.002);
    float occult=blockedDistance(ray(p,L,limit));
    float visible=smoothstep(limit-.008,limit,occult);
    float housingDepth=limit-occult;
    float coupled=1.-smoothstep(.003,.023,housingDepth);
    return max(visible,coupled*(localBounce ? .60 : .30));
}
float evalDynLightVisibility(float3 lp, float3 p, float3 n) {
    float3 d=lp-p;
    float d2=dot(d,d);
    float dist=sqrt(max(d2,1e-8));
    float3 L=d/dist;
    float limit=max(.001,dist-.002);
    float occult=blockedDistance(ray(p,L,limit));
    float vis=smoothstep(limit-.008,limit,occult);
    // Tight mechanical gaps must occlude even for upward-facing panels.
    // Restore the broad penumbra only on distant horizontal receivers.
    float broad=1.-.85*smoothstep(.02,.10,limit-occult);
    float floorWeight=smoothstep(.84,.98,n.y)*smoothstep(0.,.18,L.y)*smoothstep(.17,.41,dist);
    return lerp(vis,broad,floorWeight);
}
float3 ledIrradiance(float3 p,float3 n,bool localBounce,bool twoSamples,inout uint seed) {
    int2 cell=int2(floor((p.xz-arenaCenter.xy)-float2(-20.,-12.)));
    float3 totalLight=0;
    if(!any(cell<0) && cell.x<40 && cell.y<24) {
        uint2 region=LightCells[cell.y*40+cell.x];
        if(region.y>0) {
            uint activeCount=0;
            uint detIdx0=0, detIdx1=0;
            float3 detC0=0, detC1=0;
            uint r0Idx=0, r1Idx=0;
            float3 r0C=0, r1C=0;
            float r0W=0, r1W=0, wSum=0;

            [loop] for(uint i=region.x;i<region.x+region.y;i++) {
                ArmorEmitter e=Emitters[i];
                float3 d=e.position-p; float d2=dot(d,d);
                if(d2>2.25 || d2<.0001) continue;
                float invDist=rsqrt(d2); float3 L=d*invDist;
                float hemisphere=dot(e.outward,e.outward)>.5 ? saturate(dot(e.outward,-L)) : 1.;
                float cosine=hemisphere*saturate(dot(n,L));
                if(cosine<=0) continue;
                float atten=(e.area*cosine/(3.14159*d2+e.area))*(1.-smoothstep(1.,2.25,d2));
                float3 radiance=e.radiance;
                float w=max(radiance.r,max(radiance.g,radiance.b))*atten;
                if(w<5e-5) continue;
                float3 contrib=radiance*atten;
                ++activeCount;
                if(activeCount==1) { detIdx0=i; detC0=contrib; }
                else if(activeCount==2) { detIdx1=i; detC1=contrib; }
                wSum+=w;
                if(random(seed)*wSum<w) { r0Idx=i; r0C=contrib; r0W=w; }
                if(twoSamples && random(seed)*wSum<w) { r1Idx=i; r1C=contrib; r1W=w; }
            }
            if(activeCount==1) totalLight+=evalLedVisibility(Emitters[detIdx0],p,n,localBounce)*detC0;
            else if(activeCount==2) {
                totalLight+=evalLedVisibility(Emitters[detIdx0],p,n,localBounce)*detC0
                          + evalLedVisibility(Emitters[detIdx1],p,n,localBounce)*detC1;
            } else if(activeCount>2) {
                float3 est0=r0W>0 ? evalLedVisibility(Emitters[r0Idx],p,n,localBounce)*r0C*(wSum/r0W) : 0;
                if(!twoSamples) totalLight+=est0;
                else {
                    float3 est1=r1W>0 ? evalLedVisibility(Emitters[r1Idx],p,n,localBounce)*r1C*(wSum/r1W) : 0;
                    totalLight+=.5*(est0+est1);
                }
            }
        }
    }
    // Moving armor plates and rear strips use RIS reservoir resampling (capped at 1-2 shadow rays/pixel).
    uint dynCount=min(uint(dynamicLightMeta.x),448u);
    if(dynCount>0u) {
        uint dynActive=0;
        uint dDet0=0, dDet1=0;
        float3 dDetC0=0, dDetC1=0;
        uint dr0=0, dr1=0;
        float3 dr0C=0, dr1C=0;
        float dr0W=0, dr1W=0, dWSum=0;
        [loop] for(uint k=0;k<dynCount;++k) {
            float4 lp=dynamicLightPos[k];
            float3 d=lp.xyz-p; float d2=dot(d,d);
            if(d2>2.25 || d2<.0001) continue;
            float invDist=rsqrt(d2); float3 L=d*invDist;
            float cosine=saturate(dot(n,L));
            if(cosine<=0) continue;
            float atten=(lp.w*cosine/(3.14159*d2+lp.w))*(1.-smoothstep(1.,2.25,d2));
            float3 radiance=robotIrradiance(dynamicLightDir[k],L,d2,lp.w);
            float w=max(radiance.r,max(radiance.g,radiance.b))*atten;
            if(w<5e-5) continue;
            float3 contrib=radiance*atten;
            ++dynActive;
            if(dynActive==1) { dDet0=k; dDetC0=contrib; }
            else if(dynActive==2) { dDet1=k; dDetC1=contrib; }
            dWSum+=w;
            if(random(seed)*dWSum<w) { dr0=k; dr0C=contrib; dr0W=w; }
            if(twoSamples && random(seed)*dWSum<w) { dr1=k; dr1C=contrib; dr1W=w; }
        }
        if(dynActive==1) {
            totalLight+=evalDynLightVisibility(dynamicLightPos[dDet0].xyz,p,n)*dDetC0;
        } else if(dynActive==2) {
            totalLight+=evalDynLightVisibility(dynamicLightPos[dDet0].xyz,p,n)*dDetC0
                      + evalDynLightVisibility(dynamicLightPos[dDet1].xyz,p,n)*dDetC1;
        } else if(dynActive>2) {
            float3 est0=dr0W>0 ? evalDynLightVisibility(dynamicLightPos[dr0].xyz,p,n)*dr0C*(dWSum/dr0W) : 0;
            if(!twoSamples) totalLight+=est0;
            else {
                float3 est1=dr1W>0 ? evalDynLightVisibility(dynamicLightPos[dr1].xyz,p,n)*dr1C*(dWSum/dr1W) : 0;
                totalLight+=.5*(est0+est1);
            }
        }
    }
    return totalLight;
}
float2 sequence2(uint i,uint count,float2 rotation) {
    return frac(float2((i+.5)/count,reversebits(i)*2.3283064365e-10)+rotation);
}
float3 hemisphere(float3 n,float2 u) {
    float3 t=normalize(cross(abs(n.y)<.95?float3(0,1,0):float3(1,0,0),n));
    float sn,cs; sincos(6.2831853*u.y,sn,cs);
    return sqrt(u.x)*(cs*t+sn*cross(n,t))+sqrt(1-u.x)*n;
}
[numthreads(8,8,1)] void TraceCS(uint3 id:SV_DispatchThreadID) {
    uint w,h; Result.GetDimensions(w,h); if(id.x>=w||id.y>=h)return;
    uint2 px=id.xy;
    uint gW,gH; DepthZ.GetDimensions(gW,gH);
    uint2 gpx=(gW==w && gH==h) ? px : clamp(uint2(floor((float2(px)+.5)/float2(w,h)*float2(gW,gH))), uint2(0,0), uint2(gW-1,gH-1));
    float z=DepthZ[gpx];
    float surface = Glow[gpx].w;
    if(z<=0 || (surface < 0. && surface > -1.)) { Result[px]=1; Specular[px]=0; Diffuse[px]=0; return; }
    // Reconstruct ray from the exact G-Buffer sample center to prevent grazing-angle self-shadowing when rtSize != gbufSize.
    float2 gUv=(float2(gpx)+.5)/float2(gW,gH);
    float2 xy=(gUv*float2(2,-2)+float2(-1,1))/lens.xy;
    float3 d=now.forward.xyz+now.right.xyz*xy.x+now.up.xyz*xy.y;
    float4 nr=Normals[gpx]; float3 n=normalize(nr.xyz); if(dot(n,d)>0)n=-n;
    float3 p=now.eye.xyz+z*d+n*.001;
    float3 lamp=float3(p.x,8.805,p.z);
    if (nr.w < max(.78, rayCount.w)) {
        // Match the two derivatives in the raster quad at the primary hit,
        // even when tracing at reduced resolution. Clamp odd-sized borders.
        uint2 last=uint2(gW-1,gH-1);
        float3 nx=Normals[min(gpx ^ uint2(1,0),last)].xyz;
        float3 ny=Normals[min(gpx ^ uint2(0,1),last)].xyz;
        if (dot(nx,d)>0) nx=-nx;
        if (dot(ny,d)>0) ny=-ny;
        nr.w=filteredRoughness(nr.w,nx-n,ny-n);
    }
    uint seed=hash(px.x+w*px.y); float2 scramble=frac(float2(random(seed),random(seed))+temporal.x*float2(.7548777,.5698403));
    uint ledSeed=hash(seed ^ (uint(temporal.x)*1664525u + 1013904223u));
    uint samples=max(1u,uint(rayCount.x)), occlusion=uint(rayCount.y); float vis=0,ao=0;
    for(uint i=0;i<samples;i++) {
        float2 u=sequence2(i,samples,scramble)-.5;
        float3 l=lamp+float3(u.x*1.18,0,u.y*.41)-p;
        float dist=max(length(l)-.004,.001);
        vis+=blockedDistance(ray(p,normalize(l),dist))>=dist;
    }
    float3 gi=0;
    uint hemiRays=max(occlusion, rayMix.y>0 ? 1u : 0u);
    for(uint j=0;j<hemiRays;j++) {
        float3 dir=hemisphere(n,sequence2(j,hemiRays,scramble.yx));
        if(occlusion>0) ao+=smoothstep(0,.28,blockedDistance(ray(p,dir,.28)));
        if(rayMix.y>0) gi+=incident(ray(p,dir,45),.85,true,ledSeed);
    }
    float3 mirror=reflect(normalize(d),n);
    float metal=Albedo[gpx].a;
    // Symmetric quadrature on the reflected lobe, independent of frame number.
    float3 side=normalize(cross(abs(mirror.y)<.95?float3(0,1,0):float3(1,0,0),mirror));
    float3 tangent = cross(mirror,side);
    // Rough dielectric surfaces spread reflected directions across a wider lobe.
    float spread = nr.w * nr.w * lerp(1.35,1.65,metal);
    float3 reflected = 0;
    const float2 offsets[4] = {float2(.78,.21),float2(-.78,-.21),float2(-.21,.78),float2(.21,-.78)};
    // A broad matte dielectric lobe cannot be resolved by four point samples.
    // Use the prefiltered environment for that lobe to avoid discrete LED copies.
    float matte=smoothstep(.55,.78,nr.w)*(1-smoothstep(.05,.25,metal));
    // The primary PVC lobe is resolved once from the planar pass. Keep AO, GI
    // and area-light spill, including the shadow rays for the latter.
    if (renderClockSec.z > .5 && n.y > .96 && surface == 2.) matte=1.;
    uint rays=uint(rayCount.z);
    if(matte<.999 && nr.w<=rayCount.w && rays>0) {
        for (uint k=0;k<rays;k++) {
            float3 direction=normalize(mirror + (rays==1 ? 0. : spread)*(side*offsets[k].x + tangent*offsets[k].y));
            reflected += incident(ray(p,direction,70),nr.w,false,ledSeed);
        }
    } else matte=1;
    // The broad dielectric lobe cannot resolve a small LED with four fixed
    // reflection rays. Integrate the visible armor emitters over their area
    // instead of producing four distinct copies on the floor.
    float3 ledLight=0;
    if(rayMix.z>0 && (rayMix.y>0 || matte>.001)) ledLight=ledIrradiance(p,n,rayMix.y>0,true,ledSeed);
    float visOut=vis/samples;
    float aoOut=occlusion>0 ? ao/occlusion : 1.;
    // Distant studio probe has no local cavity occlusion; attenuate the fallback
    // lobe by traced shadow and AO so recessed dark vents/grilles never glow white
    // when roughness exceeds the reflection cutoff (e.g. balanced RT).
    float studioOcc=aoOut*lerp(.22,1.,visOut);
    Result[px]=float2(visOut,aoOut);
    Specular[px]=float4(lerp(reflected/max(1u,rays),studio(mirror,nr.w)*studioOcc,matte),1);
    Diffuse[px]=float4(ledLight*lerp(22.,65.,matte)*rayMix.z+(hemiRays>0 ? gi*rayMix.y/hemiRays : 0.),1);
}
