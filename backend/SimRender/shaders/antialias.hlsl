#include "frame.hlsli"

Texture2D Mapped, SmaaEdges, SmaaBlend;

float3 srgbToLinear(float3 c) {
    c=saturate(finiteColor(c));
    return lerp(c/12.92,pow((c+.055)/1.055,2.4),step(.04045,c));
}
float3 linearToSrgb(float3 c) {
    c=saturate(finiteColor(c));
    return lerp(12.92*c,1.055*pow(max(c,0.),1./2.4)-.055,step(.0031308,c));
}

// ---------------- Standard 3-Pass SMAA (Subpixel Morphological Antialiasing) ----------------
float3 loadMappedClamped(int2 p, int2 maxPx) {
    return saturate(finiteColor(Mapped.Load(int3(clamp(p,int2(0,0),maxPx),0)).rgb));
}
float colorContrast(float3 a, float3 b) {
    float3 d=abs(a-b);
    return max(d.r,max(d.g,d.b));
}
float2 loadEdgeClamped(int2 p, int2 maxPx) {
    if(any(p<0) || any(p>maxPx)) return float2(0,0);
    return SmaaEdges.Load(int3(p,0)).rg;
}
float2 integrateLinear(float h0, float h1) {
    if(h0>=0. && h1>=0.) return float2(.5*(h0+h1), 0.);
    if(h0<=0. && h1<=0.) return float2(0., -.5*(h0+h1));
    float a0=abs(h0), a1=abs(h1);
    float t=a0/max(a0+a1,1e-6);
    return h0>0. ? float2(.5*a0*t, .5*a1*(1.-t)) : float2(.5*a1*(1.-t), .5*a0*t);
}
float2 smaaArea(float d1, float d2, float yL, float yR) {
    if(abs(yL)<1e-4 && abs(yR)<1e-4) return float2(0.,0.);
    float S=d1+d2+1.;
    if(yL*yR>0.) {
        float halfS=.5*S;
        float2 total=0.;
        if(d1<halfS) {
            float a=d1, b=min(d1+1.,halfS);
            total+=integrateLinear(yL*(1.-a/halfS), yL*(1.-b/halfS))*(b-a);
        }
        if(d1+1.>halfS) {
            float a=max(d1,halfS), b=d1+1.;
            total+=integrateLinear(yR*((a-halfS)/halfS), yR*((b-halfS)/halfS))*(b-a);
        }
        return total;
    }
    return integrateLinear(lerp(yL,yR,d1/S), lerp(yL,yR,(d1+1.)/S));
}

// Pass 1: Color Edge Detection with Dark-Adaptive Threshold & Local Contrast Adaptation
// -> RG8_UNORM (r=left vertical edge, g=top horizontal edge)
float4 SmaaEdgePS(Screen s):SV_Target {
    uint w,h; Mapped.GetDimensions(w,h);
    int2 maxPx=int2(w-1,h-1), px=clamp(int2(s.pos.xy),int2(0,0),maxPx);
    float3 C=loadMappedClamped(px,maxPx);
    float3 CL=loadMappedClamped(px+int2(-1,0),maxPx);
    float3 CT=loadMappedClamped(px+int2(0,-1),maxPx);
    float dL=colorContrast(C,CL), dT=colorContrast(C,CT);
    bool calibrated = renderClockSec.y == 2.;
    float kThreshold = calibrated ? .065 : lerp(.036, .052, saturate(luma(C) * 3.));
    if(max(dL,dT)<kThreshold) return float4(0,0,0,0);
    float dR=colorContrast(C,loadMappedClamped(px+int2(1,0),maxPx));
    float dB=colorContrast(C,loadMappedClamped(px+int2(0,1),maxPx));
    float dL2=colorContrast(CL,loadMappedClamped(px+int2(-2,0),maxPx));
    float dT2=colorContrast(CT,loadMappedClamped(px+int2(0,-2),maxPx));
    float adapt=.5*max(max(max(dL,dT),max(dR,dB)),max(dL2,dT2));
    float2 edges=float2(dL>=kThreshold && dL>=adapt ? 1. : 0.,
                        dT>=kThreshold && dT>=adapt ? 1. : 0.);
    return float4(edges,0,0);
}

