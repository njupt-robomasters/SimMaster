#include "frame.hlsli"

Screen FullVS(uint id:SV_VertexID){ Screen o; o.uv=float2((id<<1)&2,id&2); o.pos=float4(o.uv*float2(2,-2)+float2(-1,1),0,1); return o; }
Texture2D DisplayImage;
SamplerState DisplayImage_sampler;
float4 DisplayPS(Screen i):SV_Target {
    uint width,height;
    DisplayImage.GetDimensions(width,height);
    float2 dims=float2(width,height);
    float2 footprint=float2(ddx(i.uv.x),ddy(i.uv.y))*dims;
    if(all(abs(footprint-1.)<.001)) return float4(DisplayImage.Load(int3(i.pos.xy,0)).rgb,1);
    if(all(footprint>=.999)) return float4(DisplayImage.SampleLevel(DisplayImage_sampler,i.uv,0).rgb,1);
    // Reconstruct across the four enclosing texels and their eight axial neighbours.
    float2 at=i.uv*dims-.5;
    int2 origin=int2(floor(at));
    float2 fraction=frac(at);
    const int2 taps[12]={int2(0,0),int2(1,0),int2(0,1),int2(1,1),
        int2(0,-1),int2(1,-1),int2(-1,0),int2(-1,1),int2(2,0),int2(2,1),int2(0,2),int2(1,2)};
    float3 colors[12]; float y[12];
    [unroll] for(int k=0;k<12;k++) {
        colors[k]=DisplayImage.Load(int3(clamp(origin+taps[k],0,int2(width,height)-1),0)).rgb;
        y[k]=luma(colors[k]);
    }
    float2 gradient=float2(y[1]+y[3]-y[0]-y[2]+.5*(y[8]+y[9]-y[6]-y[7]),
                            y[2]+y[3]-y[0]-y[1]+.5*(y[10]+y[11]-y[4]-y[5]));
    float strength=saturate(length(gradient)*3.);
    float2 normal=gradient*rsqrt(max(dot(gradient,gradient),1.e-6));
    float3 lo=min(min(colors[0],colors[1]),min(colors[2],colors[3]));
    float3 hi=max(max(colors[0],colors[1]),max(colors[2],colors[3]));
    float3 sum=0; float weights=0;
    [unroll] for(int j=0;j<12;j++) {
        float2 delta=taps[j]-fraction;
        float across=dot(delta,normal);
        float d2=dot(delta,delta)*(1.-.42*strength)+strength*across*across*.95;
        float w=saturate(1.-d2*.34);
        w=w*w*(1.-d2*.98);
        sum+=colors[j]*w; weights+=w;
    }
    float3 sharpened=sum/max(.001,weights);
    return float4(clamp(sharpened,lo,hi),1);
}

