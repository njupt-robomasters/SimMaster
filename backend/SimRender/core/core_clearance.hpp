#pragma once
#include "core_ik.hpp"
#include "props.hpp"

namespace clearance {
using namespace core_ik;
inline Point sub(Point a, Point b) { return {a[0]-b[0],a[1]-b[1],a[2]-b[2]}; }
inline double dot(Point a, Point b) { return a[0]*b[0]+a[1]*b[1]+a[2]*b[2]; }
struct Box {
    Point center, radius;
    std::array<Point,3> axis;
    double extent(Point direction) const {
        double result=0;
        for(int i=0;i<3;++i) result+=std::abs(dot(axis[i],direction))*radius[i];
        return result;
    }
    bool overlaps(const Box &other) const {
        const Point difference=sub(center,other.center);
        for(const auto &axes:{axis,other.axis})
            for(auto normal:axes)
                if(std::abs(dot(difference,normal))>extent(normal)+other.extent(normal)+.0005) return false;
        for(auto a:axis) for(auto b:other.axis) {
            Point n{a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]};
            if(std::abs(dot(difference,n))>extent(n)+other.extent(n)+.0005) return false;
        }
        return true;
    }
};
// Outward-rounded rest bounds in the red socket basis, in mm. Blue is a
// half-turn around the common CAD centre. Index follows the kinematic chain.
// Links 1 (upper arm) and 2 (diagonal forearm) use principal-axis OBBs.
constexpr int limits[][6]={
    {-450,720,662,-254,904,864}, {946,-51,-1255,1116,170,-463},
    {588,-153,780,704,-6,1489}, {-49,217,956,69,323,1067},
    {-38,239,1065,72,323,1180}, {70,54,868,272,509,1439},
    {196,228,992,271,335,1063}, {202,237,895,278,326,1016},
    {242,230,881,391,332,996}
};
struct Arm {
    std::array<Box,9> links{};
    std::array<Box,2> forearm{}; // wrist bracket + slim main shaft for link 2 (joint 11/14)
    std::array<Box,5> dial{};    // 3 rotated hex slabs + rear shaft hub + rear collar for link 5
    std::array<Box,2> socket{};  // rear flange + front pin for link 8 (joint 16/17)
};
inline Arm bounds(const Core &c) {
    int t=c.team;
    Arm arm{};
    const double degrees[]={c.turn,c.value[0],c.value[1],c.value[2],c.transfer,c.spin};
    auto applyChain=[&](Box &b,int maxJoint,bool withLift,bool withPitch,bool withRoll) {
        auto turn=[&](Point p,Point axis,double angle) {
            if(!angle) return;
            b.center=rotate(b.center,axis,angle*radians,p);
            for(auto &v:b.axis) v=rotate(v,axis,angle*radians);
        };
        if(withPitch) turn(t ? Point{-.413634,1.019680,.061597} : Point{.409406,1.019680,-.065527},
                           localY[t],-c.value[Core::Pitch]);
        if(withLift) b.center[1]+=c.value[Core::Lift]*.001;
        for(int j=maxJoint;j>=0;--j) {
            auto p=pivots[t][j];
            p[1]+=.14213893; // Same CAD frame as the GLB joint axes.
            turn(p,axes[t][j],degrees[j]+(j==5 && withRoll ? c.value[Core::Roll] : 0));
        }
    };
    for(int i=0;i<9;++i) {
        Box &b=arm.links[i];
        b.axis={localX[t],localY[t],coordinateZ};
        if(i==1) {
            // Principal axes of the upper arm (joint 10/13) in the socket basis.
            constexpr double basis[3][3]={{-.261750,.938813,.223868},
                                          {.963598,.267295,.005725},
                                          {-.054464,.217217,-.974603}};
            for(int k=0;k<3;++k) for(int j=0;j<3;++j)
                b.axis[k][j]=basis[k][0]*localX[t][j]+basis[k][1]*localY[t][j]+basis[k][2]*coordinateZ[j];
        } else if(i==2) {
            // Principal axes of the diagonal forearm (joint 11/14) in the socket basis.
            constexpr double basis[3][3]={{.218872,-.577014,.786861},
                                          {.955127,.291627,-.051824},
                                          {-.199567,.762895,.614950}};
            for(int k=0;k<3;++k) for(int j=0;j<3;++j)
                b.axis[k][j]=basis[k][0]*localX[t][j]+basis[k][1]*localY[t][j]+basis[k][2]*coordinateZ[j];
        }
        if(t) b.center={-.00422823,0,-.00392999};
        for(int k=0;k<3;++k) {
            b.radius[k]=(limits[i][k+3]-limits[i][k])*.0005;
            double mid=(limits[i][k+3]+limits[i][k])*.0005;
            for(int j=0;j<3;++j) b.center[j]+=b.axis[k][j]*mid;
        }
        applyChain(b,std::min(i,5),i>=6,i>=7,i>=6);
    }
    // Tight 2-OBB decomposition of joint 11/14 (wrist bracket + slim main shaft) in basis2.
    // Verified 0 / 1,230,099 uncovered dense samples with >= 1.5 mm strict margin.
    constexpr double basis2[3][3]={{.218872,-.577014,.786861},
                                   {.955127,.291627,-.051824},
                                   {-.199567,.762895,.614950}};
    constexpr int forearmLimits[2][6]={
        {597,-147,778,694,-4,923},
        {586,-155,916,706,-42,1491}
    };
    for(int f=0;f<2;++f) {
        Box &b=arm.forearm[f];
        for(int k=0;k<3;++k) for(int j=0;j<3;++j)
            b.axis[k][j]=basis2[k][0]*localX[t][j]+basis2[k][1]*localY[t][j]+basis2[k][2]*coordinateZ[j];
        b.center=t ? Point{-.00422823,0,-.00392999} : Point{0,0,0};
        for(int k=0;k<3;++k) {
            b.radius[k]=(forearmLimits[f][k+3]-forearmLimits[f][k])*.0005;
            double mid=(forearmLimits[f][k+3]+forearmLimits[f][k])*.0005;
            for(int j=0;j<3;++j) b.center[j]+=b.axis[k][j]*mid;
        }
        applyChain(b,2,false,false,false);
    }
    // Tight 5-OBB decomposition of joint 12/15 (hexagonal dial + rear hub/collar).
    // Verified 100% vertex coverage with >= 1.5 mm conservative margin.
    struct SubSpec {
        double c[3], r[3], ax[3][3];
    };
    constexpr double s3=.8660254037844386;
    constexpr SubSpec dialSpecs[5]={
        {{.20525,.28104,1.153285},{.06775,.2290,.1610},{{1,0,0},{0,1,0},{0,0,1}}},
        {{.20525,.28104,1.153285},{.06775,.2500,.1480},{{1,0,0},{0,.5,s3},{0,-s3,.5}}},
        {{.20525,.28104,1.153285},{.06775,.2500,.1480},{{1,0,0},{0,-.5,s3},{0,-s3,-.5}}},
        {{.10050,.28100,1.150500},{.03150,.0650,.0815},{{1,0,0},{0,1,0},{0,0,1}}},
        {{.14000,.28100,1.153000},{.01200,.0890,.2390},{{1,0,0},{0,1,0},{0,0,1}}},
    };
    for(int d=0;d<5;++d) {
        Box &b=arm.dial[d];
        b.center=t ? Point{-.00422823,0,-.00392999} : Point{0,0,0};
        for(int j=0;j<3;++j) {
            b.center[j]+=dialSpecs[d].c[0]*localX[t][j]+dialSpecs[d].c[1]*localY[t][j]+dialSpecs[d].c[2]*coordinateZ[j];
            b.radius[j]=dialSpecs[d].r[j];
        }
        for(int k=0;k<3;++k) for(int j=0;j<3;++j)
            b.axis[k][j]=dialSpecs[d].ax[k][0]*localX[t][j]+dialSpecs[d].ax[k][1]*localY[t][j]+dialSpecs[d].ax[k][2]*coordinateZ[j];
        applyChain(b,5,false,false,false);
    }
    // Tight 2-OBB T-shape decomposition of joint 16/17 (rear flange + thin front pin).
    // Verified 0 / 27,109 uncovered vertices with >= 1.5 mm strict margin.
    constexpr double socketSpecs[2][6]={
        {.2900,.2810,.9385,.0270,.0520,.0585},  // rear flange u=[263,317], v=[229,333], y=[880,997]
        {.31675,.2810,.9420,.07575,.0200,.0200}, // front pin   u=[241,392.5], v=[261,301], y=[922,962]
    };
    for(int s=0;s<2;++s) {
        Box &b=arm.socket[s];
        b.axis={localX[t],localY[t],coordinateZ};
        b.center=t ? Point{-.00422823,0,-.00392999} : Point{0,0,0};
        for(int j=0;j<3;++j) {
            b.center[j]+=socketSpecs[s][0]*localX[t][j]+socketSpecs[s][1]*localY[t][j]+socketSpecs[s][2]*coordinateZ[j];
            b.radius[j]=socketSpecs[s][j+3];
        }
        applyChain(b,5,true,true,true);
    }
    return arm;
}
// Exact 180-degree symmetric 46-OBB layered conservative hull of node4_assembly_base (Y > 0.298 m):
// - Lower layer (Y <= 0.604 m): outer housing + tilted inner ramp (central well open down to 0.300 m)
// - Upper layers (Y in 0.600..0.750 m in 25 mm slabs): tight straight/diagonal beveled rails & end caps
// Verified 0 / 767,420 uncovered dense triangle samples with >= 3 mm strict margin.
struct BaseBox {
    Box box;
    double yMin, yMax;
};
inline const std::array<BaseBox,46> &baseBoxes() {
    static const std::array<BaseBox,46> boxes=[]() {
        struct Spec { double c[3], r[3], ax[3][3], yMin, yMax; };
        constexpr Spec half[23]={
            {{1.373000,0.000000,0.447000},{0.827000,1.720000,0.157000},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.2900,0.6040},
            {{0.000000,1.345000,0.447000},{0.560000,0.375000,0.157000},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.2900,0.6040},
            {{0.489500,-0.340000,0.447000},{0.066500,0.645000,0.157000},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.2900,0.6040},
            {{0.395469,0.720250,0.447000},{0.272500,0.510000,0.157000},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.2900,0.6040},
            {{0.153719,0.562350,0.398119},{0.148890,0.065137,0.173893},{{0.421214,0.224185,0.878817},{-0.775780,-0.412898,0.477159},{-0.469834,0.882755,0.000000}},0.2362,0.5600},
            {{0.499855,-0.056138,0.612500},{0.056137,0.295092,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.5960,0.6290},
            {{0.350789,0.624121,0.612500},{0.121591,0.454500,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.5960,0.6290},
            {{0.119887,0.893940,0.612500},{0.033529,0.136065,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.5960,0.6290},
            {{0.503154,-0.056163,0.637500},{0.049522,0.295041,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6210,0.6540},
            {{0.347234,0.620798,0.637500},{0.102874,0.450556,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.6210,0.6540},
            {{0.120116,0.903060,0.637500},{0.033575,0.119785,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6210,0.6540},
            {{0.506454,-0.056527,0.662500},{0.042908,0.294646,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6460,0.6790},
            {{0.343408,0.613014,0.662500},{0.086494,0.444216,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.6460,0.6790},
            {{0.120344,0.911640,0.662500},{0.033529,0.100978,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6460,0.6790},
            {{0.509852,-0.056170,0.687500},{0.036194,0.294971,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6710,0.7040},
            {{0.340821,0.607872,0.687500},{0.067777,0.439479,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.6710,0.7040},
            {{0.120449,0.921187,0.687500},{0.033359,0.081205,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6710,0.7040},
            {{0.513251,-0.048011,0.712500},{0.029480,0.286932,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6960,0.7290},
            {{0.338292,0.602478,0.712500},{0.049129,0.434492,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.6960,0.7290},
            {{0.120662,0.930304,0.712500},{0.033298,0.061860,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.6960,0.7290},
            {{0.516750,-0.027760,0.737500},{0.022666,0.266740,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.7210,0.7540},
            {{0.334731,0.596452,0.737500},{0.031689,0.429578,0.016500},{{0.882755,0.469834,0.000000},{-0.469834,0.882755,0.000000},{0.000000,0.000000,1.000000}},0.7210,0.7540},
            {{0.120818,0.938694,0.737500},{0.033180,0.044254,0.016500},{{1.000000,0.000000,0.000000},{0.000000,1.000000,0.000000},{0.000000,0.000000,1.000000}},0.7210,0.7540},
        };
        std::array<BaseBox,46> result{};
        int index=0;
        for(int side:{1,-1}) {
            for(const auto &s:half) {
                BaseBox &bb=result[index++];
                bb.yMin=s.yMin;
                bb.yMax=s.yMax;
                Box &b=bb.box;
                for(int j=0;j<3;++j) {
                    b.center[j]=side*s.c[0]*localX[0][j]+side*s.c[1]*localY[0][j]+s.c[2]*coordinateZ[j];
                    b.radius[j]=s.r[j];
                }
                for(int k=0;k<3;++k) for(int j=0;j<3;++j)
                    b.axis[k][j]=side*s.ax[k][0]*localX[0][j]+side*s.ax[k][1]*localY[0][j]+s.ax[k][2]*coordinateZ[j];
            }
        }
        return result;
    }();
    return boxes;
}
inline bool hitsBase(const Box &b,double low,double high) {
    if(low>.754) return false;
    for(const auto &part:baseBoxes()) {
        if(low>part.yMax || high<part.yMin) continue;
        if(b.overlaps(part.box)) return true;
    }
    return false;
}
inline bool linkOverlaps(const Arm &a,int i,const Arm &b,int j) {
    if(!a.links[i].overlaps(b.links[j])) return false;
    const Box *pa = i==2 ? a.forearm.data() : i==5 ? a.dial.data() : i==8 ? a.socket.data() : &a.links[i];
    const int na = i==2 ? 2 : i==5 ? 5 : i==8 ? 2 : 1;
    const Box *pb = j==2 ? b.forearm.data() : j==5 ? b.dial.data() : j==8 ? b.socket.data() : &b.links[j];
    const int nb = j==2 ? 2 : j==5 ? 5 : j==8 ? 2 : 1;
    if(na==1 && nb==1) return true;
    for(int ia=0;ia<na;++ia)
        for(int ib=0;ib<nb;++ib)
            if(pa[ia].overlaps(pb[ib])) return true;
    return false;
}
inline bool clearArm(const Arm &arm,const Core &c) {
    const int t=c.team;
    // The dial has an aperture for its lift and pitch carriage.
    // Their relative sweep is independent of the six upstream joints.
    if(c.value[Core::Roll]<-30 || c.value[Core::Roll]>90) return false;
    auto checkFront=[](const Box &box,int side) {
        return dot(sub(box.center,origin[side]),localX[side])+box.extent(localX[side])>0;
    };
    for(int i=0;i<9;++i) {
        const auto &box=arm.links[i];
        const double yExt=box.extent(coordinateZ);
        const double low=box.center[1]-yExt, high=box.center[1]+yExt;
        const Box *parts = i==2 ? arm.forearm.data() : i==5 ? arm.dial.data() : i==8 ? arm.socket.data() : &box;
        const int count = i==2 ? 2 : i==5 ? 5 : i==8 ? 2 : 1;
        if(checkFront(box,t)) {
            if(count==1) return false;
            for(int p=0;p<count;++p) if(checkFront(parts[p],t)) return false;
        }
        if(low<.305) {
            if(count==1) { if(low<.302) return false; }
            else {
                for(int p=0;p<count;++p)
                    if(parts[p].center[1]-parts[p].extent(coordinateZ)<.302) return false;
            }
        }
        if(i>=2 && low<=.754 && hitsBase(box,low,high)) {
            if(count==1) return false;
            for(int p=0;p<count;++p) {
                const double pe=parts[p].extent(coordinateZ);
                if(hitsBase(parts[p],parts[p].center[1]-pe,parts[p].center[1]+pe)) return false;
            }
        }
        for(int j=0;j<i-1;++j) {
            if(j>=5 || (i==5 && j==3) || (i==4 && j==2)) continue;
            if(linkOverlaps(arm,i,arm,j)) return false;
        }
    }
    return true;
}
inline bool clear(const std::array<Core,2> &cores) {
    const Arm arms[]={bounds(cores[0]),bounds(cores[1])};
    if(!clearArm(arms[0],cores[0]) || !clearArm(arms[1],cores[1])) return false;
    for(int i=0;i<9;++i)
        for(int k=0;k<9;++k)
            if(linkOverlaps(arms[1],i,arms[0],k)) return false;
    return true;
}
inline bool trajectorySingle(Core c) {
    for(double time:{2.,5.99,7.3}) {
        auto pose=c;
        pose.advance(time);
        if(!clearArm(bounds(pose),pose)) return false;
    }
    for(int frame=0;frame<=696;++frame) {
        if(!clearArm(bounds(c),c)) return false;
        c.advance(1./60.);
    }
    return true;
}
inline bool trajectory(std::array<Core,2> cores) {
    for (double time:{2.,5.99,7.3}) {
        auto pose=cores;
        for (auto &c:pose) c.advance(time);
        if(!clear(pose)) return false;
    }
    for(int frame=0;frame<=696;++frame) {
        if(!clear(cores)) return false;
        for(auto &c:cores) c.advance(1./60.);
    }
    return true;
}
}
