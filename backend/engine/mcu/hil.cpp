#include "hil.hpp"
#include "precision_timer.hpp"
#include "sensors/lidar.hpp"
#include "core/assets.hpp"
#ifdef _WIN32
#include <timeapi.h>
#include <processthreadsapi.h>
#endif

namespace sm {
namespace {
constexpr const char *buttons[]{"pause","trigger","fn1","fn2","mouseLeft","mouseRight","mouseMiddle"};
}
Hil::Hil(const Options &opts, Log &log) : opts(opts), log(log) { loadMujoco(opts.root); }
Hil::~Hil() { stop(); }
void Hil::bind(const fs::path &assets, const string &arenaId, const string &profileId, int robotId) {
    require(identifier(arenaId) && (profileId.empty() || identifier(profileId)), "Invalid session ID");
    std::vector<Board> next;
    auto root = assets / "robots" / profileId;
    if (!assets.empty() && !profileId.empty() && fs::is_regular_file(root / "ecu.json")) {
        const auto ecu = readJson(root / "ecu.json");
        for (auto &board : ecu.at("boards")) next.emplace_back(opts, root, board);
    }
    stop();
    boards = std::move(next);
    boundRoot = assets;
    if (profileId != profile) debugBoard.clear();
    arena = arenaId; profile = profileId; robot = robotId;
    fault.clear(); props = remote = Json::object();
}
void Hil::start(const fs::path &assets, const Json &request, const Json &snapshot) {
    auto id = field(request,"profileId",profile), map = field(request,"arenaId",arena);
    require(identifier(map) && identifier(id) && !assets.empty(), "HIL assets are missing");
    auto root = assets / "robots" / id;
    validateRobot(root);
    const auto ecu = readJson(root / "ecu.json");
    auto nextRobot = field(request,"robotId",robot);
    if (profile != id || arena != map || nextRobot != robot || boards.empty() ||
        boundRoot != assets) bind(assets,map,id,nextRobot);
    else stop();
    require(!boards.empty(), "No board in ECU manifest");
    fault.clear(); tick = 0; loadPct = 0; rtf = 1;
    startParams = request;
    match = snapshot;
    tuning.update(request);
    publishHz = std::clamp(field(request,"publishHz",60),60,120);
    if (field(request,"mips",0) > 0) {
        auto mips = request.at("mips").get<int>();
        require(mips <= 10000, "Invalid instruction budget");
        boards.at(boardIndex(field(request,"boardId"))).budget = mips;
    }
    if (request.contains("gdbEnabled") && !request.at("gdbEnabled").is_null()) {
        auto id = field(request,"boardId");
        debugBoard = request.at("gdbEnabled") == true ? boards.at(boardIndex(id)).id : "";
        gdbPort = field(request,"gdbPort",3333); tclPort = field(request,"tclPort",6666);
    }
    try {
        world = std::make_unique<World>(assets,opts.cache,map,id,robot,ecu,request);
        if (field(request,"poseShmVersion",0) == 1 && world->names.size() <= 32)
            publisher = std::make_unique<PosePublisher>(*world);
        if (!props.empty()) world->syncProps(props);
        if (!remote.empty()) world->syncRemote(remote);
        if (auto &mounts = world->robot.at("mounts"); mounts.contains("lidars") && !mounts.at("lidars").empty())
            scanner = std::make_shared<Scanner>(*world);
        drive = std::make_unique<Drive>(opts,root,ecu,*world);
        drive->tuning = tuning;
        world->friction(tuning.friction);
        referee = std::make_unique<Referee>(ecu.at("referee"), *world);
        referee->sync(snapshot);
        if (remote.contains("robots")) referee->remote(remote);
        receivers.clear();
        for (auto &binding : ecu.at("boards")) for (auto &[name,value] : binding.at("serialBindings").items())
            if (value == "VT13") receivers.push_back(lower(field(binding,"boardId") + "." + name));
        for (auto &b : boards) {
            b.linked = 0; b.offline = false; b.uptimeUs = b.txBytes = b.rxBytes = b.rxCount = b.txCount = 0;
            b.txHz = b.rxHz = 0;
        }
        qemu = std::make_unique<Qemu>(boards,ecu,opts,log);
        processes.clear();
        for (size_t i = 0; i < boards.size(); ++i) processes.push_back(qemu->at(i).pid());
        metrics.sample(processes);
        if (!debugBoard.empty()) startDebug();
        running = true;
        thread = std::jthread([this](std::stop_token token) { loop(token); });
        log.write("MCU", "HIL started " + arena + "/" + profile);
    } catch (const std::exception &error) {
        stop();
        fault = error.what();
        log.write("MCU",fault,true);
    }
}
void Hil::stop() {
    running = false;
    if (thread.joinable()) {
        thread.request_stop();
        if (proxy) { proxy->closeInput(); proxy->wait(300ms); }
        qemu->cancel();
        thread.join();
    }
    stopDebug();
    qemu.reset();
    loadPct = rtf = 0;
    publisher.reset();
    scanner.reset();
    if (camera) camera->get<CameraLink>()->pose.publish({});
    drive.reset(); referee.reset(); world.reset();
    lastPose = nullptr;
    pendingShots = scope = Json::array();
    for (auto &b : boards) {
        for (auto &c : b.cdc) c->connect(false);
        b.custom = fs::is_regular_file(b.storage / "firmware.elf");
    }
}
void Hil::shutdown() { stop(); fault.clear(); debugBoard.clear(); }
void Hil::input(const string &type, const Json &p) {
    std::lock_guard lock(gate);
    if (type == "mcu.vt13") {
        auto next = p;
        if (field(p,"disconnected",false)) latched = Json::object();
        else {
            for (auto key : {"mouseX","mouseY","mouseZ"}) next[key] = signed16(field(radio,key,0.) + field(p,key,0.));
            for (auto key : buttons) if (field(p,key,false) && !field(radio,key,false)) latched[key] = true;
            latched["keys"] = field(latched,"keys",0) | (field(p,"keys",0) & ~field(radio,"keys",0));
        }
        radio = std::move(next);
    } else if (type == "mcu.updateConfig") {
        tuning.update(p);
        if (drive) drive->tuning = tuning;
        if (world) world->friction(tuning.friction);
    } else if (type == "sim.propSync") {
        props = p;
        if (world) world->syncProps(p);
    } else if (type == "sim.remotePoses") {
        remote = p;
        if (world) world->syncRemote(p);
        if (referee) referee->remote(p);
    } else if (!world) return;
    else if (type == "mcu.triggerHit") referee->hit(p,tick*1000);
    else if (type == "mcu.clearCustomUi") referee->clear();
    else if (type == "sim.refereeSync") { match = p; referee->sync(p); }
    else if (type == "sim.playerAction" || type == "sim.refereeCommand") {
        auto action = lower(field(p,"action"));
        std::replace(action.begin(),action.end(),'_','-');
        bool global = action == "reset" || action == "reset-match";
        if (global) drive->resetEnergy();
        if (!global && field(p,"targetId",robot) != robot) return;
        if (p.contains("spawnPosition") && !p.at("spawnPosition").is_null()) {
            startParams["spawnPosition"] = p.at("spawnPosition");
            startParams["spawnYawRad"] = field(p,"spawnYawRad",0.);
        }
        if (global || action == "upright-robot" || action == "return-to-spawn" || action == "reset-robot" || action == "teleport-spawn")
            world->reset(startParams,action == "upright-robot");
    }
}
void Hil::setCamera(const std::shared_ptr<CameraMapping> &next) {
    std::lock_guard lock(gate);
    if (camera) camera->get<CameraLink>()->pose.publish({});
    camera = next;
}
void Hil::publishCamera(uint64_t stamp) {
    if (!camera || !world->camera) return;
    auto link = camera->get<CameraLink>();
    if (!link->control.read().fps) return;
    Vec eye, forward, up;
    Quat rotation;
    world->camera->pose(world->data.get(),eye,rotation);
    const Vec axis{1,0,0}, vertical{0,0,1};
    mju_rotVecQuat(forward.data(),axis.data(),rotation.data());
    mju_rotVecQuat(up.data(),vertical.data(),rotation.data());
    CameraPose pose;
    pose.sampleNs = stamp;
    pose.robot = robot;
    for (int i=0; i<3; ++i) {
        pose.eye[i] = float(eye[i]);
        pose.forward[i] = float(forward[i]);
        pose.up[i] = float(up[i]);
    }
    link->pose.publish(pose);
}
void Hil::loop(std::stop_token stop) {
#ifdef _WIN32
    timeBeginPeriod(1);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
#endif
    try {
        Frames commands, arrivals;
        Uarts serial, received;
        auto next = Clock::now(), window = next;
        double work = 0;
        int steps = 0;
        while (!stop.stop_requested()) {
            waitUntil(next,100us);
            auto begin = Clock::now();
            next += 1ms;
            if (begin > next + 100ms) next = begin + 1ms;
            std::unique_lock lock(gate);
            if (stop.stop_requested()) break;
            if (field(match,"stage",0) == 6) {
                work = loadPct = 0;
                steps = 0;
                if (begin >= nextFrozen) {
                    publish(tick*1000,true);
                    nextFrozen = begin+std::chrono::microseconds(1000000/publishHz);
                }
                lock.unlock();
                std::this_thread::sleep_for(4ms);
                next = window = Clock::now();
                continue;
            }
            auto stamp = nowNs();
            world->sample();
            publishCamera(stamp);
            if (scanner) scanner->sample(*world,tick,stamp);
            serial.clear(); commands.clear();
            if (tick%14 == 0 && !field(radio,"disconnected",false)) {
                auto current = radio;
                for (auto key : buttons) if (field(latched,key,false)) current[key] = true;
                current["keys"] = field(current,"keys",0) | field(latched,"keys",0);
                latched = Json::object();
                for (auto &receiver : receivers) serial.push_back({receiver,vt13(current)});
                for (auto key : {"mouseX","mouseY","mouseZ"}) radio[key] = 0;
            }
            drive->prepare(*world, referee->ports, tick*1000, commands);
            referee->update(tick*1000, *world, *drive, serial, commands);
            qemu->begin(tick, world->samples, serial, commands, arrivals);
            drive->apply(*world, arrivals);
            uint64_t endUs = (++tick)*1000;
            world->step(endUs);
            qemu->end(endUs, received, stamp);
            if (publisher) publisher->publish(*world,endUs);
            referee->receive(received,arrivals);
            auto before = pendingShots.size();
            drive->fire(*world,pendingShots);
            for (auto i = before; i < pendingShots.size(); ++i) referee->shot(pendingShots[i].at("speedMps"),drive->rate,endUs);
            publish(endUs);
            auto now = Clock::now();
            work += std::chrono::duration<double>(now-begin).count();
            if (++steps == 250) {
                auto time = std::chrono::duration<double>(now-window).count();
                loadPct = work*400;
                rtf = std::min(1., .25/time);
                work = 0; steps = 0; window = now;
            }
            lock.unlock();
            if (now >= next) std::this_thread::yield();
        }
    } catch (const std::exception &error) {
        if (!stop.stop_requested()) {
            std::lock_guard lock(gate);
            fault = error.what();
            log.write("MCU",fault,true);
        }
    }
    running = false;
#ifdef _WIN32
    timeEndPeriod(1);
#endif
}
Json Hil::telemetry() {
    Json out = Json::array();
    for (auto &board : boards) {
        auto row = board.telemetry(rtf,running,board.id == debugBoard ? gdbPort : 0);
        if (board.id == debugBoard) {
            row["gdbEnabled"] = true; row["gdbConnected"] = proxy != nullptr;
        }
        if (!fault.empty()) row["faultText"] = fault;
        out.push_back(std::move(row));
    }
    return out;
}
Json Hil::boardStatus() { std::lock_guard lock(gate); return telemetry(); }
Json Hil::status() {
    std::lock_guard lock(gate);
    Json result = {{"running", bool(running)}, {"phase", running ? "running" : fault.empty() ? "idle" : "error"},
        {"backend", "qemu"}, {"arenaId",arena}, {"profileId",profile}, {"robotId",robot}, {"publishHz",publishHz},
        {"localRobotTimeScale",rtf}, {"rtf",rtf}, {"cpuLoadPct",loadPct}, {"loadPct",loadPct},
        {"propJointCount",world ? world->propCount() : 0}, {"activeRemoteCount",world ? world->activeRemote : 0},
        {"gdbEnabled",!debugBoard.empty()}, {"gdbBoardId",debugBoard}, {"gdbPort",debugBoard.empty() ? 0 : gdbPort},
        {"tclPort",debugBoard.empty() ? 0 : tclPort}, {"boards",telemetry()}};
    if (publisher && running) result["poseShm"] = publisher->descriptor(*world);
    if (running) metrics.append(result);
    if (!fault.empty()) result["error"] = fault;
    return result;
}
void Hil::publish(uint64_t endUs, bool frozen) {
    bool sample = !frozen && subscribed && tick%10 == 0;
    bool frame = frozen || tick*publishHz/1000 != (tick-1)*publishHz/1000;
    if (!frame && !sample) return;
    auto pose = world->pose(frame);
    pose["mcuTimeUs"] = endUs;
    drive->telemetry(pose);
    if (sample) {
        if (scope.size() == 50) scope.erase(scope.begin());
        scope.push_back(pose);
    }
    if (!frame) return;
    pose.update({{"running",true}, {"phase","running"}, {"backend","qemu"}, {"arenaId",arena}, {"profileId",profile},
                 {"robotId",robot}, {"localRobotTimeScale",rtf}, {"rtf",rtf}, {"simTimeSec",endUs*1e-6}, {"boards", telemetry()},
                 {"gdbEnabled",!debugBoard.empty()}, {"gdbBoardId", debugBoard}, {"gdbPort",debugBoard.empty() ? 0 : gdbPort},
                 {"physicsStepMs",world->stepMs}, {"isGrounded",world->grounded}, {"circuitBreakerTrips",world->trips},
                 {"cpuLoadPct",loadPct}, {"loadPct",loadPct}, {"customUiGraphics",referee->customUi()}});
    // Carry undelivered events forward, never attach a sample newer than this pose.
    for (auto key : {"shots", "scopeSamples"}) {
        auto &pending = string_view(key) == "shots" ? pendingShots : scope;
        if (lastPose.contains(key)) pose[key] = std::move(lastPose.at(key));
        if (!pending.empty()) {
            auto &list = pose[key];
            if (list.is_null()) list = Json::array();
            for (auto &item : pending) list.push_back(std::move(item));
            pending.clear();
            if (list.size() > 50) list.erase(list.begin(), list.end()-50);
        }
    }
    lastPose = std::move(pose);
}
Json Hil::pose() {
    metrics.sample(processes);
    std::lock_guard lock(gate);
    if (lastPose.is_null()) return nullptr;
    metrics.append(lastPose);
    return std::exchange(lastPose, nullptr);
}
Channels Hil::channels() {
    Channels result;
    if (running) for (auto &b : boards) result.insert(result.end(), b.cdc.begin(), b.cdc.end());
    return result;
}
} // namespace sm
