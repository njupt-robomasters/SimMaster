// Shared linear-light material and camera response for HLSL and Metal.
// Top-left origin, [1,3,4] / [7,base,outpost], one-based tile.
float2 armorUv(float2 uv, float tile) {
    uint index = uint(max(tile, 1.f)) - 1u;
    return (saturate(uv) + float2(float(index % 3u), float(index / 3u))) / float2(3.f, 2.f);
}
// Native HDR uses a 30 ms reference. Author lamp output at the same 16 ms
// reference as the Web ISP, then integrate the camera shutter exactly once.
float lampOutput(float peak) { return peak * (30.f / 16.f); }
float3 armorRadiance(uint team) {
    return lampOutput(6.8f) * (team == 0u ? float3(1.f,.012f,.003f) : float3(.006f,.085f,1.f));
}

// Multiplexed signs and displays stay behind the active markers in sensor images.
float3 venueEmission(float3 light, bool industrial) {
    if (!industrial) return light;
    float peak = max(light.r,max(light.g,light.b));
    float white = min(light.r,min(light.g,light.b));
    // The native 30 ms reference and ACES curve give ~42/28 sRGB at 1 ms.
    float ceiling = white > peak * .9f ? 1.06f : .68f;
    return light * min(.4f,ceiling/max(.001f,peak));
}

float3 towerTeam(uint team) {
    return team == 0u ? float3(1.f,.006f,.002f) : float3(.008f,.055f,1.f);
}

// Project the original STEP diffuser in its rest frame, before shield and
// crown motion. See towerOptics.ts for the corresponding Web UVs.
float3 guideRadiance(uint role, float3 p, float2 centerXZ) {
    float y = role == 5u ? 1.24087f : 1.33638f;
    float gz = role == 5u ? -(p.z - centerXZ.y) : p.z;
    float radius = length(float2(gz/.0285f,(p.y-y)/.0276f));
    float inner = 1.f - smoothstep(.4f,.92f,radius);
    return lampOutput(5.6f) * float3(4.f+128.f*inner,255.f,28.f+118.f*inner) / 255.f;
}
float3 towerRadiance(uint role, uint team, float3 p, float level, float opening, float face, float pixelY, float2 centerXZ) {
    if (level <= 0.f) return float3(0.f,0.f,0.f);
    if (role == 4u || role == 15u) return lampOutput(3.6f)*towerTeam(team);
    if (role == 5u || role == 6u) return guideRadiance(role,p,centerXZ);
    bool core = role == 3u;
    float2 span = core ? float2(.7096f,.299f) : role == 2u ? float2(.614f,.416f) : float2(.441f,.581f);
    float h = saturate((p.y-span.x)/span.y);
    float aa = .75f*pixelY/span.y;
    float lit = 1.f-smoothstep(level-max(.018f,aa),level+max(.012f,aa),h);
    float bleed = (core ? .18f : .08f)*exp2(-(core ? 28.f : 40.f)*max(0.f,h-level));
    float fill = saturate(lit+bleed);
    if (core) {
        float3 edge = team == 0u ? float3(1.f,.06f,.01f) : float3(.015f,.18f,1.f);
        float3 hot = team == 0u ? float3(1.f,.78f,.2f) : float3(.34f,.92f,1.f);
        float center = smoothstep(.38f,.98f,face) * smoothstep(.01f,.10f,h) * (1.f-smoothstep(.81f,1.f,h));
        return (edge+(hot-edge)*center)*lampOutput(6.8f)*fill*smoothstep(0.f,.10f,opening);
    }
    float lx = -(p.x - centerXZ.x);
    float lz = -(p.z - centerXZ.y);
    float x = abs(lx)-(lx > 0.f ? 11.611f : 11.6126f);
    float shield = x > 0.f ? lz : .8660254f*x+.5f*abs(lz)+.0216f;
    float lateral = role == 16u ? (p.x > .08f ? p.z : p.x)/.020f : shield/.0117f;
    float stripe = 1.f-smoothstep(.08f,.58f,abs(lateral));
    float3 edge = team == 0u ? float3(1.f,.036f,.003f) : float3(.0045f,.053f,1.f);
    float3 hot = team == 0u ? float3(1.f,.36f,.075f) : float3(.09f,.53f,1.f);
    return (edge+(hot-edge)*stripe)*lampOutput(5.4f)*fill;
}

