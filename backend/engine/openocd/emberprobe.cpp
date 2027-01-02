#include "emberprobe.hpp"
#include <map>

namespace sm::emberprobe {
namespace {
void checkIdentity(Probe &probe, const string &script) {
    auto readWord = [&](uint32_t address) { return load<uint32_t>(probe.read(address, 4).data()); };
    auto cpu = readWord(0xe000ed00);
    uint32_t chip = 0;
    for (auto &mem : probe.profile.at("memory")) {
        if (mem.at("name") == "dbgmcu") chip = readWord(mem.at("base"));
    }
    string uid;
    uint32_t addr = probe.profile.at("uidAddress");
    for (size_t i = 0; i < probe.profile.at("uid").size(); ++i) {
        uid += hex(readWord(addr + uint32_t(i * 4)), 8);
    }
    std::cerr << "EP_TARGET_ID cpuid=" << hex(cpu, 8) << " idcode=" << hex(chip, 8) << " uid=" << uid << '\n';
    const string key = "foreach {_ep_field _ep_value} {";
    auto pos = script.find(key);
    if (pos == script.npos) return;
    pos += key.size();
    auto close = script.find('}', pos);
    require(close != script.npos, "Malformed target identity check");
    auto list = tclWords(script.substr(pos, close - pos));
    require(list.size() % 2 == 0, "Malformed target identity list");
    const std::map<string, string> facts{
        {"cpuid", hex(cpu & 0xff0ffff0, 8)},
        {"idcode", hex(chip & 0xfff, 8)},
        {"uid", uid},
    };
    for (size_t i = 0; i < list.size(); i += 2) {
        require(facts.contains(list[i]) && facts.at(list[i]) == lower(list[i + 1]), "EP_TARGET_MISMATCH " + list[i]);
    }
}
} // namespace

bool describe(const string &command, int port, std::ostream &out) {
    if (!command.starts_with("puts EP_PROFILE_BEGIN")) return false;
    out << "EP_PROFILE_BEGIN\n";
    for (auto &s : Strings{"adapter driver cmsis-dap", "cmsis-dap backend tcp", "cmsis-dap tcp host 127.0.0.1",
                           "cmsis-dap tcp port " + to_string(port), "transport select swd"}) {
        if (!port && s.starts_with("cmsis-dap tcp port")) continue;
        out << "EP_PROFILE_WORD=";
        for (unsigned char c : s) out << (c == ' ' ? ":" : hex(c, 6));
        out << '\n';
    }
    out << "EP_PROFILE_END\n";
    return true;
}

std::optional<string> intercept(Shell &shell, const string &script, bool network) {
    if (script.starts_with("foreach _ep_target [target names]") ||
        script.starts_with("if {[llength [info commands poll_interval]]}")) {
        return string{};
    }
    const string start = "set _ep_rc [catch {";
    if (script.starts_with(start)) {
        auto end = script.find("} _ep_msg]");
        require(end != script.npos, "Bad probe command");
        auto body = trim(script.substr(start.size(), end - start.size()));
        if (script.find("EP_CONTROL_OK") == script.npos) {
            try {
                return "EP_OK:" + shell.execute(body, network);
            } catch (const std::exception &e) {
                return "EP_ERR:" + string(e.what());
            }
        }
        for (string expected : {"running", "halted"}) {
            if (body.find("curstate] ne \"" + expected + "\"") != body.npos && shell.state() != expected) {
                return "EP_CONTROL_ERROR Target is no longer " + expected;
            }
        }
        for (string action : {"reset run", "halt", "resume"}) {
            if (body.find(action + "; poll;") != body.npos) {
                shell.execute(action, network);
                return "EP_CONTROL_OK " + shell.state();
            }
        }
        return "EP_ERR:Unknown probe operation";
    }
    if (script.starts_with("proc _ep_target_word ")) {
        checkIdentity(shell.probe, script);
        return string{};
    }
    if (script.find("_ep_flash_check {") != script.npos) {
        Flash flash(shell.probe.profile);
        bool found = false;
        for (auto &part : split(script, '{')) {
            auto end = part.find('}');
            if (end == part.npos || !std::isdigit(static_cast<unsigned char>(part.front()))) continue;
            auto pair = tclWords(part.substr(0, end));
            if (pair.size() != 2) continue;
            auto first = number(pair[0]), last = number(pair[1]);
            require(last > first && flash.contains(first, last - first), "EP_FLASH_BOUNDS_ERROR");
            found = true;
        }
        require(found, "Missing flash ranges");
        std::cerr << "EP_FLASH_BOUNDS_OK\n";
    }
    if (script.starts_with("proc ")) {
        const string key = "_ep_flash_program ";
        auto pos = script.rfind(key);
        return pos == script.npos ? string{} : shell.execute("program " + script.substr(pos + key.size()) + " verify reset exit", network);
    }
    if (script.starts_with("if {$_ep_poll_ok}")) return "EP_KV state " + shell.state();
    if (script.starts_with("catch { if ")) return shell.probe.halted() ? shell.execute("reg", network) : string{};
    return std::nullopt;
}

bool interceptSet(const Strings &args, std::ostream &out) {
    if (args.size() == 3 && args[1] == "_ep_sync" && args[2].starts_with("EP_SYNC_")) {
        out << args[2] << '\n';
        return true;
    }
    return false;
}

string readScatter(Probe &probe, const Strings &args) {
    if (args.at(1) == "version") return "1";
    string out;
    for (size_t i = 1; i < args.size(); ++i) {
        auto a = tclWords(args[i]);
        auto width = number(a.at(1));
        require(width == 8 || width == 16 || width == 32, "Bad word width");
        appendLine(out, hexBytes(probe.read(number(a.at(0)), size_t(width / 8) * number(a.at(2)))));
    }
    return out;
}

} // namespace sm::emberprobe