// Pure HLSL spatial upscaling + contrast-adaptive sharpening (FSR 1.0 EASU + RCAS).
// Zero temporal jitter; strictly bounded to local 2x2 neighborhood to prevent ringing/zebra artifacts.
float easuLuma(float3 c) { return .5*c.g+.25*(c.r+c.b); }
void easuDirAccum(inout float2 dir, inout float len, float w, float a, float b, float c, float d, float e) {
    float dc=d-b;
    float lenX=max(abs(d-c),abs(c-b));
    lenX=saturate(abs(dc)/max(lenX,1e-5));
    lenX*=lenX;
    dir.x+=dc*w;
    float dcY=e-a;
    float lenY=max(abs(e-c),abs(c-a));
    lenY=saturate(abs(dcY)/max(lenY,1e-5));
    lenY*=lenY;
    dir.y+=dcY*w;
    len+=(lenX+lenY)*w;
}
void easuTap(inout float3 aC, inout float aW, float2 off, float2 dir, float2 len2, float lob, float clp, float3 c) {
    float2 v=float2(off.x*dir.x+off.y*dir.y, -off.x*dir.y+off.y*dir.x)*len2;
    float d2=min(dot(v,v),clp);
    float wB=.4*d2-1.;
    float wA=lob*d2-1.;
    wB*=wB;
    wA*=wA;
    wB=(25./16.)*wB-(9./16.);
    float w=wB*wA;
    aC+=c*w;
    aW+=w;
}
float4 EasuPS(Screen i):SV_Target {
    uint srcW, srcH;
    DisplayImage.GetDimensions(srcW, srcH);
    int2 maxSrc=int2(int(srcW)-1,int(srcH)-1);
    float2 pp=i.uv*float2(srcW,srcH)-.5;
    int2 fp=int2(floor(pp));
    float2 f=pp-float2(fp);
    // 12-tap cross stencil:
    //     b c
    //   e f g h
    //   i j k l
    //     n o
    float3 cb=DisplayImage.Load(int3(clamp(fp+int2( 0,-1),0,maxSrc),0)).rgb;
    float3 cc=DisplayImage.Load(int3(clamp(fp+int2( 1,-1),0,maxSrc),0)).rgb;
    float3 ce=DisplayImage.Load(int3(clamp(fp+int2(-1, 0),0,maxSrc),0)).rgb;
    float3 cf=DisplayImage.Load(int3(clamp(fp+int2( 0, 0),0,maxSrc),0)).rgb;
    float3 cg=DisplayImage.Load(int3(clamp(fp+int2( 1, 0),0,maxSrc),0)).rgb;
    float3 ch=DisplayImage.Load(int3(clamp(fp+int2( 2, 0),0,maxSrc),0)).rgb;
    float3 ci=DisplayImage.Load(int3(clamp(fp+int2(-1, 1),0,maxSrc),0)).rgb;
    float3 cj=DisplayImage.Load(int3(clamp(fp+int2( 0, 1),0,maxSrc),0)).rgb;
    float3 ck=DisplayImage.Load(int3(clamp(fp+int2( 1, 1),0,maxSrc),0)).rgb;
    float3 cl=DisplayImage.Load(int3(clamp(fp+int2( 2, 1),0,maxSrc),0)).rgb;
    float3 cn=DisplayImage.Load(int3(clamp(fp+int2( 0, 2),0,maxSrc),0)).rgb;
    float3 co=DisplayImage.Load(int3(clamp(fp+int2( 1, 2),0,maxSrc),0)).rgb;

    float lb=easuLuma(cb), lc=easuLuma(cc), le=easuLuma(ce), lf=easuLuma(cf);
    float lg=easuLuma(cg), lh=easuLuma(ch), li=easuLuma(ci), lj=easuLuma(cj);
    float lk=easuLuma(ck), ll=easuLuma(cl), ln=easuLuma(cn), lo=easuLuma(co);

    float2 dir=0.; float len=0.;
    easuDirAccum(dir,len,(1.-f.x)*(1.-f.y),lb,le,lf,lg,lj);
    easuDirAccum(dir,len,     f.x *(1.-f.y),lc,lf,lg,lh,lk);
    easuDirAccum(dir,len,(1.-f.x)*     f.y ,lf,li,lj,lk,ln);
    easuDirAccum(dir,len,     f.x *    f.y ,lg,lj,lk,ll,lo);

    float dirR=dot(dir,dir);
    bool zro=dirR<(1./32768.);
    dir=zro ? float2(1.,0.) : (dir*rsqrt(dirR));
    len=zro ? 0. : saturate(len*.5);
    len*=len;

    float stretch=1./max(abs(dir.x),abs(dir.y));
    float2 len2=float2(1.+(stretch-1.)*len, 1.-.5*len);
    float lob=.5+(.21-.5)*len;
    float clp=1./lob;

    float3 aC=0.; float aW=0.;
    easuTap(aC,aW,float2( 0,-1)-f,dir,len2,lob,clp,cb);
    easuTap(aC,aW,float2( 1,-1)-f,dir,len2,lob,clp,cc);
    easuTap(aC,aW,float2(-1, 0)-f,dir,len2,lob,clp,ce);
    easuTap(aC,aW,float2( 0, 0)-f,dir,len2,lob,clp,cf);
    easuTap(aC,aW,float2( 1, 0)-f,dir,len2,lob,clp,cg);
    easuTap(aC,aW,float2( 2, 0)-f,dir,len2,lob,clp,ch);
    easuTap(aC,aW,float2(-1, 1)-f,dir,len2,lob,clp,ci);
    easuTap(aC,aW,float2( 0, 1)-f,dir,len2,lob,clp,cj);
    easuTap(aC,aW,float2( 1, 1)-f,dir,len2,lob,clp,ck);
    easuTap(aC,aW,float2( 2, 1)-f,dir,len2,lob,clp,cl);
    easuTap(aC,aW,float2( 0, 2)-f,dir,len2,lob,clp,cn);
    easuTap(aC,aW,float2( 1, 2)-f,dir,len2,lob,clp,co);

    float3 min4=min(min(cf,cg),min(cj,ck));
    float3 max4=max(max(cf,cg),max(cj,ck));
    return float4(clamp(aC/max(aW,1e-5),min4,max4),1.);
}