float4 crystalWall(uint team, float y, float level, float opening, float face) {
    float h = saturate((y-.7096f)/.299f);
    float lit = level>0.f ? 1.f-smoothstep(level-.015f,level+.025f,h) : 0.f;
    float fringe = level>0.f ? exp2(-5.5f*max(0.f,h-level)) : 0.f;
    float ends = level>0.f ? .22f*exp2(-16.f*h)+(level>.94f ? .18f*exp2(-16.f*(1.f-h)) : 0.f) : 0.f;
    float gain = smoothstep(0.f,.14f,opening);
    float scatter = saturate((.58f*lit+.30f*fringe+ends)*gain)*(.28f+.92f*face*face);
    float3 glow = towerTeam(team)*lampOutput(3.4f)*scatter*gain;
    float alpha = clamp(.24f+.28f*lit+.12f*fringe+.22f*ends,.22f,.72f);
    return float4(glow,alpha*(gain>0.f && level>0.f ? .45f : .20f));
}

float3 columnSpill(float3 p, float3 n, float3 base, uint team, float fill, float opening, float2 centerXZ) {
    float3 delta = float3(centerXZ.x + (team == 0u ? -11.611f : 11.611f), .7096f+.1495f*fill, centerXZ.y)-p;
    float d2 = max(dot(delta,delta),.0001f);
    float weight = saturate(1.f-d2*d2/.0081f);
    float cosine = saturate(dot(n,delta)*rsqrt(d2));
    return towerTeam(team)*base*lampOutput(.16f)*fill*smoothstep(.06f,.36f,opening)
           *cosine*weight*weight/(3.141593f*d2);
}

// The physical half-ring has two apex neighbours for the zero-degree target.
float3 coreLights(uint stage, uint role, uint slot, uint target, uint current, float seconds, float3 color) {
    if (role == 7u) {
        if (stage == 6u || stage == 7u) {
            bool goal = target == 18u ? slot == 17u || slot == 19u : slot == target;
            bool actual = current == 18u ? slot == 17u || slot == 19u : slot == current;
            if (goal) return stage == 7u ? float3(.01558f,1.f,.34096f) : color;
            return stage == 6u && actual ? float3(1.f,1.f,1.f) : float3(0.f,0.f,0.f);
        }
        if (stage == 1u) {
            float pos = slot > 18u ? float(slot - 1u) : float(slot);
            float tail = seconds * .6f - pos / 36.f;
            return float3(1.f,1.f,1.f) * (1.f - smoothstep(.025f,.24f,tail-floor(tail)));
        }
        color = float3(1.f,1.f,1.f);
    }
    float hz = 0.f;
    if (stage == 8u) hz = 3.f;
    else if (stage >= 2u && stage <= 5u) {
        if (role == 7u) hz = 1.f;
        else if (stage != 5u) hz = stage == 4u || (stage == 3u && role == 9u) ? 3.f : 1.f;
    }
    float cycle = seconds * hz;
    return cycle - floor(cycle) < .5f ? color : float3(0.f,0.f,0.f);
}

float3 safeUnit(float3 v,float3 fallback) {
    float l=dot(v,v);
    return l>1e-14 ? v*rsqrt(max(l,1e-14)) : fallback;
}

float filteredRoughness(float roughness, float3 dx, float3 dy) {
    float variance = max(dot(dx, dx), dot(dy, dy));
    float alpha = roughness * roughness;
    return sqrt(sqrt(saturate(alpha * alpha + min(.65, .35 * variance))));
}

