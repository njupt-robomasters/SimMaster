#include "hil.hpp"
#include "core/assets.hpp"
#include "core/elf.hpp"

namespace sm {
size_t Hil::boardIndex(const string &id) const {
    for (size_t i = 0; i < boards.size(); ++i) if (id.empty() || lower(boards[i].id) == lower(id)) return i;
    throw std::invalid_argument("Unknown MCU board: " + id);
}
std::set<int> Hil::debugPorts() const {
    return proxy ? std::set<int>{gdbPort,tclPort} : std::set<int>{};
}
bool Hil::debuggerAttached() const {
    if (!proxy || selected < 0) return false;
    return debugConnected(debugPorts(), {proxy->pid(), qemu->at(selected).pid()});
}
void Hil::stopDebug() {
    if (selected < 0) return;
    std::error_code ec;
    fs::remove(opts.data / "swd",ec);
    if (proxy) {
        proxy->closeInput();
        proxy->wait(300ms);
    }
    try { if (running) qemu->at(selected).select(255); }
    catch (const std::exception &e) { if (running) log.write("MCU",e.what(),true); }
    selected = -1;
    proxy.reset();
}
void Hil::startDebug() {
    require(gdbPort >= 0 && gdbPort <= 65535 && tclPort >= 0 && tclPort <= 65535, "Invalid debug port");
    auto index = boardIndex(debugBoard);
    int swd = qemu->at(index).select(0);
    require(swd > 0 && swd <= 65535,"SWD unavailable");
    selected = int(index);
    try {
        const auto dir = opts.root / "openocd_proxy";
        Strings args{"-s",utf8(dir / "scripts"),"-f","interface/simmaster.cfg", "-c","gdb_port " + to_string(gdbPort),
                     "-c","tcl_port " + to_string(tclPort)};
        Child::Env env{{"SIMMASTER_MEM_PORT",to_string(swd)}, {"SIMMASTER_CONFIG_DIR", utf8(opts.data)}};
        proxy = std::make_unique<Child>(dir / "bin" / exe("openocd"), args, env,
            [this](const string &s) { log.write("MCU",s); });
        auto end = Clock::now()+5s;
        while (proxy->running() && Clock::now() < end) {
            int tcl = 0, gdb = 0;
            for (auto &line : split(proxy->tail(),'\n')) {
                constexpr string_view start = "Info : Listening on port ";
                if (!line.starts_with(start)) continue;
                if (line.find("for tcl connections") != line.npos) tcl = std::stoi(line.substr(start.size()));
                if (line.find("for gdb connections") != line.npos) gdb = std::stoi(line.substr(start.size()));
            }
            if (tcl && gdb) {
                tclPort = tcl; gdbPort = gdb;
                atomicWrite(opts.data / "swd", to_string(swd));
                return;
            }
            std::this_thread::sleep_for(10ms);
        }
        throw std::runtime_error("OpenOCD startup failed: " + proxy->tail());
    } catch (...) { stopDebug(); throw; }
}
// Reset and debug can also be requested before the first HIL start.
void Hil::ensureBoards() {
    if (!boards.empty()) return;
    require(!boundRoot.empty() && identifier(profile), "No robot selected");
    const auto ecu = validateRobot(boundRoot / "robots" / profile, true);
    bind(boundRoot, arena, profile, robot, ecu);
}
void Hil::toggle(const Json &p) {
    if (field(p, "enabled", false)) ensureBoards();
    GateGuard lock(*this);
    string target = field(p,"enabled",false) ? boards.at(boardIndex(field(p,"boardId"))).id : "";
    stopDebug();
    debugBoard = target;
    gdbPort = field(p,"gdbPort",3333); tclPort = field(p,"tclPort",6666);
    fault.clear();
    if (running && !target.empty()) {
        try { startDebug(); }
        catch (const std::exception &e) { fault = e.what(); log.write("MCU",fault,true); }
    }
}
void Hil::resetBoard(const Json &p) {
    ensureBoards();
    GateGuard lock(*this);
    auto i = boardIndex(field(p,"boardId"));
    auto &b = boards.at(i);
    string action = lower(field(p,"action"));
    if (running) {
        auto result = qemu->at(i).select(action == "restore" ? 0xa0 : action == "clear" ? 0xc0 : 0x80);
        require(result == 1, "Board reset rejected");
        referee->resetInput();
    } else {
        FileLock lease(b.storage / ".lock");
        if (action == "restore") fs::remove(b.storage / "firmware.elf");
        if (action == "clear") {
            const auto flash = b.storage / "flash_nv.bin";
            const auto backup = b.storage / "flash_nv.bin.clearing";
            bool saved = fs::exists(flash);
            if (saved) fs::rename(flash, backup);
            try { fs::remove(b.storage / "w25q64.bin"); }
            catch (...) { if (saved) fs::rename(backup,flash); throw; }
            if (saved) fs::remove(backup);
        }
    }
    b.custom = fs::is_regular_file(b.storage / "firmware.elf");
    std::lock_guard poseLock(poseGate);
    if (!lastPose.is_null()) {
        lastPose["boards"] = telemetry();
        lastPose["customUiGraphics"] = Json::array();
        lastPose.erase("sentryCommands");
        lastPose.erase("sentryResetSequence");
    }
}
void Hil::program(const fs::path &assets, const Json &p, bool restart) {
    auto profileId = field(p,"profileId",profile);
    auto boardId = field(p,"boardId");
    require(!assets.empty() && identifier(profileId) && identifier(boardId), "Invalid board selection");
    auto root = assets / "robots" / profileId;
    const auto ecu = validateRobot(root, true);
    auto &list = ecu.at("boards");
    auto it = std::find_if(list.begin(),list.end(),[&](auto &b){return lower(field(b,"boardId")) == lower(boardId);});
    require(it != list.end(), "Unknown firmware target");
    Board target(opts,root,*it);
    auto path = pathOf(field(p,"firmwarePath"));
    require(fs::is_regular_file(path) && fs::file_size(path) <= 16*1024*1024, "Invalid firmware path or size");
    auto elf = readFile(path);
    Flash(target.manifest).segments(elf);
    restart &= running;
    if (profile != profileId || boards.empty() || boundRoot != assets) bind(assets,arena,profileId,robot,ecu);
    else stop();
    {
        FileLock lease(target.storage / ".lock");
        atomicWrite(target.storage / "firmware.elf",elf);
    }
    auto &b = boards.at(boardIndex(boardId));
    b.custom = true;
    if (field(p,"mips",0) > 0) b.budget = p.at("mips");
    if (restart) {
        auto params = startParams;
        params["profileId"] = profile;
        start(assets,params,match);
    }
}
} // namespace sm