float4 RcasPS(Screen i):SV_Target {
    uint tw, th;
    DisplayImage.GetDimensions(tw, th);
    int2 maxPx=int2(int(tw)-1,int(th)-1);
    int2 px=clamp(int2(i.pos.xy),0,maxPx);
    float3 e=DisplayImage.Load(int3(px,0)).rgb;
    float3 b=DisplayImage.Load(int3(clamp(px+int2( 0,-1),0,maxPx),0)).rgb;
    float3 d=DisplayImage.Load(int3(clamp(px+int2(-1, 0),0,maxPx),0)).rgb;
    float3 f=DisplayImage.Load(int3(clamp(px+int2( 1, 0),0,maxPx),0)).rgb;
    float3 h=DisplayImage.Load(int3(clamp(px+int2( 0, 1),0,maxPx),0)).rgb;

    float bL=easuLuma(b), dL=easuLuma(d), eL=easuLuma(e), fL=easuLuma(f), hL=easuLuma(h);
    float nz=.25*(bL+dL+fL+hL)-eL;
    float rangeL=max(max(max(bL,dL),max(fL,hL)),eL)-min(min(min(bL,dL),min(fL,hL)),eL);
    nz=saturate(abs(nz)/max(rangeL,1e-4));
    nz=1.-.5*nz;

    float3 mn4=min(min(b,d),min(f,h));
    float3 mx4=max(max(b,d),max(f,h));
    float3 hitMin=min(mn4,e)/max(4.*mx4,1e-5);
    float3 hitMax=(1.-max(mx4,e))/min(4.*mn4-4.,-1e-5);
    float3 lobe3=max(-hitMin,hitMax);
    // Gentle adaptive sharpening (~0.72) restores 1080p->2K crispness while dampening
    // high-contrast SMAA-smoothed edges (rangeL > 0.55) to prevent white/black step halos.
    float highContrastDamp = lerp(1., .42, smoothstep(.55, .85, rangeL));
    float lobe=clamp(max(lobe3.r,max(lobe3.g,lobe3.b)),-.1875,0.)*.72*nz*highContrastDamp;
    float3 outColor=(lobe*(b+d+f+h)+e)/(4.*lobe+1.);
    float3 clampLo=min(mn4,e), clampHi=max(mx4,e);
    outColor=clamp(outColor, clampLo-.02, clampHi+.02);
    return float4(saturate(outColor),1.);
}
Texture2DMS<float4,RESOLVE_COUNT> LitSamples;
float4 ResolvePS(Screen s):SV_Target {
    float3 compressed=0; float weights=0;
    float exposure=max(optics.x,0.)*(calibratedCamera() ? 1. : 2.12);
    [unroll] for(int i=0;i<RESOLVE_COUNT;i++) {
        float3 c=LitSamples.Load(int2(s.pos.xy),i).rgb;
        if (!all(isfinite(c))) continue;
        c=clamp(c,0.,60000.);
        float energy=max(luma(c), max(c.r, max(c.g, c.b))*.55);
        float w=rcp(1.+energy*exposure);
        compressed+=c*w;
        weights+=w;
    }
    return float4(compressed/max(weights,1.e-8),1);
}
// Center-weighted log meter. Bound the influence of clipped LEDs and the dark seating.
Texture2D Meter;
float meterGain() {
    float gain=Meter.Load(int3(0,0,0)).r;
    return isfinite(gain) ? clamp(gain,.86,1.26) : 1.;
}
float4 MeterPS(Screen s):SV_Target {
    if(cameraFx.z<.5) return 1;
    float logSum=0, weights=0;
    for(int y=0;y<12;y++) for(int x=0;x<20;x++) {
        float2 uv=(float2(x,y)+.5)/float2(20,12);
        float weight=1.-1.8*dot(uv-.5,uv-.5);
        float3 color=finiteColor(Hdr.SampleLevel(Hdr_sampler,uv,0).rgb)*optics.x;
        logSum+=weight*log2(clamp(dot(color,float3(.2126,.7152,.0722)),.012,.45));
        weights+=weight;
    }
    float gain=clamp(exp2(.22*(log2(.065)-logSum/weights)),.86,1.26);
    return float4(isfinite(gain) ? gain : 1.,0,0,1);
}
float4 BloomPS(Screen s):SV_Target {
    if(renderClockSec.y != 2.) {
        // Four bilinear samples integrate the full 4x4 footprint. Threshold
        // each pair of rows before reduction to keep subpixel emitters stable.
        float3 total=0;
        float threshold=cameraFx.x, knee=max(.001,.45*threshold);
        float exposure=optics.x*meterGain();
        [unroll] for(int y=-1;y<=1;y+=2) [unroll] for(int x=-1;x<=1;x+=2) {
            float3 c=finiteColor(Hdr.SampleLevel(Hdr_sampler,s.uv+float2(x,y)*lens.zw,0).rgb)*exposure;
            float peak=max(c.r,max(c.g,c.b));
            float soft=clamp(peak-threshold+knee,0.,2.*knee);
            float energy=max(soft*soft/(4.*knee),peak-threshold);
            total+=c*(min(energy,16.)/max(.001,peak));
        }
        return float4(total*.25,1.);
    }
    // Retain the calibrated industrial preset's optical response.
    float3 sum=0; for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
        float3 c=finiteColor(Hdr.SampleLevel(Hdr_sampler,s.uv+float2(x,y)*lens.zw*2,0).rgb)*optics.x*meterGain();
        float l=max(max(c.r,c.g),c.b); sum+=c*max(l-cameraFx.x,0)/max(l,.001);
    } return float4(sum/9,1);
}
float4 BloomReducePS(Screen s):SV_Target {
    uint w,h;
    Hdr.GetDimensions(w,h);
    float2 d=1./float2(w,h);
    float3 value=Hdr.SampleLevel(Hdr_sampler,s.uv,0).rgb*4.;
    [unroll] for(int y=-1;y<=1;y+=2) [unroll] for(int x=-1;x<=1;x+=2)
        value+=Hdr.SampleLevel(Hdr_sampler,s.uv+float2(x,y)*d,0).rgb;
    return float4(value*.125,1.);
}
float3 tent(float2 uv) {
    uint w,h;
    Bloom.GetDimensions(w,h);
    float2 d=1./float2(w,h);
    float3 total=0;
    [unroll] for(int y=-1;y<=1;y++) [unroll] for(int x=-1;x<=1;x++)
        total+=Bloom.SampleLevel(Bloom_sampler,uv+float2(x,y)*d,0).rgb*((2-abs(x))*(2-abs(y)));
    return total/16.;
}
float4 BloomTentPS(Screen s):SV_Target {
    float3 nearLight=Hdr.Load(int3(s.pos.xy,0)).rgb;
    return float4(lerp(nearLight,tent(s.uv),.68),1.);
}

