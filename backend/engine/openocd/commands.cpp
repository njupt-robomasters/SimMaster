#include "probe.hpp"
#include "emberprobe.hpp"
#include <cerrno>
#include <cstdlib>
#include <set>

namespace sm {
namespace {
void replaceAll(string &s, string_view key, const string &value) {
    size_t i = 0;
    while ((i = s.find(key, i)) != s.npos) {
        s.replace(i, key.size(), value);
        i += value.size();
    }
}
bool hasSymlinkComponent(const fs::path &root, const fs::path &target) {
    std::error_code ec;
    fs::path cur = root;
    if (fs::is_symlink(cur, ec)) return true;
    auto rel = target.lexically_relative(root);
    for (const auto &part : rel) {
        if (part.empty() || part == ".") continue;
        cur /= part;
        if (fs::is_symlink(cur, ec)) return true;
    }
    return false;
}
bool withinDir(const fs::path &root, const fs::path &candidate) {
    auto rel = candidate.lexically_relative(root);
    if (rel.empty() || rel.is_absolute()) return false;
    auto first = *rel.begin();
    return first != "." && first != "..";
}
} // namespace

Strings tclWords(string_view s, bool commands) {
    size_t start = 0;
    int depth = 0;
    bool quoted = false;
    Strings result;
    auto push = [&](size_t end) {
        string token = trim(s.substr(start, end - start));
        if (token.empty()) return;
        if (!commands && token.size() > 1 && ((token.front() == '{' && token.back() == '}') ||
            (token.front() == '"' && token.back() == '"'))) {
            token = token.substr(1, token.size() - 2);
        }
        result.push_back(token);
    };
    for (size_t i = 0; i < s.size(); ++i) {
        char c = s[i];
        if (c == '"' && !depth) quoted = !quoted;
        if (quoted) continue;
        if (c == '{') ++depth;
        if (c == '}') --depth;
        if (!depth && (commands ? c == ';' || c == '\n' : std::isspace(static_cast<unsigned char>(c)))) {
            push(i);
            start = i + 1;
        }
    }
    require(!quoted && depth == 0, "Unbalanced Tcl command");
    push(s.size());
    return result;
}

void appendLine(string &text, const string &part) {
    if (!part.empty() && !text.empty()) text += '\n';
    text += part;
}

fs::path resolveDumpPath(const fs::path &configDir, string_view raw, bool network) {
    require(!raw.empty() && raw.find('\0') == raw.npos, "Invalid dump path");
    auto input = pathOf(raw);
    if (!network) return fs::absolute(input);
    require(!configDir.empty(), "Dump directory is unavailable");
    auto dumpBase = fs::absolute(configDir / "dumps");
    std::error_code ec;
    fs::create_directories(dumpBase, ec);
    auto dumpRoot = fs::weakly_canonical(dumpBase);
    auto candidate = input.is_absolute() ? fs::weakly_canonical(input)
                                         : fs::weakly_canonical(dumpRoot / input);
    require(withinDir(dumpRoot, candidate), "dump_image path outside allowed dumps directory");
    require(!hasSymlinkComponent(dumpRoot, candidate), "dump_image rejects symlink paths");
    return candidate;
}

fs::path resolveImagePath(const fs::path &configDir, string_view raw, bool network) {
    require(!raw.empty() && raw.find('\0') == raw.npos, "Invalid firmware image path");
    auto candidate = fs::absolute(pathOf(raw));
    if (!network) return candidate;
    std::error_code ec;
    require(lower(utf8(candidate.extension())) == ".elf", "Network firmware commands only accept .elf files");
    require(!fs::is_symlink(candidate, ec), "Firmware image must not be a symlink");
    require(fs::is_regular_file(candidate, ec), "Firmware image not found");
    auto size = fs::file_size(candidate, ec);
    require(!ec && size <= 16u * 1024u * 1024u, "Firmware too large");
    if (auto allowDir = std::getenv("SIMMASTER_OPENOCD_IMAGE_DIR"); allowDir && *allowDir) {
        auto root = fs::weakly_canonical(fs::absolute(pathOf(allowDir)));
        auto canon = fs::weakly_canonical(candidate);
        require(withinDir(root, canon) && !hasSymlinkComponent(root, canon),
                "Firmware image path outside allowed directory");
    }
    (void)configDir;
    return candidate;
}

string Shell::execute(const string &script, bool network) {
    std::lock_guard lock(mutex);
    if (auto adapted = emberprobe::intercept(*this, script, network)) return *adapted;
    string result;
    for (auto &command : tclWords(script, true)) {
        appendLine(result, single(command, network));
        if (shutdown) break;
    }
    return result;
}

string Shell::single(string command, bool network) {
    if (command.starts_with("catch {") && command.ends_with('}')) {
        return execute(command.substr(7, command.size() - 8), network);
    }
    if (command.starts_with("echo ")) {
        auto value = trim(command.substr(5));
        if (value.starts_with('[') && value.ends_with(']')) return single(value.substr(1, value.size() - 2), network);
        if (value.starts_with('"') || value.starts_with('{')) value = tclWords(value).at(0);
        replaceAll(value, "[[target current] curstate]", state());
        replaceAll(value, "[[target current] cget -endian]", "little");
        replaceAll(value, "[target current]", probe.target);
        replaceAll(value, "[transport select]", "swd");
        replaceAll(value, "[adapter name]", "cmsis-dap");
        return value;
    }
    replaceAll(command, "[target current] ", "");
    replaceAll(command, "ocd_read_memory", "read_memory");
    replaceAll(command, "ocd_write_memory", "write_memory");
    auto args = tclWords(command);
    if (args.empty()) return {};
    auto &op = args[0];
    auto contains = [&](string_view word) { return std::find(args.begin(), args.end(), word) != args.end(); };
    if (op == "gdb_port" || op == "tcl_port" || op == "gdb" || op == "tcl") {
        auto &port = op.starts_with("gdb") ? gdb : tcl;
        if (args.back() == "disabled") port.reset();
        else {
            auto n = number(args.back());
            require(n <= 65535, "Invalid port");
            port = int(n);
        }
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
        if (op == "set") emberprobe::interceptSet(args, std::cerr);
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
        for (uint8_t i = 0; i < names.size(); ++i) {
            if (args.size() == 1 || args[1] == names[i]) {
                appendLine(out, names[i] + " (/32): 0x" + hex(probe.reg(i, value), 8));
            }
        }
        require(!out.empty(), "Invalid register");
        return out;
    } else if (op == "flash" && args.at(1) == "probe") {
        return "flash size = " + to_string(Flash(probe.profile).size / 1024) + " KiB";
    } else if (op == "flash" && args.at(1) == "list") {
        Flash flash(probe.profile);
        return "{name flash target " + probe.target + " base 0x" + hex(flash.base, 8) + " size 0x" + hex(flash.size) + "}";
    } else if (op == "program" || op == "verify_image" || op == "load_image" || (op == "flash" && args.at(1) == "write_image")) {
        size_t i = op == "flash" ? 2 : 1;
        while (args.at(i) == "erase" || args.at(i) == "unlock") ++i;
        auto imagePath = resolveImagePath(configDir, args.at(i), network);
        if (op == "program") std::cerr << "** Programming Started **\n";
        probe.program(readFile(imagePath), contains("verify"), contains("reset"), op == "verify_image");
        if (op == "program") {
            shutdown = contains("exit");
            return "** Programming Finished **";
        }
    } else if (op == "dump_image") {
        auto path = resolveDumpPath(configDir, args.at(1), network);
        auto data = probe.read(number(args.at(2)), number(args.at(3)));
        writeFile(path, data);
    } else if (op == "emberprobe_read_scatter" || op == "read_scatter") {
        return emberprobe::readScatter(probe, args);
    } else if (op == "read_memory" || op == "mdw" || op == "mdh" || op == "mdb" ||
               op == "write_memory" || op == "mww" || op == "mwh" || op == "mwb") {
        auto address = number(args.at(1));
        bool detailed = op.ends_with("_memory");
        unsigned bits = detailed ? number(args.at(2)) : op.back() == 'w' ? 32 : op.back() == 'h' ? 16 : 8;
        require(bits == 8 || bits == 16 || bits == 32 || bits == 64, "Bad word width");
        size_t size = bits / 8;
        if (op == "write_memory" || op.starts_with("mw")) {
            Bytes bytes;
            for (auto &v : tclWords(args.at(detailed ? 3 : 2))) {
                auto value = number(v);
                require(bits <= 32, "Bad write width");
                for (size_t j = 0; j < size; ++j) bytes.push_back(uint8_t(value >> (8 * j)));
            }
            probe.write(address, bytes);
        } else {
            auto count = detailed ? number(args.at(3)) : args.size() > 2 ? number(args[2]) : 1;
            auto bytes = probe.read(address, size * count);
            string out = detailed ? "" : "0x" + hex(address, 8) + ": ";
            for (size_t i = 0; i < bytes.size(); i += size) {
                uint64_t v = 0;
                std::memcpy(&v, bytes.data() + i, size);
                if (i) out += ' ';
                if (detailed) out += "0x";
                out += hex(v, unsigned(size * 2));
            }
            return out;
        }
    } else {
        throw std::invalid_argument("Unknown virtual OpenOCD command: " + op);
    }
    return {};
}

void tclSession(Socket &client, Shell &shell) {
    timeouts(client, 5000);
    string buffer;
    std::array<char, 4096> packet;
    while (!shell.shutdown) {
        fd_set read;
        FD_ZERO(&read);
        auto fd = client.native_handle();
#ifndef _WIN32
        require(fd < FD_SETSIZE, "Tcl socket out of range");
#endif
        FD_SET(fd, &read);
        timeval timeout{0, 100000};
        int ready = ::select(int(fd + 1), &read, nullptr, nullptr, &timeout);
        if (ready < 0) {
#ifndef _WIN32
            if (errno == EINTR) continue;
#endif
            return;
        }
        if (ready == 0) continue;
        auto n = client.read_some(asio::buffer(packet));
        for (size_t i = 0; i < n; ++i) {
            if (packet[i] != 0x1a) {
                require(buffer.size() < (1 << 20), "Oversize Tcl request");
                buffer += packet[i];
                continue;
            }
            string result;
            try { result = shell.execute(buffer, true); }
            catch (const std::exception &e) { result = "Error: " + string(e.what()); }
            buffer.clear();
            send(client, result + '\x1a');
        }
    }
}
} // namespace sm