// Multi-pixel diagonal staircase search along stepDir in {(-1,+1),(+1,-1),(-1,-1),(+1,+1)}.
// Returns float2(steps, endPattern) where endPattern > 0 indicates a clean diagonal termination.
float2 smaaDiagSearch(int2 px, int2 stepDir, int vOffsetX, int2 maxPx, int maxSteps) {
    int steps = 0;
    float endCross = 0.;
    [loop] for (int k = 1; k <= maxSteps; ++k) {
        int2 q = px + stepDir * k;
        float eH = loadEdgeClamped(q, maxPx).g;
        float eV = loadEdgeClamped(q + int2(vOffsetX, 0), maxPx).r;
        if (eH > .5 && eV > .5) {
            steps = k;
        } else {
            if (eH > .5 || eV > .5) endCross = .5;
            break;
        }
    }
    return float2(float(steps), endCross);
}

float2 smaaDiagWeightsH(int2 px, int2 maxPx, int maxDiagSteps) {
    bool leftCorner = loadEdgeClamped(px, maxPx).r > .5;
    bool rightCorner = loadEdgeClamped(px + int2(1, 0), maxPx).r > .5;
    float2 best = 0.;
    if (leftCorner) {
        // '/' diagonal: top-left vs bottom-right, stepping (+1,-1) and (-1,+1)
        float2 upR = smaaDiagSearch(px, int2(1, -1), 0, maxPx, maxDiagSteps);
        float2 dnL = smaaDiagSearch(px, int2(-1, 1), 0, maxPx, maxDiagSteps);
        float span = upR.x + dnL.x;
        if (span >= 1.5) {
            float yL = -.5 * (dnL.y > 0. ? 1. : .75);
            float yR =  .5 * (upR.y > 0. ? 1. : .75);
            best = max(best, smaaArea(dnL.x, upR.x, yL, yR));
        }
    }
    if (rightCorner) {
        // '\' diagonal: bottom-left vs top-right, stepping (-1,-1) and (+1,+1)
        float2 upL = smaaDiagSearch(px, int2(-1, -1), 1, maxPx, maxDiagSteps);
        float2 dnR = smaaDiagSearch(px, int2(1, 1), 1, maxPx, maxDiagSteps);
        float span = upL.x + dnR.x;
        if (span >= 1.5) {
            float yL =  .5 * (upL.y > 0. ? 1. : .75);
            float yR = -.5 * (dnR.y > 0. ? 1. : .75);
            best = max(best, smaaArea(upL.x, dnR.x, yL, yR));
        }
    }
    return best;
}

float2 smaaDiagWeightsV(int2 px, int2 maxPx, int maxDiagSteps) {
    bool topCorner = loadEdgeClamped(px, maxPx).g > .5;
    bool botCorner = loadEdgeClamped(px + int2(0, 1), maxPx).g > .5;
    float2 best = 0.;
    if (topCorner) {
        // '/' diagonal along left border of px
        float2 upR = smaaDiagSearch(px, int2(1, -1), 0, maxPx, maxDiagSteps);
        float2 dnL = smaaDiagSearch(px, int2(-1, 1), 0, maxPx, maxDiagSteps);
        float span = upR.x + dnL.x;
        if (span >= 1.5) {
            float xU =  .5 * (upR.y > 0. ? 1. : .75);
            float xD = -.5 * (dnL.y > 0. ? 1. : .75);
            best = max(best, smaaArea(upR.x, dnL.x, xU, xD));
        }
    }
    if (botCorner) {
        // '\' diagonal along left border of px (corner at bottom)
        float2 upL = smaaDiagSearch(px + int2(-1, 1), int2(-1, -1), 1, maxPx, maxDiagSteps);
        float2 dnR = smaaDiagSearch(px + int2(-1, 1), int2(1, 1), 1, maxPx, maxDiagSteps);
        float span = upL.x + dnR.x;
        if (span >= 1.5) {
            float xU = -.5 * (upL.y > 0. ? 1. : .75);
            float xD =  .5 * (dnR.y > 0. ? 1. : .75);
            best = max(best, smaaArea(upL.x, dnR.x, xU, xD));
        }
    }
    return best;
}

