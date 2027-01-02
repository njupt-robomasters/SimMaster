#include "engine_version.hpp"
#include "session.hpp"
#include "mcu/hil.hpp"
#include "sensors/bridge.hpp"

namespace sm {
namespace {
void filterRemote(Json &value) {
    if (value.is_array()) {
        for (auto &v : value) filterRemote(v);
    } else if (value.is_object()) {
        value.erase("systemUserName");
        value.erase("poseShm");
        for (auto &[k, v] : value.items()) {
            if (k == "firmwarePath" && v.is_string()) v = utf8(pathOf(v.get<string>()).filename());
            else if ((k == "lastError" || k == "error" || k == "faultText") && v.is_string() && !v.get_ref<const string &>().empty())
                v = "请在引擎主机查看日志";
            else filterRemote(v);
        }
    }
}
Json adapters(const Json &render) {
    Json gpus = Json::array();
    for (auto &gpu : render.at("adapterDetails")) {
        int id = field(gpu, "vendorId", 0);
        string vendor = id == 0x10de ? "NVIDIA" : id == 0x8086 ? "Intel" : id == 0x106b ? "Apple" :
                        id == 0x1002 || id == 0x1022 ? "AMD" : "Unknown";
        auto rawKind = lower(field(gpu, "type", "unknown"));
        if (rawKind != "discrete" && rawKind != "integrated" && rawKind != "software") rawKind = "unknown";
        gpus.push_back({{"id", gpu.at("id")}, {"name", gpu.at("name")}, {"vendor", vendor}, {"kind", rawKind},
                        {"hwRtCapable", field(gpu, "hwRtCapable", false)}});
    }
    return gpus;
}
string serializeEnvelope(string_view type, const Json &payload, bool local, const Json &request = {}) {
    Json message = {{"type", type}, {"payload", payload}};
    if (!request.is_null()) message["id"] = request;
    if (!local) filterRemote(message["payload"]);
    return message.dump(-1, ' ', false, Json::error_handler_t::replace);
}
}
void Peer::send(string_view type, const Json &payload, const Json &request) const {
    write(1, serializeEnvelope(type, payload, local, request));
}
Session::Session(const Options &opts, Log &log) : opts(opts), log(log), assets(opts), renderer(opts, log) {
    hil = std::make_unique<Hil>(opts, log);
    sensors = std::make_unique<Sensors>(opts,log);
    refreshAssets();
    resetMatch();
}
Session::~Session() {
    sensors.reset();
    hil.reset();
    renderer.stop();
}
void Session::assetsCommitted() {
    std::lock_guard lock(gate);
    refreshAssets();
    log.write("ASSETS", "Asset commit completed");
}
void Session::refreshAssets() {
    auto root = assets.root();
    if (publishedRoot == root || hil->active()) return;
    if (profile.empty() && !root.empty() && fs::is_directory(root / "robots")) {
        std::pair<int,string> first{INT_MAX,""};
        for (auto &entry : fs::directory_iterator(root / "robots")) {
            auto manifest = entry.path() / "robot.json";
            if (!fs::is_regular_file(manifest)) continue;
            auto data = readJson(manifest);
            first = std::min(first, std::pair{field(data,"sortOrder",100),field(data,"profileId")});
        }
        profile = first.second;
    }
    hil->bind(root,arena,profile,robot);
    publishedRoot = root;
    bindSensors();
}
void Session::bindSensors() {
    auto scanner = hil->lidar();
    auto bindings = Json::array();
    Channels declared;
    if (scanner) bindings = scanner->mounts;
    else if (!publishedRoot.empty() && !profile.empty()) {
        auto path = publishedRoot/"robots"/profile/"robot.json";
        if (fs::is_regular_file(path)) bindings = field(readJson(path).at("mounts"),"lidars",Json::array());
    }
    if (!publishedRoot.empty() && !profile.empty()) {
        auto ecuPath = publishedRoot/"robots"/profile/"local"/"ecu.json";
        if (fs::is_regular_file(ecuPath)) {
            try {
                auto ecu = readJson(ecuPath);
                if (ecu.contains("boards") && ecu.at("boards").is_array()) {
                    for (auto &board : ecu.at("boards")) {
                        auto id = field(board, "boardId");
                        if (!identifier(id) || !board.contains("serialBindings") || !board.at("serialBindings").is_object()) continue;
                        std::vector<uint8_t> endpoints;
                        for (auto &[port, _] : board.at("serialBindings").items()) {
                            if (!port.starts_with("CDC")) continue;
                            auto suffix = port.substr(3);
                            if (suffix.size() == 1 && suffix[0] >= '1' && suffix[0] <= '7')
                                endpoints.push_back(uint8_t(suffix[0] - '0'));
                        }
                        std::sort(endpoints.begin(), endpoints.end());
                        for (uint8_t ep : endpoints) declared.push_back(std::make_shared<Cdc>(id, ep));
                    }
                }
            } catch (...) {}
        }
    }
    sensors->bind(hil->channels(),std::move(declared),std::move(scanner),std::move(bindings));
}
void Session::resetMatch() {
    auto sequence = field(match, "sequence", 0) + 1;
    auto resets = field(match, "resetSequence", 0) + 1;
    auto base = arena == "rmuc2027_7v7" ? 10000 : 0;
    Json self = {{"robotId", robot}, {"team", robot < 100 ? "red" : "blue"}, {"profileId", profile}, {"hp", 200},
                 {"maxHp", 200}, {"level", 1}, {"heatLimit", 100}, {"coolingRate", 20}, {"chassisPowerWatts", 60},
                 {"chassisPowerLimitWatts", 60}, {"superCapEnergyRatio", 1}, {"isAlive", true}, {"isOnline", true},
                 {"buffs", Json::array()}};
    for (auto name : {"experience", "ammoRemaining", "ammoReserve", "currentHeat", "chassisCutSeconds", "overpowerRemainingSeconds",
                      "respawnRemainingSeconds", "respawnTotalSeconds", "invulnerableSeconds", "weaknessRemainingSeconds",
                      "fireLockRemainingSeconds", "yellowCards", "damageDealt", "kills", "rfidMask1", "rfidMask2"}) self[name] = 0;
    for (auto name : {"isDisabled", "isHeatLocked", "isRedCardEjected", "inSupplyZone"}) self[name] = false;
    match = {{"sequence", sequence}, {"resetSequence", resets}, {"arenaId", arena}, {"redGold", 200}, {"blueGold", 200},
             {"redBaseHp", base}, {"blueBaseHp", base}, {"redOutpostHp", base / 10}, {"blueOutpostHp", base / 10},
             {"currentRound", 1}, {"totalRounds", 1}, {"robots", Json::array({self})}, {"muzzleSpeedMps", 25},
             {"territories", Json::array()}, {"customUiGraphics", Json::array()},
             {"rune", {{"direction", 1}, {"isLarge", false}, {"isStopped", true}, {"angleRad", 0}, {"redStage", 0},
                       {"blueStage", 0}, {"redLitMask", 0}, {"blueLitMask", 0}, {"redRemainingSec", 0}, {"blueRemainingSec", 0}}}};
    for (auto name : {"stage", "phaseRemainingSeconds", "elapsedSeconds", "redScore", "blueScore", "redControl", "blueControl",
                      "winnerTeam", "winReasonCode"}) match[name] = 0;
}
Json Session::lease(const Peer &client) const {
    return {{"activeControllerClientId", owner ? Json(owner->id) : Json(nullptr)},
            {"activeControllerKind", owner ? Json(owner->kind) : Json(nullptr)},
            {"activeControllerLabel", owner ? Json(owner->label) : Json(nullptr)},
            {"isSelfActiveController", &client == owner}, {"connectedClientsCount", clients.size()}, {"leaseEpoch", epoch}};
}
void Session::rejectControl(Peer &peer, string_view type, const Json &id) const {
    auto rejected = lease(peer);
    rejected["requestType"] = type;
    rejected["reason"] = "Controller required";
    peer.send("control.rejected", rejected, id);
}
Json Session::snapshot() {
    refreshAssets();
    return {{"match", match}, {"render", renderer.status()}, {"sensors", sensors->status()}, {"mcuBoards", hil->boardStatus()}};
}
void Session::changeOwner(Peer *peer) {
    if (authorization) *authorization = false;
    const bool stoppedRender = renderer.stop();
    owner = peer;
    ++epoch;
    log.write("SESSION", string(peer ? "Controller assigned" : "Controller released") + " epoch=" + to_string(epoch));
    authorization = std::make_shared<std::atomic<bool>>(true);
    if (stoppedRender) {
        renderer.clearDirty();
        broadcast("render.status", renderer.status());
    }
}
void Session::broadcastFiltered(string_view type, const Json &data, const std::function<bool(const Peer &)> &predicate) {
    std::optional<string> localSerialized, remoteSerialized;
    for (auto peer : clients) {
        if (!predicate(*peer)) continue;
        if (peer->local) {
            if (!localSerialized) localSerialized = serializeEnvelope(type, data, true);
            peer->sendSerialized(*localSerialized);
        } else {
            if (!remoteSerialized) remoteSerialized = serializeEnvelope(type, data, false);
            peer->sendSerialized(*remoteSerialized);
        }
    }
}
void Session::broadcast(string_view type, const Json &data, Peer *except) {
    broadcastFiltered(type, data, [except](const Peer &peer) { return &peer != except; });
}
void Session::notifyLease() {
    std::set<string> addresses;
    for (auto peer : clients) if (!peer->local) addresses.insert(peer->address);
    sensors->peers(std::move(addresses));
    for (auto peer : clients) peer->send("control.leaseChanged", lease(*peer));
}
void Session::hello(Peer &peer, const Json &p, const Json &id, string_view secret) {
    if (field(p, "protocolVersion", 0) != 1) {
        peer.send("engine.error", {{"code", "PROTOCOL_MISMATCH"}, {"message", "Unsupported Engine protocol"}}, id);
        return;
    }
    if (!peer.id.empty() || (!(peer.bearer && !p.contains("token")) && !equalSecret(secret, field(p, "token")))) throw Forbidden();
    auto clientId = trim(field(p, "clientId"));
    if (clientId.empty()) clientId = randomToken(16);
    auto kind = field(p, "clientKind") == "electron" ? "electron" : "browser";
    auto label = field(p, "clientLabel", clientId);
    require(clientId.size() <= 256 && label.size() <= 256, "Client name too long");
    auto current = std::find_if(clients.begin(), clients.end(), [&](auto c) { return c->id == clientId; });
    if (current != clients.end()) {
        auto old = *current;
        if (!peer.local || !old->local || old->kind != "electron" || old->kind != kind) {
            peer.send("engine.error", {{"code", "CLIENT_ID_CONFLICT"}, {"message", "Client ID is in use"}}, id);
            return;
        }
        old->revoked = true;
        old->write(8, {});
        *current = &peer;
        if (owner == old) changeOwner(&peer);
    } else clients.push_back(&peer);
    peer.id = clientId;
    peer.kind = kind;
    peer.label = label;
    if (!owner) changeOwner(&peer);
    log.write("SESSION", "Client connected kind=" + peer.kind + (peer.local ? " source=local" : " source=paired") +
        (owner == &peer ? " role=controller" : " role=observer") + " clients=" + to_string(clients.size()) +
        " epoch=" + to_string(epoch));
    renderer.discover();
    const bool native = renderer.available();
    Strings renderers{"three-webgpu", "three-webgl2"};
    if (native) renderers.push_back("render-shm");
    const bool qemu = fs::is_regular_file(opts.qemu / exe("qemu"));
    Json capabilities = {{"localEngineConnected", true}, {"isElectronShell", peer.kind == "electron"},
        {"availableMcuBackends", qemu ? Strings{"qemu"} : Strings{}},
        {"canUseOpenOcd", qemu},
        {"canBridgeWslSensors", Sensors::canBridgeSensors(opts)}, {"canUseNativeRender", native},
        {"availableRenderBackends", renderers}, {"allowDirectControlInRoom", true}, {"hasWebGpu", true}, {"isSecureContext", true}};
    auto state = snapshot();
    Json welcome = {{"hostMode", opts.embedded ? "desktop-embedded" : "standalone"}, {"engineVersion", ENGINE_VERSION},
        {"enginePid", processId()}, {"engineApiVersion", 2}, {"protocolVersion", 1}, {"osPlatform", osName},
        {"capabilities", capabilities}, {"lease", lease(peer)}, {"gpus", adapters(state.at("render"))},
        {"render", state.at("render")}, {"sensors", state.at("sensors")}, {"mcuBoards", state.at("mcuBoards")},
        {"assetsLocal", assets.isLocal()}, {"assetsOverridden", assets.overridden()}, {"assetSession", peer.grant}};
    if (peer.local) welcome["systemUserName"] = userName();
    peer.send("engine.welcome", welcome, id);
    peer.send("engine.statePush", state);
    if (hil->active()) peer.send("mcu.hilStatus", hil->status());
    subscribe();
    notifyLease();
}
void Session::disconnect(Peer &peer) {
    std::lock_guard lock(gate);
    if (!std::erase(clients, &peer)) return;
    log.write("SESSION", "Client disconnected kind=" + peer.kind + " clients=" + to_string(clients.size()) +
        " epoch=" + to_string(epoch));
    if (owner == &peer) changeOwner(clients.empty() ? nullptr : clients.front());
    if (clients.empty()) detached = Clock::now();
    subscribe();
    notifyLease();
}
void Session::receive(Peer &peer, int opcode, string_view payload, string_view secret) {
    Json id;
    string type;
    std::unique_lock lock(gate);
    if (peer.revoked) return;
    try {
        if (opcode == 2) {
            auto magic = payload.size()>=4 ? load<uint32_t>(payload.data()) : 0;
            type = magic == 0x534d4943 ? "binary.smic" : magic == 0x534d4c44 ? "binary.smld" : "binary.frame";
            if (&peer != owner) rejectControl(peer, type);
            else if (type == "binary.smld") {
                try { sensors->submit(Scan::parse(View(reinterpret_cast<const uint8_t *>(payload.data()),payload.size()))); }
                catch (const std::exception &e) {
                    peer.send("engine.error",{{"code","SMLD_FRAME_ERROR"},{"message",peer.local ? e.what() : "请在引擎主机查看日志"},{"requestType",type}});
                }
            } else {
                try { sensors->camera.ingest(payload); }
                catch (const std::exception &e) {
                    peer.send("engine.error",{{"code","SMIC_FRAME_ERROR"},{"message",peer.local ? e.what() : "请在引擎主机查看日志"},{"requestType","binary.smic"}});
                }
            }
            return;
        }
        auto envelope = Json::parse(payload);
        id = field(envelope, "id", Json(nullptr));
        type = field(envelope, "type");
        auto p = field(envelope, "payload", Json::object());
        if (type == "logs.bundleRequest" && !peer.id.empty()) {
            // Local observers may export as well. Do not hold the session lock
            // across desktop file reads, and recheck revocation before replying.
            if (!peer.local) throw Forbidden();
            lock.unlock();
            auto bundle = log.bundle();
            lock.lock();
            if (!peer.revoked) peer.send("logs.bundleResponse", bundle, id);
        } else if (type == "engine.hello") hello(peer, p, id, secret);
        else dispatch(lock, peer, type, p, id);
    } catch (const Forbidden &) {
        peer.send("engine.error", {{"code", "FORBIDDEN"}, {"message", "Access denied"}, {"requestType", type}}, id);
    } catch (const std::exception &error) {
        const bool invalid = type.empty();
        const string message = invalid ? "Invalid envelope" : error.what();
        if (!invalid) log.error("WS", "HANDLER_ERROR " + message);
        peer.send("engine.error", {{"code", invalid ? "INVALID_JSON" : "HANDLER_ERROR"}, {"requestType", type},
                                  {"message", peer.local ? message : "请在引擎主机查看日志"}}, id);
    }
}
void Session::dispatch(std::unique_lock<std::mutex> &lock, Peer &peer, const string &type, const Json &p, const Json &id) {
    if (type == "engine.ping") {
        using namespace std::chrono;
        static auto start = Clock::now();
        peer.send("engine.pong", {{"serverTimeMs", duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count()},
                                 {"uptimeMs", duration_cast<milliseconds>(Clock::now() - start).count()}}, id);
        return;
    }
    if (!peer.local && type.starts_with("logs.")) throw Forbidden();
    if (peer.id.empty() || (&peer != owner && type != "control.takeover" &&
                            type != "mcu.scopeSubscribe" && type != "sensors.wslList")) {
        rejectControl(peer, type, id);
        return;
    }
    if (type == "control.takeover") {
        // Self-takeover is idempotent and must not kill the active controller's renderer or asset lease.
        if (&peer != owner) {
            changeOwner(&peer);
            notifyLease();
        }
        peer.send("engine.statePush", snapshot(), id);
        if (hil->active()) peer.send("mcu.hilStatus", hil->status());
    } else if (type == "logs.setPolicy") log.policy(p);
    else if (type == "sim.startArena") {
        const auto root = assets.root();
        const bool hadHil = wasRunning;
        hil->bind(root, field(p, "arenaId", arena), field(p, "profileId", profile), field(p, "robotId", robot));
        publishedRoot = root;
        arena = field(p, "arenaId", arena);
        profile = field(p, "profileId", profile);
        robot = field(p, "robotId", robot);
        if (hadHil) {
            wasRunning = false;
            log.write("MCU", "HIL stopped reason=arena_change");
            broadcast("mcu.hilStatus", hil->status());
        }
        bindSensors();
        resetMatch();
        log.write("ARENA", "Arena started robot=" + to_string(robot));
        auto next = snapshot();
        peer.send("engine.statePush", next, id);
        broadcast("engine.statePush", next, &peer);
    } else if (type == "sim.refereeSync") {
        require(p.is_object(), "Expected match snapshot object");
        hil->input(type,p);
        match = p;
        broadcast("engine.statePush", {{"match", match}}, &peer);
    } else if (type.starts_with("mcu.")) {
        dispatchHil(peer,type,p,id);
    } else if (type == "sim.propSync" || type == "sim.remotePoses" || type == "sim.playerAction" || type == "sim.refereeCommand") {
        hil->input(type,p);
        if (type == "sim.playerAction" || type == "sim.refereeCommand") {
            auto action = lower(field(p,"action"));
            if (action == "reset" || action == "reset_match" || action == "reset-match") resetMatch();
            else match["sequence"] = field(match,"sequence",0)+1;
            broadcast("engine.statePush",{{"match",match}});
        }
    } else if (type == "sensors.mid360Frame") {
        sensors->submit(Scan::parse(p));
    } else if (type == "sensors.configure" || type == "sensors.wslList") {
        require(p.is_object(),"Expected sensor settings");
        sensors->request({peer.grant,type,id,p,type == "sensors.configure" ? authorization : nullptr});
    } else if (type == "render.configure") {
        auto auth = authorization;
        auto root = assets.root();
        auto status = renderer.configure(lock, auth, root, p);
        if (peer.revoked || owner != &peer) return;
        peer.send("render.status", status, id);
        status.erase("ticket");
        broadcast("render.status", status, &peer);
    } else peer.send("engine.error", {{"code", "UNKNOWN_MESSAGE_TYPE"}, {"message", "Unsupported message"}, {"requestType", type}}, id);
}
std::shared_ptr<RenderTunnel> Session::claim(string_view ticket, bool local, string_view address) {
    std::lock_guard lock(gate);
    if (!owner || local != owner->local || owner->address != address) return {};
    return renderer.claim(ticket);
}
Assets::Authorize Session::controller(string_view grant, bool local) {
    std::lock_guard lock(gate);
    if (!owner || owner->local != local || !equalSecret(owner->grant, grant)) throw Forbidden();
    return [valid = authorization] { if (!*valid) throw Forbidden(); };
}
Json Session::clearCache(string_view grant) {
    std::lock_guard lock(gate);
    if (!opts.embedded && owner && (!owner->local || !equalSecret(owner->grant, grant))) throw Forbidden();
    const bool stopped = renderer.stop();
    if (stopped) {
        renderer.clearDirty();
        broadcast("render.status", renderer.status());
    }
    uintmax_t bytes = 0;
    int deleted = 0, locked = 0;
    for (const auto &dir : {opts.cache / "shaders", opts.cache / "physics"}) {
        if (!fs::is_directory(dir) || fs::is_symlink(dir)) continue;
        for (const auto &file : fs::recursive_directory_iterator(dir)) {
            if (file.is_symlink() || !file.is_regular_file()) continue;
            const auto n = file.file_size();
            std::error_code ec;
            if (fs::remove(file.path(), ec)) { bytes += n; ++deleted; }
            else ++locked;
        }
    }
    return {{"ok", !locked}, {"clearedBytes", bytes}, {"deletedFiles", deleted}, {"lockedFilesCount", locked},
        {"renderShaderCacheCleared", !locked}, {"physicsCacheCleared", !locked}, {"renderStopped", stopped},
        {"cacheDir", utf8(opts.cache)}, {"shaderCachePath", utf8(opts.cache / "shaders")}, {"restartRequired", locked > 0}};
}
size_t Session::count() { std::lock_guard lock(gate); return clients.size(); }
std::set<string> Session::paired() {
    std::lock_guard lock(gate);
    std::set<string> result;
    for (auto peer : clients) if (!peer->local) result.insert(peer->address);
    return result;
}
std::optional<string> Session::remoteController() {
    std::lock_guard lock(gate);
    if (owner && !owner->local) return owner->address;
    return {};
}
void Session::revokeRemote() {
    std::lock_guard lock(gate);
    bool revokedAny = false;
    Peer *fallbackLocal = nullptr;
    for (auto peer : clients) {
        if (!peer->local) {
            peer->revoked = true;
            revokedAny = true;
        } else if (!fallbackLocal) {
            fallbackLocal = peer;
        }
    }
    if (owner && !owner->local) {
        changeOwner(fallbackLocal);
        notifyLease();
    } else if (revokedAny) {
        sensors->peers({});
    }
}
void Session::subscribe() {
    hil->subscribe(std::any_of(clients.begin(), clients.end(), [](auto c){ return c->subscribed; }));
}
void Session::dispatchHil(Peer &peer, const string &type, const Json &p, const Json &id) {
    if (type == "mcu.scopeSubscribe") {
        peer.subscribed = field(p,"enabled",false);
        subscribe();
        return;
    }
    if (type == "mcu.vt13" || type == "mcu.triggerHit" || type == "mcu.clearCustomUi" || type == "mcu.updateConfig") {
        hil->input(type,p);
        if (type == "mcu.updateConfig" && !id.is_null()) peer.send("mcu.hilStatus",hil->status(),id);
        return;
    }
    const bool start = type == "mcu.startHil", stop = type == "mcu.stopHil";
    if (start) {
        if (field(p,"backend","qemu") != "qemu" || !fs::is_regular_file(opts.qemu / exe("qemu"))) {
            log.error("MCU", "MCU_BACKEND_UNAVAILABLE: QEMU unavailable");
            peer.send("engine.error",{{"code","MCU_BACKEND_UNAVAILABLE"},{"message","QEMU unavailable"},{"requestType",type}},id);
            return;
        }
        const auto root = assets.root();
        if (!field(p,"firmwarePath").empty()) {
            if (!peer.local) throw Forbidden();
            hil->program(root,p,false);
        }
        hil->start(root,p,match);
        if (hil->active()) {
            publishedRoot = root;
            arena = field(p,"arenaId",arena); robot = field(p,"robotId",robot); profile = field(p,"profileId",profile);
        }
    } else if (stop) {
        hil->shutdown();
        refreshAssets();
    }
    else if (type == "mcu.resetBoard") hil->resetBoard(p);
    else if (type == "mcu.loadFirmware") {
        if (!peer.local) throw Forbidden();
        hil->program(assets.root(),p,true);
    } else if (type == "mcu.openOcdToggle") hil->toggle(p);
    else { peer.send("engine.error",{{"code","UNKNOWN_MESSAGE_TYPE"},{"message","Unknown MCU request"}},id); return; }
    auto status = hil->status();
    if (start && status.contains("error")) log.error("MCU", "HIL startup failed: " + field(status,"error"));
    if (stop) log.write("MCU", "HIL stopped reason=request");
    bindSensors();
    wasRunning = hil->active();
    if (start || stop) peer.send("mcu.hilStatus",status,id);
    broadcast("mcu.hilStatus",status,(start || stop) ? &peer : nullptr);
    Json telemetry = {{"boards",status.at("boards")}};
    if (!start && !stop) peer.send("mcu.telemetry",telemetry,id);
    broadcast("mcu.telemetry",telemetry,(start || stop) ? nullptr : &peer);
}
std::set<int> Session::ports() {
    std::lock_guard lock(gate);
    auto ports = hil->debugPorts();
    if (auto port = sensors->usbPort()) ports.insert(port);
    return ports;
}
bool Session::tick() {
    std::lock_guard lock(gate);
    if (renderer.poll()) broadcast("render.status", renderer.status());
    if (auto next = renderer.activeCamera(); next != camera) {
        camera = std::move(next);
        sensors->camera.setMapping(camera);
        hil->setCamera(camera);
    }
    for (auto &reply : sensors->poll()) for (auto c : clients) {
        bool requested = reply.peer == c->grant;
        if (requested || reply.type == "sensors.status") c->send(reply.type,reply.payload,requested ? reply.id : Json(nullptr));
    }
    if (hil->active()) {
        auto pose = hil->pose();
        if (!pose.is_null()) {
            if (Clock::now() >= nextTelemetry) {
                broadcast("mcu.telemetry",{{"boards",pose.at("boards")}});
                nextTelemetry = Clock::now()+250ms;
            }
            broadcastFiltered("mcu.hilPose", pose, [](const Peer &c) { return c.subscribed; });
            pose.erase("scopeSamples");
            broadcastFiltered("mcu.hilPose", pose, [](const Peer &c) { return !c.subscribed; });
        }
        if (clients.empty() && Clock::now() >= nextIdleCheck) {
            debugActive = hil->debuggerAttached();
            nextIdleCheck = Clock::now()+250ms;
        }
        if (clients.empty() && !debugActive && !sensors->busy() && Clock::now()-detached >= 3s) hil->shutdown();
    }
    if (wasRunning && !hil->active()) {
        wasRunning = false;
        auto status = hil->status();
        if (status.contains("error")) log.error("MCU", "HIL stopped: " + field(status,"error"));
        else log.write("MCU", "HIL stopped reason=idle");
        hil->shutdown();
        bindSensors();
        broadcast("mcu.hilStatus",status);
    }
    return !clients.empty() || (hil->active() && debugActive) || sensors->busy();
}
} // namespace sm
