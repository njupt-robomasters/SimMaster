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
Hil::GateGuard::GateGuard(Hil &hil) : hil(hil) {
    hil.gateWaiters.fetch_add(1, std::memory_order_acq_rel);
    lock = std::unique_lock(hil.gate);
    hil.gateWaiters.fetch_sub(1, std::memory_order_acq_rel);
}
Hil::GateGuard::~GateGuard() {
    lock.unlock();
    hil.gateCv.notify_all();
}
Hil::Hil(const Options &opts, Log &log) : opts(opts), log(log) { loadMujoco(opts.root); }
Hil::~Hil() { stop(); }
void Hil::bind(const fs::path &assets, const string &arenaId, const string &profileId, int robotId, const Json &ecu) {
    require(identifier(arenaId) && (profileId.empty() || identifier(profileId)), "Invalid session ID");
    std::vector<Board> next;
    // Selecting a vehicle (including an embedded one) binds only its body.
    if (!ecu.is_null()) {
        auto root = assets / "robots" / profileId;
        for (auto &board : ecu.at("boards")) next.emplace_back(opts, root, board);
    }
    stop();
    boards = std::move(next);
    if (boards.empty() || profileId != profile || boundRoot != assets) debugBoard.clear();
    fault.clear();
    // Attaching boards to the current body is not a new arena. Keep the host's
    // queued prop and collision frames until start() builds their physics world.
    if (!ecu.is_null() && boundRoot == assets && arena == arenaId && profile == profileId && robot == robotId) return;
    boundRoot = assets;
    arena = arenaId; profile = profileId; robot = robotId;
    props = remote = Json::object();
    std::lock_guard inLock(inputGate);
    pending.props = pending.remote = Json::object();
    pending.hasProps = pending.hasRemote = false;
}
void Hil::start(const fs::path &assets, const Json &request, const Json &snapshot) {
    auto id = field(request,"profileId",profile), map = field(request,"arenaId",arena);
    require(identifier(map) && identifier(id) && !assets.empty(), "HIL assets are missing");
    auto root = assets / "robots" / id;
    const auto ecu = validateRobot(root, true);
    auto nextRobot = field(request,"robotId",robot);
    if (profile != id || arena != map || nextRobot != robot || boards.empty() ||
        boundRoot != assets) bind(assets,map,id,nextRobot,ecu);
    else stop();
    require(!boards.empty(), "No board in ECU manifest");
    fault.clear(); tick = 0; loadPct = 0; rtf = 1;
    startParams = request;
    match = snapshot;
    {
        std::lock_guard inLock(inputGate);
        if (pending.hasProps) { props = pending.props; pending.hasProps = false; }
        if (pending.hasRemote) { remote = pending.remote; pending.hasRemote = false; }
        if (pending.hasTuning) { tuning.update(pending.tuning); pending.tuning = Json::object(); pending.hasTuning = false; }
        pending.hasMatch = pending.clearUi = false;
        pending.paused = field(match, "stage", 0) == 6;
        pending.latched = Json::object();
        if (pending.radio.is_object()) {
            for (auto key : {"mouseX","mouseY","mouseZ"}) pending.radio[key] = 0;
        }
        pending.hits.clear(); pending.actions.clear();
    }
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
        drive = std::make_unique<Drive>(root,ecu,*world);
        drive->tuning = tuning;
        world->friction(tuning.friction);
        referee = std::make_unique<Referee>(root, ecu.at("referee"), arena, robot, subscribed);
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
        gateCv.notify_all();
        if (proxy) { proxy->closeInput(); proxy->wait(300ms); }
        qemu->cancel();
        thread.join();
    }
    stopDebug();
    qemu.reset();
    loadPct = rtf = 0;
    publisher.reset();
    scanner.reset();
    std::shared_ptr<CameraMapping> cam;
    {
        std::lock_guard inLock(inputGate);
        pending.hasMatch = pending.clearUi = pending.paused = false;
        pending.radio = pending.latched = Json::object();
        pending.hits.clear(); pending.actions.clear();
        cam = camera;
    }
    if (cam) cam->get<CameraLink>()->pose.publish({});
    drive.reset(); referee.reset(); world.reset();
    {
        std::lock_guard poseLock(poseGate);
        lastPose = nullptr;
    }
    pendingShots = scope = Json::array();
    for (auto &b : boards) {
        for (auto &c : b.cdc) c->connect(false);
        b.custom = fs::is_regular_file(b.storage / "firmware.elf");
    }
}
void Hil::shutdown() { stop(); boards.clear(); fault.clear(); debugBoard.clear(); }
void Hil::applyAction(const Json &p) {
    if (!world || !drive) return;
    auto action = lower(field(p,"action"));
    std::replace(action.begin(),action.end(),'_','-');
    bool global = action == "reset" || action == "reset-match";
    if (global) drive->resetEnergy();
    if (!global && field(p,"targetId",robot) != robot) return;
    if (p.contains("spawnPosition") && !p.at("spawnPosition").is_null()) {
        startParams["spawnPosition"] = p.at("spawnPosition");
        startParams["spawnYawRad"] = field(p,"spawnYawRad",0.);
    }
    if (global || action == "upright-robot" || action == "reset-robot" || action == "teleport-spawn")
        world->reset(startParams,action == "upright-robot");
}
void Hil::drainInputs() {
    Json nextProps, nextRemote, nextMatch, nextTuning;
    bool hasProps = false, hasRemote = false, hasMatch = false, hasTuning = false, clearUi = false;
    std::vector<Json> hits, actions;
    {
        std::lock_guard inLock(inputGate);
        if (pending.hasTuning) { nextTuning = std::exchange(pending.tuning, Json::object()); hasTuning = std::exchange(pending.hasTuning, false); }
        if (pending.hasProps) { nextProps = std::move(pending.props); hasProps = std::exchange(pending.hasProps, false); }
        if (pending.hasRemote) { nextRemote = std::move(pending.remote); hasRemote = std::exchange(pending.hasRemote, false); }
        if (pending.hasMatch) { nextMatch = std::move(pending.match); hasMatch = std::exchange(pending.hasMatch, false); }
        clearUi = std::exchange(pending.clearUi, false);
        hits.swap(pending.hits);
        actions.swap(pending.actions);
    }
    if (hasTuning) {
        tuning.update(nextTuning);
        if (drive) drive->tuning = tuning;
        if (world) world->friction(tuning.friction);
    }
    if (hasProps) {
        props = std::move(nextProps);
        if (world) world->syncProps(props);
    }
    if (hasRemote) {
        remote = std::move(nextRemote);
        if (world) world->syncRemote(remote);
        if (referee) referee->remote(remote);
    }
    if (hasMatch) {
        match = std::move(nextMatch);
        if (referee) referee->sync(match);
    }
    if (!world) return;
    if (clearUi && referee) referee->clear();
    for (const auto &hit : hits) if (referee) referee->hit(hit, tick*1000);
    for (const auto &action : actions) applyAction(action);
}
void Hil::input(const string &type, const Json &p) {
    bool syncPause = false;
    {
        std::lock_guard inLock(inputGate);
        if (type == "mcu.vt13") {
            auto next = p;
            if (field(p,"disconnected",false) || pending.paused) {
                pending.latched = Json::object();
                for (auto key : {"mouseX","mouseY","mouseZ"}) next[key] = 0;
            } else {
                for (auto key : {"mouseX","mouseY","mouseZ"}) next[key] = signed16(field(pending.radio,key,0.) + field(p,key,0.));
                for (auto key : buttons) if (field(p,key,false) && !field(pending.radio,key,false)) pending.latched[key] = true;
                pending.latched["keys"] = field(pending.latched,"keys",0) | (field(p,"keys",0) & ~field(pending.radio,"keys",0));
            }
            pending.radio = std::move(next);
            return;
        }
        if (type == "mcu.updateConfig") {
            if (!pending.tuning.is_object()) pending.tuning = Json::object();
            if (p.is_object()) pending.tuning.update(p);
            pending.hasTuning = true;
            return;
        }
        if (type == "sim.propSync") {
            pending.props = p;
            pending.hasProps = true;
            return;
        }
        if (type == "sim.remotePoses") {
            pending.remote = p;
            pending.hasRemote = true;
            return;
        }
        if (!running.load(std::memory_order_acquire)) return;
        if (type == "mcu.triggerHit") {
            if (pending.hits.size() < 64) pending.hits.push_back(p);
        } else if (type == "mcu.clearCustomUi") {
            pending.clearUi = true;
        } else if (type == "sim.refereeSync") {
            pending.match = p;
            pending.hasMatch = true;
            syncPause = field(p,"stage",0) == 6;
            pending.paused = syncPause;
            if (syncPause) {
                pending.latched = Json::object();
                if (pending.radio.is_object()) {
                    for (auto key : {"mouseX","mouseY","mouseZ"}) pending.radio[key] = 0;
                }
            }
        } else if (type == "sim.playerAction" || type == "sim.refereeCommand") {
            if (pending.actions.size() < 16) pending.actions.push_back(p);
        }
    }
    if (syncPause) {
        GateGuard lock(*this);
        drainInputs();
        if (world) publish(tick*1000, true);
    }
}
void Hil::setCamera(const std::shared_ptr<CameraMapping> &next) {
    std::shared_ptr<CameraMapping> prev;
    {
        std::lock_guard inLock(inputGate);
        prev = std::exchange(camera, next);
    }
    if (prev) prev->get<CameraLink>()->pose.publish({});
}
void Hil::publishCamera(uint64_t stamp) {
    std::shared_ptr<CameraMapping> cam;
    {
        std::lock_guard inLock(inputGate);
        cam = camera;
    }
    if (!cam || !world->camera) return;
    auto link = cam->get<CameraLink>();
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
            drainInputs();
            if (field(match,"stage",0) == 6) {
                work = loadPct = 0;
                steps = 0;
                if (begin >= nextFrozen) {
                    auto stamp = nowNs();
                    publishCamera(stamp);
                    if (scanner) scanner->sample(*world, tick, stamp);
                    publish(tick*1000,true);
                    nextFrozen = begin+std::chrono::microseconds(1000000/publishHz);
                }
                lock.unlock();
                if (gateWaiters.load(std::memory_order_acquire) > 0) {
                    std::unique_lock waitLock(gate);
                    gateCv.wait(waitLock, [&] { return !gateWaiters.load(std::memory_order_acquire) || stop.stop_requested(); });
                } else std::this_thread::sleep_for(4ms);
                next = window = Clock::now();
                continue;
            }
            auto stamp = nowNs();
            world->sample();
            publishCamera(stamp);
            if (scanner) scanner->sample(*world,tick,stamp);
            serial.clear(); commands.clear();
            if (tick%14 == 0) {
                Json current;
                {
                    std::lock_guard inLock(inputGate);
                    if (!field(pending.radio,"disconnected",false)) {
                        current = pending.radio;
                        for (auto key : buttons) if (field(pending.latched,key,false)) current[key] = true;
                        current["keys"] = field(current,"keys",0) | field(pending.latched,"keys",0);
                        pending.latched = Json::object();
                        for (auto key : {"mouseX","mouseY","mouseZ"}) pending.radio[key] = 0;
                    }
                }
                if (!current.is_null())
                    for (auto &receiver : receivers) serial.push_back({receiver,vt13(current)});
            }
            drive->prepare(*world, referee->ports, tick*1000, commands);
            referee->update(tick*1000, {world->position(), world->yaw, drive->buffer(), drive->ports}, serial, commands);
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
            if (gateWaiters.load(std::memory_order_acquire) > 0) {
                std::unique_lock waitLock(gate);
                gateCv.wait(waitLock, [&] { return !gateWaiters.load(std::memory_order_acquire) || stop.stop_requested(); });
            } else if (now >= next) std::this_thread::yield();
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
Json Hil::boardStatus() { GateGuard lock(*this); return telemetry(); }
Json Hil::status() {
    GateGuard lock(*this);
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
    const bool capture = subscribed.load(std::memory_order_relaxed);
    bool sample = !frozen && capture && tick%10 == 0;
    bool frame = frozen || tick*publishHz/1000 != (tick-1)*publishHz/1000;
    if (!frame && !sample) return;
    auto pose = world->pose(frame);
    pose["mcuTimeUs"] = endUs;
    drive->telemetry(pose);
    if (sample) {
        if (scope.size() == 50) scope.erase(scope.begin());
        scope.push_back(pose);
        scope.back()["refereeFrames"] = referee->takeScopeFrames();
        scope.back()["refereeResetSequence"] = field(match,"resetSequence",0);
    } else if (!capture) {
        if (!scope.empty()) scope.clear();
        referee->clearScopeFrames();
    }
    if (!frame) return;
    pose.update({{"running",true}, {"phase","running"}, {"backend","qemu"}, {"arenaId",arena}, {"profileId",profile},
                 {"robotId",robot}, {"localRobotTimeScale",rtf}, {"rtf",rtf}, {"simTimeSec",endUs*1e-6}, {"boards", telemetry()},
                 {"gdbEnabled",!debugBoard.empty()}, {"gdbBoardId", debugBoard}, {"gdbPort",debugBoard.empty() ? 0 : gdbPort},
                 {"physicsStepMs",world->stepMs}, {"isGrounded",world->grounded}, {"circuitBreakerTrips",world->trips},
                 {"cpuLoadPct",loadPct}, {"loadPct",loadPct}, {"customUiGraphics",referee->customUi()}});
    // Carry undelivered events forward, never attach a sample newer than this pose.
    std::lock_guard poseLock(poseGate);
    if (robot%100 == 7) {
        const int round = field(match,"resetSequence",0);
        auto requests = referee->takeSentryCommands();
        if (field(lastPose,"sentryResetSequence",-1) == round)
            pose["sentryCommands"] = std::move(lastPose.at("sentryCommands"));
        for (auto request : requests) pose["sentryCommands"].push_back(request);
        if (pose.contains("sentryCommands")) {
            auto &list = pose.at("sentryCommands");
            if (list.size() > 50) list.erase(list.begin(), list.end()-50);
            pose["sentryResetSequence"] = round;
        }
    }
    for (auto key : {"shots", "scopeSamples"}) {
        const bool shots = string_view(key) == "shots";
        if (!shots && !capture) continue;
        auto &pendingList = shots ? pendingShots : scope;
        if (lastPose.contains(key)) pose[key] = std::move(lastPose.at(key));
        if (!pendingList.empty()) {
            auto &list = pose[key];
            if (list.is_null()) list = Json::array();
            for (auto &item : pendingList) list.push_back(std::move(item));
            pendingList.clear();
            if (list.size() > 50) list.erase(list.begin(), list.end()-50);
        }
    }
    lastPose = std::move(pose);
}
Json Hil::pose() {
    metrics.sample(processes);
    Json out;
    {
        std::lock_guard poseLock(poseGate);
        if (lastPose.is_null()) return nullptr;
        out = std::exchange(lastPose, nullptr);
    }
    metrics.append(out);
    return out;
}
Channels Hil::channels() {
    Channels result;
    if (running) for (auto &b : boards) result.insert(result.end(), b.cdc.begin(), b.cdc.end());
    return result;
}
} // namespace sm
