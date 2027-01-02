#pragma once
#include "mcu/wire.hpp"
#include "core/elf.hpp"

namespace sm {
inline constexpr auto banner = "Open On-Chip Debugger 0.12.0 (SimMaster)";
uint32_t number(string_view s, int base = 10);
string hex(uint64_t value, unsigned width = 0);
string hexBytes(string_view value);
Strings tclWords(string_view s, bool commands = false);
void appendLine(string &text, const string &part);
fs::path resolveDumpPath(const fs::path &configDir, string_view raw, bool network);
fs::path resolveImagePath(const fs::path &configDir, string_view raw, bool network);

class Probe {
    Socket socket;
    std::mutex mutex;
    string readText();
    void exchange(uint8_t opcode, View data = {});
public:
    Json profile;
    string target;
    explicit Probe(int port, const fs::path &boardsDir = {});
    bool halted();
    bool tryCheckAlive();
    void command(uint8_t opcode);
    void reset(bool run);
    int startTcl(uint16_t port, uint16_t fallback);
    int startGdb();
    uint32_t reg(uint8_t id, std::optional<uint32_t> value);
    string read(uint32_t address, size_t count);
    void write(uint32_t address, View bytes);
    void program(string_view elf, bool verify, bool run, bool verifyOnly = false);
};
class Shell {
    std::recursive_mutex mutex;
    string single(string command, bool network);
public:
    Probe &probe;
    fs::path configDir;
    std::optional<int> gdb{3333}, tcl{6666};
    std::atomic<bool> shutdown{false};
    std::atomic<bool> gdbBusy{false};
    explicit Shell(Probe &probe, fs::path configDir = {}) : probe(probe), configDir(std::move(configDir)) {}
    string execute(const string &script, bool network = false);
    string state() { return probe.halted() ? "halted" : "running"; }
};
void gdbSession(Socket &client, Shell &shell);
void tclSession(Socket &client, Shell &shell);
} // namespace sm