// Pass 2: Exact Analytic Blending Weight Calculation -> RGBA8_UNORM (r=top, g=bottom-of-above, b=left, a=right-of-left)
float4 SmaaWeightPS(Screen s):SV_Target {
    uint w,h; SmaaEdges.GetDimensions(w,h);
    int2 maxPx=int2(w-1,h-1), px=clamp(int2(s.pos.xy),int2(0,0),maxPx);
    float2 e=SmaaEdges.Load(int3(px,0)).rg;
    if(e.r<.5 && e.g<.5) return float4(0,0,0,0);
    float4 weights=0.;
    // Search beyond the old 20-pixel boundary on shallow edges. Keep the
    // calibrated sensor kernel and avoid long waves on integrated devices.
    bool calibrated=renderClockSec.y==2.;
    int kMaxSteps=calibrated ? 20 : (integratedGpu ? 32 : 48);
    int kMaxDiagSteps=integratedGpu ? 8 : 12;

    // Horizontal edge at top of px (between y-1 and y)
    if(e.g>.5) {
        float2 diagArea = calibrated ? float2(0., 0.) : smaaDiagWeightsH(px, maxPx, kMaxDiagSteps);
        if (diagArea.x + diagArea.y > 1e-4) {
            weights.r = diagArea.y;
            weights.g = diagArea.x;
        } else {
            int dLeft=0;
            [loop] for(int k=0;k<kMaxSteps;++k) {
                int cx=px.x-dLeft;
                if(loadEdgeClamped(int2(cx,px.y),maxPx).r>.5 || loadEdgeClamped(int2(cx,px.y-1),maxPx).r>.5) break;
                if(loadEdgeClamped(int2(cx-1,px.y),maxPx).g<.5) break;
                ++dLeft;
            }
            int dRight=0;
            [loop] for(int j=0;j<kMaxSteps;++j) {
                int cx=px.x+dRight;
                if(loadEdgeClamped(int2(cx+1,px.y),maxPx).r>.5 || loadEdgeClamped(int2(cx+1,px.y-1),maxPx).r>.5) break;
                if(loadEdgeClamped(int2(cx+1,px.y),maxPx).g<.5) break;
                ++dRight;
            }
            int xL=px.x-dLeft, xR=px.x+dRight;
            bool cLUp=loadEdgeClamped(int2(xL,px.y-1),maxPx).r>.5;
            bool cLDn=loadEdgeClamped(int2(xL,px.y),maxPx).r>.5;
            bool cRUp=loadEdgeClamped(int2(xR+1,px.y-1),maxPx).r>.5;
            bool cRDn=loadEdgeClamped(int2(xR+1,px.y),maxPx).r>.5;
            float yL=(cLUp ? .5 : 0.)-(cLDn ? .5 : 0.);
            float yR=(cRUp ? .5 : 0.)-(cRDn ? .5 : 0.);
            // Corner preservation: keep crisp 90-degree corners sharp
            if(dLeft==0 && ((cLUp && loadEdgeClamped(int2(xL,px.y-2),maxPx).r>.5) || (cLDn && loadEdgeClamped(int2(xL,px.y+1),maxPx).r>.5))) yL*=.25;
            if(dRight==0 && ((cRUp && loadEdgeClamped(int2(xR+1,px.y-2),maxPx).r>.5) || (cRDn && loadEdgeClamped(int2(xR+1,px.y+1),maxPx).r>.5))) yR*=.25;
            float2 area=smaaArea(float(dLeft),float(dRight),yL,yR);
            if(!calibrated && dLeft+dRight<=1 && yL*yR<0.) {
                int dy=yL>0. ? -1 : 1;
                float l=loadEdgeClamped(px+int2(-1,dy),maxPx).g;
                float r=loadEdgeClamped(px+int2(1,-dy),maxPx).g;
                area*=1.+.65*l*r;
            }
            weights.r=area.y; // negArea -> px blends with top neighbor (y-1)
            weights.g=area.x; // posArea -> (y-1) reads this as its bottom blend weight
        }
    }

    // Vertical edge at left of px (between x-1 and x)
    if(e.r>.5) {
        float2 diagArea = calibrated ? float2(0., 0.) : smaaDiagWeightsV(px, maxPx, kMaxDiagSteps);
        if (diagArea.x + diagArea.y > 1e-4) {
            weights.b = diagArea.y;
            weights.a = diagArea.x;
        } else {
            int dUp=0;
            [loop] for(int k=0;k<kMaxSteps;++k) {
                int cy=px.y-dUp;
                if(loadEdgeClamped(int2(px.x,cy),maxPx).g>.5 || loadEdgeClamped(int2(px.x-1,cy),maxPx).g>.5) break;
                if(loadEdgeClamped(int2(px.x,cy-1),maxPx).r<.5) break;
                ++dUp;
            }
            int dDn=0;
            [loop] for(int j=0;j<kMaxSteps;++j) {
                int cy=px.y+dDn;
                if(loadEdgeClamped(int2(px.x,cy+1),maxPx).g>.5 || loadEdgeClamped(int2(px.x-1,cy+1),maxPx).g>.5) break;
                if(loadEdgeClamped(int2(px.x,cy+1),maxPx).r<.5) break;
                ++dDn;
            }
            int yT=px.y-dUp, yB=px.y+dDn;
            bool cULt=loadEdgeClamped(int2(px.x-1,yT),maxPx).g>.5;
            bool cURt=loadEdgeClamped(int2(px.x,yT),maxPx).g>.5;
            bool cDLt=loadEdgeClamped(int2(px.x-1,yB+1),maxPx).g>.5;
            bool cDRt=loadEdgeClamped(int2(px.x,yB+1),maxPx).g>.5;
            float xU=(cULt ? .5 : 0.)-(cURt ? .5 : 0.);
            float xD=(cDLt ? .5 : 0.)-(cDRt ? .5 : 0.);
            if(dUp==0 && ((cULt && loadEdgeClamped(int2(px.x-2,yT),maxPx).g>.5) || (cURt && loadEdgeClamped(int2(px.x+1,yT),maxPx).g>.5))) xU*=.25;
            if(dDn==0 && ((cDLt && loadEdgeClamped(int2(px.x-2,yB+1),maxPx).g>.5) || (cDRt && loadEdgeClamped(int2(px.x+1,yB+1),maxPx).g>.5))) xD*=.25;
            float2 area=smaaArea(float(dUp),float(dDn),xU,xD);
            if(!calibrated && dUp+dDn<=1 && xU*xD<0.) {
                int dx=xU>0. ? -1 : 1;
                float t=loadEdgeClamped(px+int2(dx,-1),maxPx).r;
                float b=loadEdgeClamped(px+int2(-dx,1),maxPx).r;
                area*=1.+.65*t*b;
            }
            weights.b=area.y; // negArea -> px blends with left neighbor (x-1)
            weights.a=area.x; // posArea -> (x-1) reads this as its right blend weight
        }
    }
    return saturate(weights);
}

