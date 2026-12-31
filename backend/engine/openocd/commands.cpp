#include "probe.hpp"
#include <sstream>

namespace sm {
namespace {
Strings words(string_view s, bool commands = false) {
    size_t start = 0;
    int depth = 0;
    bool quoted = false;
    Strings result;
    auto push = [&](size_t end) {
        string token = trim(s.substr(start,end-start));
        if (token.empty()) return;
        if (!commands && token.size() > 1 && ((token.front() == '{' && token.back() == '}') ||
            (token.front() == '"' && token.back() == '"'))) token = token.substr(1,token.size()-2);
        result.push_back(token);
    };
    for (size_t i = 0; i < s.size(); ++i) {
        char c = s[i];
        if (c == '"' && !depth) quoted = !quoted;
        if (quoted) continue;
        if (c == '{') ++depth;
        if (c == '}') --depth;
        if (!depth && (commands ? c == ';' || c == '\n' : std::isspace(static_cast<unsigned char>(c)))) {
            push(i); start = i+1;
        }
    }
    require(!quoted && depth == 0, "Unbalanced Tcl command");
    push(s.size());
    return result;
}
void replace(string &s, string_view key, const string &value) {
    size_t i = 0;
    while ((i = s.find(key, i)) != s.npos) {
        s.replace(i, key.size(), value);
        i += value.size();
    }
}
void append(string &text, const string &part) {
    if (!part.empty() && !text.empty()) text += '\n';
    text += part;
}
}
void Shell::checkIdentity(const string &script) {
    auto read = [&](uint32_t address) { return load<uint32_t>(probe.read(address,4).data()); };
    auto cpu = read(0xe000ed00);
    uint32_t chip = 0;
    for (auto &mem : probe.profile.at("memory")) if (mem.at("name") == "dbgmcu") chip = read(mem.at("base"));
    string uid;
    uint32_t addr = probe.profile.at("uidAddress");
    for (size_t i = 0; i < probe.profile.at("uid").size(); ++i) uid += hex(read(addr+uint32_t(i*4)),8);
    std::cerr << "EP_TARGET_ID cpuid=" << hex(cpu,8) << " idcode=" << hex(chip,8) << " uid=" << uid << '\n';
    const string key = "foreach {_ep_field _ep_value} {";
    auto pos = script.find(key);
    if (pos == script.npos) return;
    pos += key.size();
    auto list = words(script.substr(pos,script.find('}',pos)-pos));
    const std::map<string,string> facts{{"cpuid",hex(cpu & 0xff0ffff0,8)}, {"idcode",hex(chip & 0xfff,8)}, {"uid",uid}};
    for (size_t i = 0; i < list.size(); i += 2)
        require(facts.at(list[i]) == lower(list.at(i+1)), "EP_TARGET_MISMATCH " + list[i]);
}
string Shell::execute(const string &script) {
    std::lock_guard lock(mutex);
    if (script.starts_with("foreach _ep_target [target names]") || script.starts_with("if {[llength [info commands poll_interval]]}")) return {};
    const string start = "set _ep_rc [catch {";
    if (script.starts_with(start)) {
        auto end = script.find("} _ep_msg]");
        require(end != script.npos,"Bad probe command");
        auto body = trim(script.substr(start.size(),end-start.size()));
        if (script.find("EP_CONTROL_OK") == script.npos) return "EP_OK:" + execute(body);
        for (string expected : {"running", "halted"}) {
            if (body.find("curstate] ne \"" + expected + "\"") != body.npos && state() != expected)
                return "EP_CONTROL_ERROR Target is no longer " + expected;
        }
        for (string action : {"reset run", "halt", "resume"}) if (body.find(action+"; poll;") != body.npos) {
            execute(action); return "EP_CONTROL_OK " + state();
        }
        throw std::invalid_argument("Unknown probe operation");
    }
    if (script.starts_with("proc _ep_target_word ")) { checkIdentity(script); return {}; }
    if (script.find("_ep_flash_check {") != script.npos) {
        Flash flash(probe.profile);
        bool found = false;
        for (auto &part : split(script,'{')) {
            auto end = part.find('}');
            if (end == part.npos || !std::isdigit(static_cast<unsigned char>(part.front()))) continue;
            auto pair = words(part.substr(0,end));
            if (pair.size() != 2) continue;
            auto first = number(pair[0]), last = number(pair[1]);
            require(last > first && flash.contains(first,last-first),"EP_FLASH_BOUNDS_ERROR");
            found = true;
        }
        require(found,"Missing flash ranges");
        std::cerr << "EP_FLASH_BOUNDS_OK\n";
    }
    if (script.starts_with("proc ")) {
        const string key = "_ep_flash_program ";
        auto pos = script.rfind(key);
        return pos == script.npos ? "" : execute("program " + script.substr(pos+key.size()) + " verify reset exit");
    }
    if (script.starts_with("if {$_ep_poll_ok}")) return "EP_KV state " + state();
    if (script.starts_with("catch { if ")) return probe.halted() ? single("reg") : "";
    string result;
    for (auto &command : words(script,true)) {
        append(result,single(command));
        if (shutdown) break;
    }
    return result;
}
string Shell::single(string command) {
    if (command.starts_with("catch {") && command.ends_with('}')) return execute(command.substr(7,command.size()-8));
    if (command.starts_with("echo ")) {
        auto value = trim(command.substr(5));
        if (value.starts_with('[') && value.ends_with(']')) return single(value.substr(1,value.size()-2));
        if (value.starts_with('"') || value.starts_with('{')) value = words(value).at(0);
        replace(value,"[[target current] curstate]",state());
        replace(value,"[[target current] cget -endian]","little");
        replace(value,"[target current]",probe.target);
        replace(value,"[transport select]","swd"); replace(value,"[adapter name]","cmsis-dap");
        return value;
    }
    replace(command,"[target current] ","");
    replace(command,"ocd_read_memory","read_memory"); replace(command,"ocd_write_memory","write_memory");
    auto args = words(command);
    if (args.empty()) return {};
    auto &op = args[0];
    auto contains = [&](string_view word) { return std::find(args.begin(),args.end(),word) != args.end(); };
    if (op == "gdb_port" || op == "tcl_port" || op == "gdb" || op == "tcl") {
        auto &port = op.starts_with("gdb") ? gdb : tcl;
        if (args.back() == "disabled") port.reset();
        else { auto n = number(args.back()); require(n <= 65535,"Invalid port"); port = int(n); }
        return {};
    }
    static const std::set<string> setup{"init", "noinit", "bindto", "telnet_port", "telnet", "adapter", "cmsis-dap",
        "reset_config", "gdb_breakpoint_override", "configure"};
    if (setup.contains(op)) return {};
    if (op == "shutdown" || op == "exit") { shutdown = true; return {}; }
    if (op == "version") return banner;
    if (op == "target" || op == "targets") return probe.target;
    if (op == "transport") return "swd";
    if (op == "poll" || op == "curstate") return state();
    if (op == "return" || op == "set") {
        if (op == "set" && args.size() == 3 && args[1] == "_ep_sync" && args[2].starts_with("EP_SYNC_")) std::cerr << args[2] << '\n';
        return args.back();
    }
    if (op == "halt" || op == "wait_halt") probe.command(8);
    else if (op == "resume") probe.command(9);
    else if (op == "step") probe.command(11);
    else if (op == "reset") probe.reset(args.size() == 1 || args[1] == "run");
    else if (op == "reg") {
        static const Strings names{"r0","r1","r2","r3","r4","r5","r6","r7","r8","r9","r10","r11","r12","sp","lr","pc"};
        string out;
        std::optional<uint32_t> value;
        if (args.size() > 2 && args[2] != "force") value = number(args[2]);
        for (uint8_t i = 0; i < names.size(); ++i) if (args.size()==1 || args[1] == names[i])
            append(out,names[i]+" (/32): 0x"+hex(probe.reg(i,value),8));
        require(!out.empty(),"Invalid register");
        return out;
    } else if (op == "flash" && args.at(1) == "probe") return "flash size = " + to_string(Flash(probe.profile).size/1024) + " KiB";
    else if (op == "flash" && args.at(1) == "list") {
        Flash flash(probe.profile);
        return "{name flash target " + probe.target + " base 0x" + hex(flash.base,8) + " size 0x" + hex(flash.size) + "}";
    } else if (op == "program" || op == "verify_image" || op == "load_image" || (op == "flash" && args.at(1) == "write_image")) {
        size_t i = op == "flash" ? 2 : 1;
        while (args.at(i) == "erase" || args.at(i) == "unlock") ++i;
        if (op == "program") std::cerr << "** Programming Started **\n";
        probe.program(readFile(pathOf(args.at(i))),contains("verify"),contains("reset"),op == "verify_image");
        if (op == "program") { shutdown = contains("exit"); return "** Programming Finished **"; }
    } else if (op == "dump_image") {
        auto data = probe.read(number(args.at(2)),number(args.at(3)));
        auto path = fs::absolute(pathOf(args.at(1)));
        writeFile(path, data);
    } else if (op == "emberprobe_read_scatter") {
        if (args.at(1) == "version") return "1";
        string out;
        for (size_t i=1; i<args.size(); ++i) {
            auto a = words(args[i]);
            auto width = number(a.at(1));
            require(width == 8 || width == 16 || width == 32,"Bad word width");
            append(out,hexBytes(probe.read(number(a.at(0)), size_t(width/8)*number(a.at(2)))));
        }
        return out;
    } else if (op == "read_memory" || op == "mdw" || op == "mdh" || op == "mdb" ||
               op == "write_memory" || op == "mww" || op == "mwh" || op == "mwb") {
        auto address = number(args.at(1));
        bool detailed = op.ends_with("_memory");
        unsigned bits = detailed ? number(args.at(2)) : op.back()=='w' ? 32 : op.back()=='h' ? 16 : 8;
        require(bits == 8 || bits == 16 || bits == 32 || bits == 64,"Bad word width");
        size_t size = bits/8;
        if (op == "write_memory" || op.starts_with("mw")) {
            Bytes bytes;
            for (auto &v : words(args.at(detailed ? 3 : 2))) {
                auto value = number(v);
                require(bits <= 32,"Bad write width");
                for (size_t j = 0; j < size; ++j) bytes.push_back(uint8_t(value >> (8*j)));
            }
            probe.write(address,bytes);
        } else {
            auto count = detailed ? number(args.at(3)) : args.size() > 2 ? number(args[2]) : 1;
            auto bytes = probe.read(address, size*count);
            string out = detailed ? "" : "0x" + hex(address,8) + ": ";
            for (size_t i = 0; i < bytes.size(); i += size) {
                uint64_t v = 0;
                std::memcpy(&v,bytes.data()+i,size);
                if (i) out += ' ';
                if (detailed) out += "0x";
                out += hex(v,unsigned(size*2));
            }
            return out;
        }
    } else throw std::invalid_argument("Unknown virtual OpenOCD command: " + op);
    return {};
}
void tclSession(Socket &client, Shell &shell) {
    string buffer;
    std::array<char,4096> packet;
    while (!shell.shutdown) {
        auto n = client.read_some(asio::buffer(packet));
        for (size_t i = 0; i < n; ++i) {
            if (packet[i] != 0x1a) {
                require(buffer.size() < (1 << 20), "Oversize Tcl request");
                buffer += packet[i];
                continue;
            }
            string result;
            try { result = shell.execute(buffer); }
            catch (const std::exception &e) { result = "EP_ERR:" + string(e.what()); }
            buffer.clear();
            send(client,result+'\x1a');
        }
    }
}
} // namespace sm
