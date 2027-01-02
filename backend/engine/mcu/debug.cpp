#include "hil.hpp"
#include "core/assets.hpp"
#include "core/elf.hpp"

namespace sm {
size_t Hil::boardIndex(const string &id) const {
    for (size_t i = 0; i < boards.size(); ++i) if (id.empty() || lower(boards[i].id) == lower(id)) return i;
    throw std::invalid_argument("Unknown MCU board: " + id);
}
std::set<int> Hil::debugPorts() const {
    return {};
}
bool Hil::debuggerAttached() {
    std::set<int> ports;
    std::vector<int> pids;
    {
        std::lock_guard slock(stateGate);
        if (!snap.gdbListening) return false;
        ports = snap.debugPorts;
        pids = snap.debugPids;
    }
    const bool attached = !ports.empty() && debugConnected(ports, pids);
    {
        std::lock_guard slock(stateGate);
        if (snap.gdbListening) snap.gdbAttached = attached;
    }
    return attached;
}
void Hil::stopDebugLocked() {
    if (selected < 0 && swdPort == 0) return;
    std::error_code ec;
    fs::remove(opts.data / "swd", ec);
    const int prevSelected = std::exchange(selected, -1);
    swdPort = 0;
    {
        std::lock_guard slock(stateGate);
        snap.gdbListening = false;
        snap.gdbAttached = false;
        snap.debugPorts.clear();
        snap.debugPids.clear();
    }
    if (prevSelected >= 0 && running && qemu) {
        try { qemu->at(prevSelected).select(255); }
        catch (const std::exception &e) { if (running) log.write("MCU", e.what(), true); }
    }
}
void Hil::stopDebug() {
    std::lock_guard dlock(debugGate);
    stopDebugLocked();
}
void Hil::startDebugLocked() {
    const auto index = boardIndex(debugBoard);
    const int swd = qemu->at(index).select(0);
    require(swd > 0 && swd <= 65535, "SWD unavailable");
    selected = int(index);
    swdPort = swd;
    try {
        const int qemuPid = qemu->at(index).pid();
        atomicWrite(opts.data / "swd", to_string(swd));
        {
            std::lock_guard slock(stateGate);
            snap.debugBoard = debugBoard;
            snap.gdbPort = 0;
            snap.tclPort = 0;
            snap.gdbListening = true;
            snap.gdbAttached = false;
            snap.debugPorts = {swd};
            snap.debugPids = {qemuPid};
        }
    } catch (...) {
        stopDebugLocked();
        throw;
    }
}
void Hil::startDebug() {
    std::lock_guard dlock(debugGate);
    startDebugLocked();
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
    // Subprocess start/stop runs under debugGate OUTSIDE Hil::gate so toggling OpenOCD
    // never stalls the 1 kHz HIL simulation loop for up to 5 seconds.
    std::lock_guard dlock(debugGate);
    const string target = field(p, "enabled", false) ? boards.at(boardIndex(field(p, "boardId"))).id : "";
    stopDebugLocked();
    debugBoard = target;
    fault.clear();
    {
        std::lock_guard slock(stateGate);
        snap.debugBoard = debugBoard;
        snap.gdbPort = 0;
        snap.tclPort = 0;
        snap.fault.clear();
    }
    if (running && !target.empty()) {
        try { startDebugLocked(); }
        catch (const std::exception &e) {
            fault = e.what();
            log.write("MCU", fault, true);
        }
    }
    publishSnapshot();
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
    {
        std::lock_guard poseLock(poseGate);
        if (!lastPose.is_null()) {
            lastPose["boards"] = telemetry();
            lastPose["customUiGraphics"] = Json::array();
            lastPose.erase("sentryCommands");
            lastPose.erase("sentryResetSequence");
        }
    }
    publishSnapshot();
}
void Hil::program(const fs::path &assets, const Json &p, bool restart) {
    auto profileId = field(p,"profileId",profile);
    auto boardId = field(p,"boardId");
    require(!assets.empty() && identifier(profileId) && identifier(boardId), "Invalid board selection");
    const int requestedMips = field(p, "mips", 0);
    if (requestedMips != 0) validateMips(requestedMips);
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
    const bool sameProfile = (profile == profileId && boundRoot == assets);
    restart &= running && sameProfile;
    if (sameProfile) stop();
    {
        FileLock lease(target.storage / ".lock");
        atomicWrite(target.storage / "firmware.elf",elf);
    }
    if (sameProfile && !boards.empty()) {
        auto &b = boards.at(boardIndex(boardId));
        b.custom = true;
        if (requestedMips > 0) b.budget = requestedMips;
        publishSnapshot();
    }
    if (restart) {
        auto params = startParams;
        params["profileId"] = profile;
        start(assets,params,match);
    }
}
} // namespace sm