// Pass 3: Neighborhood Blending in linear post-tonemap space (zero blur on non-edge pixels)
float4 SmaaBlendPS(Screen s):SV_Target {
    uint w,h; Mapped.GetDimensions(w,h);
    int2 maxPx=int2(w-1,h-1), px=clamp(int2(s.pos.xy),int2(0,0),maxPx);
    float4 curW=SmaaBlend.Load(int3(px,0));
    float wTop=curW.r;
    float wLeft=curW.b;
    float wBottom=(px.y<maxPx.y) ? SmaaBlend.Load(int3(px+int2(0,1),0)).g : 0.;
    float wRight=(px.x<maxPx.x) ? SmaaBlend.Load(int3(px+int2(1,0),0)).a : 0.;
    float3 centerSrgb=loadMappedClamped(px,maxPx);
    if(wTop+wBottom+wLeft+wRight<1e-4) return float4(centerSrgb,1);

    float3 c0=srgbToLinear(centerSrgb);
    float3 blended=c0;
    if(max(wLeft,wRight)>max(wTop,wBottom)) {
        float sum=wLeft+wRight;
        float3 cL=lerp(c0,srgbToLinear(loadMappedClamped(px+int2(-1,0),maxPx)),wLeft);
        float3 cR=lerp(c0,srgbToLinear(loadMappedClamped(px+int2(1,0),maxPx)),wRight);
        blended=(cL*wLeft+cR*wRight)/max(sum,1e-5);
    } else {
        float sum=wTop+wBottom;
        float3 cT=lerp(c0,srgbToLinear(loadMappedClamped(px+int2(0,-1),maxPx)),wTop);
        float3 cB=lerp(c0,srgbToLinear(loadMappedClamped(px+int2(0,1),maxPx)),wBottom);
        blended=(cT*wTop+cB*wBottom)/max(sum,1e-5);
    }
    // Full 0.85 SMAA blend weight for non-calibrated viewports (retains 0.48 for calibrated Hikvision).
    float strength = renderClockSec.y == 2. ? .48 : .85;
    return float4(linearToSrgb(lerp(c0, blended, strength)),1);
}