float3 direct(float3 N,float3 V,float3 L,float3 albedo,float metal,float rough,float3 flux){
    float nl=dot(N,L);
    if(nl<=0.) return float3(0,0,0);
    float3 H=safeUnit(V+L,N); float nv=max(dot(N,V),.001),nh=saturate(dot(N,H)),vh=saturate(dot(V,H));
    float a=rough*rough, a2=a*a, dh=nh*nh*(a2-1)+1;
    float D=a2/max(3.141593*dh*dh,.00001);
    float vis=.5/max(nl*sqrt(nv*nv*(1-a2)+a2)+nv*sqrt(nl*nl*(1-a2)+a2),.0001);
    float3 F0=(.04 + (albedo - .04) * metal), F=F0+(1-F0)*pow(1-vh,5);
    return ((1-F)*(1-metal)*albedo*.31831+D*vis*F)*flux*nl;
}

// Broad fill includes the dark dielectric reflection of the surrounding hall.
// At the 1 ms industrial shutter this term falls below the sensor's black level.
float3 venueFill(float3 base, float exposure) {
    return float3(.008f,.008f,.009f) + 1.12f * exposure * base;
}

// Authored LED output is independent of the diffuse and overhead illumination.
float3 venueRadiance(float3 n, float3 eye, float3 base, float rough, float metalness,
                     float3 emission, float exposure) {
    float3 key = direct(n, eye, float3(0,1,0), base, metalness, rough, float3(1.8f,1.94f,2.2f));
    float3 rim = direct(n, eye, normalize(float3(.64f,.32f,-.71f)), base, metalness, rough,
                        float3(.36f,.45f,.59f));
    return venueFill(base, exposure) + exposure * (key + rim) + emission;
}

// Apply threshold and soft knee to exposed radiance on both backends.
float bloomWeight(float peak, float threshold) {
    float knee=max(.001,.25*threshold);
    float soft=clamp(peak-threshold+knee,0.,2.*knee);
    float energy=max(soft*soft/(4.*knee),peak-threshold);
    return min(energy,16.)/max(.001,peak);
}

float3 aces(float3 x){return saturate(x*(2.51*x+.03)/(x*(2.43*x+.59)+.14));}

// AgX: compress the primaries before the logarithmic transform, apply the
// toe and shoulder about 18% grey, then return to the display primaries.
// The two smooth power curves share a 2.4 contrast tangent at middle grey.
float3 agx(float3 linearRgb) {
    // Explicit rows keep HLSL and Metal matrix conventions identical.
    float3 inset=float3(dot(linearRgb,float3(.84248,.07843,.07922)),
                        dot(linearRgb,float3(.04233,.87847,.07917)),
                        dot(linearRgb,float3(.04238,.07843,.87914)));
    float3 stops=clamp(log2(max(inset,1e-6)),-12.47393,4.02607);
    float3 delta=(stops-log2(.18))*(2.4/16.5);
    float3 side=step(0.,delta);
    float3 limit=.4+.2*side;
    float3 power=2.1+.72*side;
    float3 sigmoid=.4+delta*pow(1.+pow(abs(delta)/limit,power),-1./power);
    float3 mapped=saturate(float3(dot(sigmoid,float3(1.19688,-.09802,-.09903)),
                                  dot(sigmoid,float3(-.05290,1.15190,-.09896)),
                                  dot(sigmoid,float3(-.05297,-.09804,1.15107))));
    // Keep the hue of saturated LEDs as the bright channels roll off.
    // Use the same shoulder for all channels, so the red and blue signals
    // remain distinguishable even with the local white core enabled.
    float peak=max(linearRgb.r,max(linearRgb.g,linearRgb.b));
    float3 chroma=linearRgb/max(peak,.0001);
    float purity=1.-min(chroma.r,min(chroma.g,chroma.b));
    float emitter=smoothstep(.75,3.,peak)*smoothstep(.48,.94,purity);
    float3 corrected=pow(mapped,2.2);
    return corrected+(chroma-corrected)*(emitter*.80);
}