// AgX: compress the primaries before the logarithmic transform, apply the
// toe and shoulder about 18% grey, then return to the display primaries.
// The two smooth power curves share a 2.4 contrast tangent at middle grey.
float3 agx(float3 linearRgb) {
    const float3x3 inset=float3x3(.84248,.07843,.07922,
                                 .04233,.87847,.07917,
                                 .04238,.07843,.87914);
    const float3x3 outset=float3x3(1.19688,-.09802,-.09903,
                                  -.05290,1.15190,-.09896,
                                  -.05297,-.09804,1.15107);
    float3 stops=clamp(log2(max(mul(inset,linearRgb),1e-6)),-12.47393,4.02607);
    float3 delta=(stops-log2(.18))*(2.4/16.5);
    float3 side=step(0.,delta);
    float3 limit=.4+.2*side;
    float3 power=2.1+.72*side;
    float3 sigmoid=.4+delta*pow(1.+pow(abs(delta)/limit,power),-1./power);
    float3 mapped=saturate(mul(outset,sigmoid));
    // Keep the hue of saturated LEDs as the bright channels roll off.
    // Use the same shoulder for all channels, so the red and blue signals
    // remain distinguishable even with the local white core enabled.
    float peak=max(linearRgb.r,max(linearRgb.g,linearRgb.b));
    float3 chroma=linearRgb/max(peak,.0001);
    float purity=1.-min(chroma.r,min(chroma.g,chroma.b));
    float emitter=smoothstep(.75,3.,peak)*smoothstep(.48,.94,purity);
    float3 corrected=pow(mapped,2.2);
    return lerp(corrected,chroma,emitter*.80);
}

