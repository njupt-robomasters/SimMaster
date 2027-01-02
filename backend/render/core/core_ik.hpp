#pragma once
#include <algorithm>
#include <array>
#include <cmath>

namespace core_ik {
using Point=std::array<double,3>;
using Pose=std::array<double,6>;
using Frame=std::array<Point,4>;
constexpr double radians=.017453292519943295;
constexpr Point pivots[2][6]={
    {{.295577838,.523617394,-.829987111},{.455046302,.619617392,-.755625746},
     {.391074364,1.249309471,-.621438995},{.119964335,.879088603,-.226186196},
     {.215383011,.922392602,-.181691682},{.253565403,.981388581,-.144216926}},
    {{-.299806066,.523617394,.826057118},{-.459274529,.619617392,.751695752},
     {-.395302592,1.249309471,.617509002},{-.124192562,.879088603,.222256202},
     {-.219611239,.922392602,.177761688},{-.257793630,.981388581,.140286932}}};
constexpr Point axes[2][6]={
    {{0,1,0},{.906307787,0,.422618261},{.906307787,0,.422618261},{.906307787,0,.422618261},{0,1,0},{.713690063,0,.700461629}},
    {{0,1,0},{-.906307787,0,-.422618261},{-.906307787,0,-.422618261},{-.906307787,0,-.422618261},{0,1,0},{-.713690063,0,-.700461629}}};
constexpr Point socketFace[2]={{.47552352,.8,.07293926},{-.47975175,.8,-.07686925}};
constexpr Point localX[2]={axes[0][5],axes[1][5]};
constexpr Point localY[2]={{.700461629,0,-.713690063},{-.700461629,0,.713690063}};
constexpr Point coordinateZ{0,1,0};
constexpr Point origin[2]={{.4781692068,0,.3557695984},{-.4823974368,0,-.3596995884}};
inline Point rotate(Point point,Point direction,double angle,Point origin={}) {
    double projection=0,cosine=std::cos(angle),sine=std::sin(angle);
    for(int index=0;index<3;++index) {
        point[index]-=origin[index];
        projection+=point[index]*direction[index];
    }
    for(int index=0;index<3;++index) {
        int next=(index+1)%3,last=(index+2)%3;
        origin[index]+=point[index]*cosine+direction[index]*projection*(1-cosine)+
            (direction[next]*point[last]-direction[last]*point[next])*sine;
    }
    return origin;
}
inline Frame forward(const Pose &angles,int team) {
    Frame frame{socketFace[team],localX[team],localY[team],Point{0,1,0}};
    for(int joint=5;joint>=0;--joint)
        for(int index=0;index<4;++index)
            frame[index]=rotate(frame[index],axes[team][joint],angles[joint],index ? Point{} : pivots[team][joint]);
    return frame;
}
inline double solveFrom(const Frame &goal,Pose &angles,int team,int iterations) {
    Pose best=angles;
    double minimum=1e9;
    for(int iteration=0;iteration<iterations;++iteration) {
        auto actual=forward(angles,team);
        Frame jacobian[6];
        for(int joint=0;joint<6;++joint) {
            auto delta=angles;
            delta[joint]+=1e-6;
            jacobian[joint]=forward(delta,team);
        }
        double system[6][7]{},error=0;
        for(int index=0;index<4;++index) for(int component=0;component<3;++component) {
            double weight=index ? .09 : 1.;
            double residual=goal[index][component]-actual[index][component];
            error+=weight*residual*residual;
            Pose gradient{};
            for(int joint=0;joint<6;++joint) gradient[joint]=(jacobian[joint][index][component]-actual[index][component])*1e6;
            for(int row=0;row<6;++row) {
                for(int column=0;column<6;++column) system[row][column]+=weight*gradient[row]*gradient[column];
                system[row][6]+=weight*gradient[row]*residual;
            }
        }
        if(error<minimum) {minimum=error; best=angles;}
        if(error<1e-15) break;
        for(int row=0;row<6;++row) system[row][row]+=.000025;
        bool singular=false;
        for(int column=0;column<6;++column) {
            int pivotRow=column;
            double maxVal=std::abs(system[column][column]);
            for(int row=column+1;row<6;++row) {
                const double candidate=std::abs(system[row][column]);
                if(candidate>maxVal) { maxVal=candidate; pivotRow=row; }
            }
            if(maxVal<1e-18 || !std::isfinite(maxVal)) { singular=true; break; }
            if(pivotRow!=column) {
                for(int idx=column;idx<7;++idx) std::swap(system[column][idx],system[pivotRow][idx]);
            }
            const double divisor=system[column][column];
            for(int idx=column;idx<7;++idx) system[column][idx]/=divisor;
            for(int row=0;row<6;++row) if(row!=column) {
                const double multiplier=system[row][column];
                for(int idx=column;idx<7;++idx) system[row][idx]-=multiplier*system[column][idx];
            }
        }
        if(singular) break;
        double scale=1;
        bool validStep=true;
        for(auto &row:system) {
            if(!std::isfinite(row[6])) { validStep=false; break; }
            scale=std::max(scale,std::abs(row[6])/.24);
        }
        if(!validStep) break;
        for(int joint=0;joint<6;++joint) angles[joint]+=system[joint][6]/scale;
    }
    angles=best;
    return std::sqrt(minimum)*1000;
}
inline double solve(const Pose &pose,Pose &angles,int team) {
    Frame goal{origin[team],localX[team],localY[team],coordinateZ};
    for(int component=0;component<3;++component)
        goal[0][component]+=(localX[team][component]*pose[0]+localY[team][component]*pose[1]+
                             coordinateZ[component]*pose[2])*.001;
    for(int index=1;index<4;++index)
        goal[index]=rotate(rotate(rotate(goal[index],localX[team],pose[5]*radians),localY[team],(pose[4]-90)*radians),coordinateZ,pose[3]*radians);
    const double yaw=pose[3]*radians, pitch=(pose[4]-90)*radians, roll=pose[5]*radians;
    Pose best=angles;
    if(std::abs(yaw)>1.5 && best==Pose{}) best={yaw*.5,.25,-.35,.15,yaw*.5,roll};
    double minimum=solveFrom(goal,best,team,45);
    if(minimum>=.1) {
        const Pose seeds[]={
            {},
            {0,.25,-.35,.15,yaw,roll},
            {yaw*.4,-.2,.4,-.2,yaw*.6,roll},
            {yaw*.7,.35,-.6,.25,yaw*.3-pitch*.4,roll},
            {-yaw*.3,.4,-.5,.3,yaw*1.1,roll},
        };
        for(Pose seed:seeds) {
            const double err=solveFrom(goal,seed,team,50);
            if(err<minimum) { minimum=err; best=seed; }
            if(minimum<.01) break;
        }
    }
    // Keep continuous revolute joints in (-pi, pi] so linear home->goal motion never spins needlessly.
    constexpr double pi=3.14159265358979323846;
    for(int j:{0,4,5}) {
        best[j]=std::remainder(best[j],2.*pi);
    }
    angles=best;
    return minimum;
}
}
