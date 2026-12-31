#include "referee.hpp"

namespace sm {
namespace {
void put16(Bytes &out, size_t offset, double value) {
    store(out.data()+offset, uint16_t(std::clamp(std::round(value), 0., 65535.)));
}
uint8_t percent(double value) { return uint8_t(std::clamp(std::round(value*100), 0., 255.)); }
}
void Referee::sync(const Json &snapshot) {
    if (field(snapshot,"resetSequence",0) != field(match,"resetSequence",0)) {
        penalties.clear(); warning.assign(3, 0); warningChanged = true;
    }
    match = snapshot;
    phase = field(match,"stage",0);
    if (phase == 6) phase = field(match,"pausedFromStage",4);
    self = Json::object();
    if (match.contains("robots")) for (auto &unit : match.at("robots")) {
        int id = field(unit,"robotId",0);
        if (id == robot) self = unit;
        if (id/100 != robot/100) continue;
        int penalty = field(unit,"isRedCardEjected",false) ? -1 : field(unit,"yellowCards",0);
        if (std::exchange(penalties[id], penalty) != penalty && penalty) {
            warning = {uint8_t(penalty < 0 ? 3 : 2),uint8_t(id),uint8_t(penalty < 0 ? 1 : std::min(penalty,255))};
            warningChanged = true;
        }
    }
    const bool on = phase != 5 && field(self,"hp",200) > 0 && field(self,"isOnline",true) && !field(self,"isRedCardEjected",false);
    const bool locked = field(self,"isMatchFireLocked",false) || field(self,"isHeatLocked",false) ||
        field(self,"weaknessRemainingSeconds",0.) > 0 || field(self,"fireLockRemainingSeconds",0.) > 0;
    ports.chassis = on && field(self,"chassisPowerOn",true) && field(self,"chassisCutSeconds",0.) <= 0 &&
                    field(self,"overpowerRemainingSeconds",0.) <= 0;
    ports.gimbal = on && field(self,"gimbalPowerOn",true);
    ports.coast = on && !locked && phase == 4 && field(self,"ammoRemaining",0) + field(self,"ammoReserve",0) <= 0;
    ports.shooter = on && !locked && !ports.coast && field(self,"shooterPowerOn",true);
    ports.limit = field(self,"chassisPowerLimitWatts",0.);
    if (ports.limit <= 0) ports.limit = field(self,"chassisPowerWatts",45.);
    if (ports.limit <= 0) ports.limit = 45;
    ports.trip = arena != "lab_flat" && (phase == 1 || phase == 4);
}
void Referee::remote(const Json &data) {
    positions.clear();
    for (auto &r : data.at("robots")) positions[field(r,"robotId",0)] = vectorOf(r.at("position"));
}
Bytes Referee::payload(int command, const World &world, const Drive &drive) {
    auto value = [&](const char *key, double fallback = 0) { return field(self,key,fallback); };
    auto teamValue = [&](const string &side, const string &key) { return field(match,(side+key).c_str(),0.); };
    auto position = [&](Bytes &data, int offset, const double *v) {
        double x = 14, y = 7.5;
        if (arena == "rmul2027_3v3") { x = 6; y = 4; }
        if (arena == "rmul2027_1v1") x = y = 2.5;
        if (arena == "lab_flat") x = y = 16;
        store(data.data()+offset, float(x-v[0])); store(data.data()+offset+4, float(y-v[1]));
    };
    double cooling = value("baseCoolingRate",value("coolingRate",12));
    switch (command) {
    case 1: {
        Bytes data(11);
        int type = arena == "rmul2027_3v3" ? 4 : arena == "rmul2027_1v1" ? 5 : 1;
        data[0] = uint8_t(type | ((phase & 15) << 4));
        put16(data,1,std::ceil(field(match,"phaseRemainingSeconds",0.)));
        using namespace std::chrono;
        store(data.data()+3,uint64_t(duration_cast<microseconds>(system_clock::now().time_since_epoch()).count()));
        return data;
    }
    case 3: {
        Bytes data(24);
        if (match.contains("robots")) for (auto &unit : match.at("robots")) {
            int id = field(unit,"robotId",0), slot = id%100;
            if (id/100 != robot/100 || !field(unit,"isAlive",true) || (!field(unit,"isOnline",true) && !field(unit,"hasParticipated",false))) continue;
            if (slot == 1 || slot == 3 || slot == 4 || slot == 7) put16(data, slot == 7 ? 10 : (slot-1)*2, field(unit,"hp",0.));
        }
        store(data.data()+8,signed16(teamValue(team,"DamageDealt")-teamValue(other,"DamageDealt")));
        put16(data,12,teamValue("red","OutpostHp")); put16(data,14,teamValue(team,"BaseHp"));
        put16(data,16,teamValue("blue","OutpostHp")); put16(data,18,teamValue(other,"BaseHp"));
        put16(data,20,teamValue(team,"Control")); put16(data,22,teamValue(other,"Control"));
        return data;
    }
    case 0x101: return events();
    case 0x104: return warning;
    case 0x105: {
        Bytes data(3);
        data[0] = phase == 5 ? 0 : uint8_t(std::clamp(std::ceil(teamValue(team,"DartWindowSeconds")-1e-8),0.,30.));
        put16(data,1,teamValue(team,"DartInfo"));
        return data;
    }
    case 0x201: {
        Bytes data(17);
        data[0] = uint8_t(robot); data[1] = field(self,"level",uint8_t(1));
        put16(data,2,value("hp",200)); put16(data,4,value("maxHp",200));
        put16(data,6,value("heatLimit") > 0 ? cooling : 12);
        put16(data,8,value("heatLimit") > 0 ? value("heatLimit") : 40);
        put16(data,10,drive.tuning.unlimited ? 65535 : ports.limit);
        store(data.data()+12, heavy ? 16.5f : 25.f);
        data[16] = (drive.ports.gimbal ? 1 : 0) | (drive.ports.chassis ? 2 : 0) | (drive.ports.shooter ? 4 : 0);
        return data;
    }
    case 0x202: {
        Bytes data(14);
        put16(data,8,drive.buffer()); put16(data,heavy ? 12 : 10,value("currentHeat"));
        return data;
    }
    case 0x203: {
        Bytes data(12);
        position(data,0,world.position());
        store(data.data()+8,float(std::fmod(630.-world.yaw/rad,360.)));
        return data;
    }
    case 0x204: {
        Bytes data(7);
        double bonus = 0, heal = 0, defense = 0, vulnerability = 0, attack = 1;
        if (self.contains("buffs")) for (auto &buff : self.at("buffs")) {
            auto v = field(buff,"value",0.);
            switch (field(buff,"kind",-1)) {
            case 0: defense = std::max(defense,v); break;
            case 1: heal = std::max(heal,v); break;
            case 2: bonus = std::max(bonus,cooling*(v-1)); break;
            case 3: bonus = std::max(bonus,v); break;
            case 4: attack = std::max(attack,v); break;
            case 5: vulnerability = std::max(vulnerability,v); break;
            }
        }
        data[0] = percent(heal/std::max(1.,value("maxHp")));
        put16(data,1,bonus); data[3] = percent(defense); data[4] = percent(vulnerability); put16(data,5,(attack-1)*100);
        return data;
    }
    case 0x208: {
        Bytes data(8);
        put16(data,heavy ? 2 : 0,value("ammoRemaining")); put16(data,4,teamValue(team,"Gold")); put16(data,6,value("ammoReserve"));
        return data;
    }
    case 0x209: {
        Bytes data(6);
        if (phase == 4) {
            store(data.data(),field(self,"rfidMask1",0u) & 0x7fffffffu);
            store(data.data()+4,uint16_t(field(self,"rfidMask2",0u) & 511));
        }
        return data;
    }
    case 0x20b: {
        Bytes data(40);
        for (auto &[id,v] : positions) {
            if (id/100 != robot/100) continue;
            int slot = id%100;
            if (slot == 1 || slot == 3 || slot == 4) position(data,(slot-1)*8,v.data());
        }
        return data;
    }
    case 0x20d: {
        Bytes data(14);
        double elapsed = field(match,"elapsedSeconds",0.);
        uint32_t info = 0;
        unsigned mode = 3 << 12;
        if (arena == "rmuc2027_7v7") {
            mode |= unsigned(std::clamp(1000.-teamValue(team,"AmmoPurchased"),0.,2047.)) << 1;
            uint64_t movement = uint64_t(std::clamp(std::ceil(180-elapsed-1e-8),0.,180.));
            store(data.data()+6, uint64_t(180 | (180 << 8) | (movement << 16) | (15ull << 32) | (15ull << 40) | (15ull << 48)));
        }
        if (value("hp",200) <= 0 && field(self,"isOnline",false) && !field(self,"isRedCardEjected",false) &&
            phase != 5 && (arena == "rmuc2027_7v7" || arena == "rmul2027_3v3")) {
            if (value("respawnRemainingSeconds") <= 0) info |= 1u << 19;
            if (arena == "rmuc2027_7v7") {
                auto cost = std::ceil(elapsed/60)*80+value("level",1)*20;
                if (!phase || teamValue(team,"Gold") >= cost) info |= 1u << 20;
                info |= uint32_t(std::clamp(cost,0.,1023.)) << 21;
            }
        }
        if (value("outOfCombatSeconds") <= 0) mode |= 1;
        if (match.contains("rune")) {
            auto &rune = match.at("rune");
            if (!field(rune,(team+"Stage").c_str(),0) && field(rune,(team+"Opportunities").c_str(),0)>0) mode |= 1 << 14;
        }
        store(data.data(),info); put16(data,4,mode);
        return data;
    }
    default: throw std::logic_error("Unknown referee command");
    }
}
Bytes Referee::events() const {
    uint32_t allied = 0, enemy = 0;
    if (match.contains("robots")) for (auto &r : match.at("robots")) {
        if (!field(r,"isOnline",true) || !field(r,"isAlive",true) || field(r,"weaknessRemainingSeconds",0.) > 0) continue;
        auto active = field(r,"rfidMask1",0u);
        string side = field(r,"team");
        if (match.contains("territories")) for (auto &t : match.at("territories")) {
            if (field(t,"kind",0) != 0) continue;
            auto defender = field(t,"team");
            auto control = field(t,"temporaryOwner",field(t,"fullOwner",defender));
            if (defender == control || (side != defender && phase && field(match,"elapsedSeconds",0.) < 180-1e-8))
                active &= ~(1u << (defender == "blue" ? 5 : 4));
        }
        (side == team ? allied : enemy) |= active;
    }
    uint32_t first = (allied&1) | ((allied & (1<<10)) << 7), second = 0;
    if (match.contains("rune")) {
        auto &r = match.at("rune");
        unsigned stage = field(r,(team+"Stage").c_str(),0u);
        bool large = field(r,"isLarge",false) || field(r,(team+"Large").c_str(),false);
        first |= (stage == 2 ? 1u : stage == 1 ? 2u : 0u) << (large ? 3 : 1);
    }
    if (match.contains("territories")) for (auto &t : match.at("territories")) {
        int side = field(t,"team") == "blue";
        auto temp = field(t,"temporaryOwner"), full = field(t,"fullOwner",field(t,"team"));
        unsigned owner = temp == team ? 1 : temp.empty() && full == team ? 0 : 2;
        auto activation = [&](int bit) { return owner == 2 ? 4u : ((allied>>bit & 1) | ((enemy>>bit & 1) << 1)); };
        if (field(t,"kind",0) == 1) {
            first |= activation(4+side) << (5+3*side);
            first |= activation(2+side) << (11+3*side);
            second |= owner << (2*side);
        } else {
            auto high = field(t,"highGroundHolder");
            auto hill = owner == 2 ? 3u : high.empty() ? 0u : high == team ? 1u : 2u;
            first |= hill << (18+2*side);
            first |= activation(8+side) << (22+3*side);
            first |= owner << (28+2*side);
        }
    }
    if (match.contains("controlZones")) for (auto &zone : match.at("controlZones")) {
        int id = field(zone,"id",-1);
        if (id < 0 || id > 3) continue;
        auto owner = field(zone,"owner");
        unsigned ctrl = owner.empty() ? 0 : owner == team ? 1 : 2;
        unsigned active = unsigned(field(zone,(team+"Active").c_str(),false)) | (unsigned(field(zone,(other+"Active").c_str(),false)) << 1);
        second |= (active | ctrl << 2) << (16+4*id);
    }
    Bytes data(8);
    store(data.data(),first); store(data.data()+4,second);
    return data;
}
} // namespace sm