float4 DebugPS(Screen s):SV_Target {
    uint gw,gh; Albedo.GetDimensions(gw,gh);
    int3 pixel=int3(clamp(int2(floor(s.uv*float2(gw,gh))),int2(0,0),int2(gw-1,gh-1)),0);
    float3 c=0; int view=(int)settings.y;
    if(view==2)c=display(Albedo.Load(pixel).rgb);
    else if(view==3)c=Normals.Load(pixel).rgb*.5+.5;
    else if(view==4){
        float rough=Normals.Load(pixel).a, metal=Albedo.Load(pixel).a;
        c=lerp(float3(.09,.68,.95),float3(1.,.52,.12),metal)*(.23+.77*rough);
    } else if(view==5){
        float z=DepthZ.Load(pixel).x;
        float t=saturate(log2(1+z)/log2(46.));
        c=z>0 ? lerp(float3(1.,.84,.44),float3(.035,.07,.18),t)+float3(0,.28,.34)*sin(3.14159*t) : 0;
    }
    else if(view==6)c=float3(.5+Velocity.Load(pixel).xy*50.,.5);
    return float4(c,1);
}
float axisLine(float2 pixel,float3 origin,float3 endPoint) {
    float4 startClip=project(origin,now), endClip=project(endPoint,now);
    if(min(startClip.w,endClip.w)<clipPlanes.x) return 0;
    float2 start=(startClip.xy/startClip.w*float2(.5,-.5)+.5)/lens.zw;
    float2 delta=(endClip.xy/endClip.w*float2(.5,-.5)+.5)/lens.zw-start;
    float along=saturate(dot(pixel-start,delta)/max(dot(delta,delta),.01));
    return 1-smoothstep(1.,2.5,length(pixel-start-along*delta));
}
float4 OutputPS(Screen s):SV_Target {
    int3 pixel=int3(s.pos.xy,0);
    if(inspection.x>=2) {
        float3 result=Hdr.Load(pixel).rgb;
        if(inspection.x==6) {
            float3 pivot=float3(0,inspection.z,0);
            result=lerp(result,float3(1,.1,.17),axisLine(s.pos.xy,pivot,pivot+float3(.46,0,0)));
            result=lerp(result,float3(.05,.25,1),axisLine(s.pos.xy,pivot,pivot+float3(0,0,.46)));
            result=lerp(result,float3(.12,1,.38),axisLine(s.pos.xy,float3(0,-.1,0),float3(0,1.6,0)));
        }
        return float4(result,1);
    }
    float3 c=finiteColor(Hdr.Load(pixel).rgb)*optics.x*meterGain();
    float3 b=0;
    if(optics.y>0 && renderClockSec.y!=2.) {
        b=tent(s.uv)*1.38;
    } else if(optics.y>0) {
        const int radius = integratedGpu ? 1 : 2;
        const float spacing = integratedGpu ? 6.67 : 5.;
        [unroll] for(int y=-radius;y<=radius;y++) [unroll] for(int x=-radius;x<=radius;x++) {
            float weight = integratedGpu ? 1./9. : (3-abs(x))*(3-abs(y))/81.;
            b+=Bloom.SampleLevel(Bloom_sampler,s.uv+float2(x,y)*lens.zw*spacing,0).rgb*weight;
        }
    }
    c+=finiteColor(b)*optics.y;
    c*=float3(1.+colorGrade.x,1.-colorGrade.w,1.-colorGrade.x);
    if (renderClockSec.y < 2. && settings.y==1.) {
        // Match the primary meter to the AgX middle-grey exposure.
        c=agx(max(c-.0008,0.)*2.12);
        c=pow(saturate(c),1./max(optics.z,.65));
        c=lerp(luma(c).xxx,c,colorGrade.z*1.025);
        c=display(saturate(finiteColor((c-.10)*colorGrade.y+.10)));
    } else {
        c=pow(saturate(aces(max(c-.0015,0.))),1./max(optics.z,.65));
        c=lerp(luma(c).xxx,c,colorGrade.z);
        c=display(saturate(finiteColor((c-.18)*colorGrade.y+.18)));
    }
    if(settings.y==7 && temporal.y>=2) {
        float splitDist=abs(s.pos.x-.5/lens.z);
        if(splitDist<2.2) c=lerp(float3(.04,.07,.10),float3(.32,.92,1.),step(splitDist,1.1));
    }
    return float4(c,1);
}

