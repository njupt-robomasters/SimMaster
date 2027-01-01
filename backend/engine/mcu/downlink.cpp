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
        hits = 0;
        sentryCommands.clear();
        captured.clear();
        buffered.clear();
        incoming = {};
        outgoing = {};
        acceptedTail = 0;
        finished = false;
    }
    match = snapshot;
    phase = field(match,"stage",0);
    if (phase == 6) phase = field(match,"pausedFromStage",4);
    self = Json::object();
    if (match.contains("robots")) for (auto &unit : match.at("robots")) {
        if (field(unit,"robotId",0) == robot) { self = unit; break; }
    }
    const auto record = field(match,(team+"Warning").c_str(),Json::object());
    auto level = field(record,"level",uint8_t(0));
    const auto id = level == 2 || level == 3 ? field(record,"offendingRobotId",uint8_t(0)) : uint8_t(0);
    Bytes next{level, id, field(record,"count",uint8_t(0))};
    if (next != warning) { warning = std::move(next); warningChanged = true; }

    heavy = field(self,"launcherCaliberMm",robot%100 == 1 ? 42 : 17) == 42;
    ports.dead = !field(self,"isAlive",true) || field(self,"hp",200) <= 0;
    const bool inMatch = phase == 4 && arena != "lab_flat";
    const bool escape = field(self,"assemblyEscapeSeconds",0.) > 0;
    const bool on = phase != 5 && (!ports.dead || escape) && field(self,"isOnline",true) && !field(self,"isRedCardEjected",false);
    const bool locked = ports.dead || field(self,"isMatchFireLocked",false) || field(self,"isHeatLocked",false) ||
        field(self,"assemblyActive",false) || field(self,"shooterOffline",false) || (inMatch && !field(self,"heavyInstalled",true)) ||
        field(self,"weaknessRemainingSeconds",0.) > 0 || field(self,"fireLockRemainingSeconds",0.) > 0;
    ports.chassis = on && field(self,"chassisPowerOn",true) && field(self,"chassisCutSeconds",0.) <= 0 &&
                    field(self,"overpowerRemainingSeconds",0.) <= 0;
    ports.gimbal = on && field(self,"gimbalPowerOn",true);
    const int reserveShots = field(self,"ammoReserve",0)/(heavy ? 10 : 1);
    ports.coast = on && !locked && inMatch && field(self,"ammoRemaining",0) + reserveShots <= 0;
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
Bytes Referee::payload(int command, const RefereeReadings &reading) {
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
            if (id/100 != robot/100 || !field(unit,"isAlive",true) || field(unit,"isRedCardEjected",false) ||
                (!field(unit,"isOnline",true) && !field(unit,"hasParticipated",false))) continue;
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
        put16(data,1,field(match,(team+"DartInfo").c_str(),0u) & 0x1ffu);
        return data;
    }
    case 0x201: {
        Bytes data(17);
        data[0] = uint8_t(robot); data[1] = field(self,"level",uint8_t(1));
        put16(data,2,value("hp",200)); put16(data,4,value("maxHp",200));
        put16(data,6,cooling);
        put16(data,8,value("heatLimit",40));
        put16(data,10,reading.unlimited ? 65535 : ports.limit);
        store(data.data()+12, heavy ? 16.5f : 25.f);
        data[16] = (reading.ports.gimbal ? 1 : 0) | (reading.ports.chassis ? 2 : 0) | (reading.ports.shooter ? 4 : 0);
        return data;
    }
    case 0x202: {
        Bytes data(14);
        put16(data,8,reading.buffer); put16(data,heavy ? 12 : 10,value("currentHeat"));
        return data;
    }
    case 0x203: {
        Bytes data(12);
        position(data,0,reading.position);
        store(data.data()+8,float(std::fmod(630.-reading.yaw/rad,360.)));
        return data;
    }
    case 0x204: {
        Bytes data(7);
        const double bonus = std::max(0.,value("coolingRate")-cooling);
        double heal = 0, defense = 0, vulnerability = 0, attack = 1;
        if (self.contains("buffs")) for (auto &buff : self.at("buffs")) {
            auto v = field(buff,"value",0.);
            switch (field(buff,"kind",-1)) {
            case 0: defense = std::max(defense,v); break;
            case 1: heal = std::max(heal,v); break;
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
        put16(data,heavy ? 2 : 0,value("ammoRemaining")); put16(data,4,teamValue(team,"Gold")); put16(data,6,teamValue(team,"FortressAmmo"));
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
        const auto sentry = field(self,"sentry",Json::object());
        auto counter = [&](const char *key, int max) { return unsigned(std::clamp(field(sentry,key,0),0,max)); };
        uint32_t info = counter("ammoPurchased",2047) | (counter("remoteAmmoOrders",15) << 11) |
                        (counter("remoteHealOrders",15) << 15);
        if (field(self,"canConfirmRespawn",false)) info |= 1u << 19;
        if (field(self,"canBuyRespawn",false)) info |= 1u << 20;
        info |= uint32_t(std::clamp(value("buyRespawnCost"),0.,1023.)) << 21;
        unsigned mode = counter("posture",3) << 12;
        if (arena == "rmuc2027_7v7")
            mode |= unsigned(std::clamp(1000.-teamValue(team,"AmmoPurchased"),0.,1000.)) << 1;
        if (value("outOfCombatSeconds") <= 0) mode |= 1;
        if (field(sentry,"runeAvailable",false)) mode |= 1 << 14;
        if (field(sentry,"enhanced",false)) mode |= 1 << 15;
        auto timers = [&](const char *key, size_t offset) {
            const auto it = sentry.find(key);
            if (it == sentry.end() || !it->is_array()) return;
            for (size_t i = 0; i < std::min<size_t>(3,it->size()); ++i)
                data[offset+i] = uint8_t(std::clamp(std::ceil(it->at(i).get<double>()-1e-8),0.,255.));
        };
        timers("remaining",6);
        timers("enhancedRemaining",10);
        store(data.data(),info); put16(data,4,mode);
        return data;
    }
    default: throw std::logic_error("Unknown referee command");
    }
}
Bytes Referee::events() const {
    uint32_t allied = 0, enemy = 0;
    if (match.contains("robots")) for (auto &r : match.at("robots")) {
        // Effective activations include the two-second grace period. RFID reports physical contact only.
        if (!field(r,"isOnline",true) || !field(r,"isAlive",true) || field(r,"isRedCardEjected",false)) continue;
        (field(r,"team") == team ? allied : enemy) |= field(r,"activeZoneMask",0u);
    }
    uint32_t first = (allied&1) | ((allied & (1<<10)) << 7), second = 0;
    if (match.contains("rune")) {
        auto &r = match.at("rune");
        unsigned stage = field(r,(team+"Stage").c_str(),0u);
        bool large = field(r,(team+"Large").c_str(),field(r,"isLarge",false));
        first |= (stage == 2 ? 1u : stage == 1 ? 2u : 0u) << (large ? 3 : 1);
    }
    if (match.contains("territories")) for (auto &t : match.at("territories")) {
        int side = field(t,"team") == "blue";
        auto temp = field(t,"temporaryOwner"), full = field(t,"fullOwner",field(t,"team"));
        unsigned owner = temp == team ? 1 : temp != other && full == team ? 0 : 2;
        auto activation = [&](int bit) { return owner == 2 ? 4u : ((allied>>bit & 1) | ((enemy>>bit & 1) << 1)); };
        if (field(t,"kind",0) == 1) {
            first |= activation(4+side) << (5+3*side);
            first |= activation(2+side) << (11+3*side);
            second |= owner << (2*side);
        } else {
            // 0x0101 reserves 3 for hidden hills, so simultaneous activation shows one's own.
            const auto active = activation(6+side);
            auto hill = owner == 2 ? 3u : (active & 1) ? 1u : active;
            first |= hill << (18+2*side);
            first |= activation(8+side) << (22+3*side);
            first |= owner << (28+2*side);
        }
    }
    if (match.contains("controlZones")) for (auto &zone : match.at("controlZones")) {
        int id = field(zone,"id",-1);
        if (id < 0 || id > 2) continue;
        auto owner = field(zone,"owner");
        unsigned ctrl = owner == team ? 1 : owner == other ? 2 : 0;
        unsigned active = unsigned(field(zone,(team+"Active").c_str(),false)) | (unsigned(field(zone,(other+"Active").c_str(),false)) << 1);
        second |= (active | ctrl << 2) << (16+4*id);
    }
    Bytes data(8);
    store(data.data(),first); store(data.data()+4,second);
    return data;
}
} // namespace sm