// Draw the studio first, so its analytic floor never enters the scene depth or acceleration structures.
float4 StudioFloorPS(Screen s):SV_Target {
    if(inspection.x>0) return float4(inspection.x==1 ? float3(21,20,18) : float3(.28,.28,.28),1);
    float3 ray=viewRay(s.uv);
    if(arenaBounds.z < -0.5) {
        // Infinite lab_flat studio backdrop: seamlessly blends distant grid floor into dark industrial sky
        float skyMix=smoothstep(-0.02, 0.24, ray.y);
        float3 horizonCol=float3(10.5, 13.0, 17.0);
        float3 zenithCol=float3(4.2, 5.6, 8.2);
        float3 c=lerp(horizonCol, zenithCol, skyMix);
        return float4(settings.x==1?display(c*.004):c,1);
    }
    float t=(arenaBounds.w-now.eye.y)/min(-.0001,ray.y);
    float2 p=now.eye.xz+ray.xz*t;
    float distanceToEdge=length(max(abs(p)-arenaBounds.xy,0));
    float floorMask=smoothstep(0.,.14,-ray.y)*step(0.,t);
    float contact=1.-.52*exp(-distanceToEdge*3.6)-.22*exp(-distanceToEdge*.7);
    float3 c=float3(13.8,14.2,14.8)*lerp(.57,contact,(1.-smoothstep(3.,48.,distanceToEdge))*floorMask);
    return float4(settings.x==1?display(c*.004):c,1);
}
