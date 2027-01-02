#include "probe.hpp"
#include <cerrno>

namespace sm {
namespace {
using Blocks = std::vector<std::pair<uint32_t, string>>;

int hexDigit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

string memoryMap(const Json &profile) {
    string result = "<memory-map>";
    auto start = Flash(profile).base;
    for (auto &kb : profile.at("sectorSizesKiB")) {
        uint32_t size = kb.get<uint32_t>() * 1024;
        result += "<memory type=\"flash\" start=\"0x" + hex(start) + "\" length=\"0x" + hex(size) +
                  "\"><property name=\"blocksize\">0x" + hex(size) + "</property></memory>";
        start += size;
    }
    for (auto &region : profile.at("memory")) {
        if (!field(region, "ram", false) && !field(region, "readOnly", false)) continue;
        string type = field(region, "readOnly", false) ? "rom" : "ram";
        result += "<memory type=\"" + type + "\" start=\"0x" + hex(region.at("base")) + "\" length=\"0x" + hex(region.at("size")) + "\"/>";
    }
    return result + "</memory-map>";
}

// Each RSP block keeps its physical load address. Gaps between segments are not erase requests.
string buildElf(const Blocks &blocks, uint32_t base) {
    require(blocks.size() <= 65535, "Too many flash blocks");
    string elf(52 + blocks.size() * 32, '\0');
    elf.replace(0, 7, "\x7f" "ELF\1\1\1", 7);
    auto put = [&](size_t offset, uint32_t value) { store(elf.data() + offset, value); };
    put(16, 40u << 16 | 2); put(20, 1); put(28, 52); put(40, 32u << 16 | 52); put(44, uint32_t(blocks.size()));
    size_t header = 52;
    for (auto &[address, bytes] : blocks) {
        put(header, 1); put(header + 4, uint32_t(elf.size()));
        put(header + 8, address); put(header + 12, address);
        put(header + 16, uint32_t(bytes.size())); put(header + 20, uint32_t(bytes.size())); put(header + 24, 5);
        if (address == base && bytes.size() >= 8) put(24, load<uint32_t>(bytes.data() + 4));
        elf.append(bytes);
        header += 32;
    }
    return elf;
}

struct RspPacket {
    string raw;
    bool badChecksum = false;
};

class BufferedSocket {
    Socket &socket;
    std::array<char, 8192> buf{};
    size_t pos = 0, len = 0;

    void fill(const std::atomic<bool> &shutdown, int timeoutMs) {
        auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
        while (!shutdown.load(std::memory_order_relaxed)) {
            fd_set read;
            FD_ZERO(&read);
            auto fd = socket.native_handle();
#ifndef _WIN32
            require(fd < FD_SETSIZE, "GDB socket out of range");
#endif
            FD_SET(fd, &read);
            auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - Clock::now()).count();
            if (remaining <= 0) throw std::runtime_error("GDB packet timeout");
            auto waitMs = std::min<int64_t>(remaining, 100);
            timeval tv{long(waitMs / 1000), long((waitMs % 1000) * 1000)};
            int r = ::select(int(fd + 1), &read, nullptr, nullptr, &tv);
            if (r < 0) {
#ifndef _WIN32
                if (errno == EINTR) continue;
#endif
                throw std::runtime_error("GDB socket wait failed");
            }
            if (r == 0) continue;
            len = socket.read_some(asio::buffer(buf));
            pos = 0;
            require(len > 0, "GDB peer closed");
            return;
        }
        throw std::runtime_error("GDB session shutdown");
    }

    char nextByte(const std::atomic<bool> &shutdown, int timeoutMs) {
        if (pos == len) fill(shutdown, timeoutMs);
        return buf[pos++];
    }

public:
    explicit BufferedSocket(Socket &socket) : socket(socket) {}
    bool hasBuffered() const { return pos < len; }

    RspPacket readPacket(const std::atomic<bool> &shutdown, int timeoutMs = 5000) {
        char ch = nextByte(shutdown, timeoutMs);
        if (ch != '$') return {string(1, ch), false};
        string data(1, ch);
        uint8_t sum = 0;
        while (data.size() < 1024 * 1024) {
            ch = nextByte(shutdown, timeoutMs);
            data += ch;
            if (ch != '#') {
                sum += uint8_t(ch);
                continue;
            }
            char c1 = nextByte(shutdown, timeoutMs);
            char c2 = nextByte(shutdown, timeoutMs);
            data += c1;
            data += c2;
            int hi = hexDigit(c1), lo = hexDigit(c2);
            bool bad = hi < 0 || lo < 0 || uint8_t((hi << 4) | lo) != sum;
            return {std::move(data), bad};
        }
        throw std::runtime_error("Oversized GDB packet");
    }
};

struct Relay {
    Socket &client, &target;
    Shell &shell;
    BufferedSocket clientBuf{client};
    BufferedSocket targetBuf{target};
    Blocks blocks;
    unsigned pendingLocalAcks = 0;
    string lastLocalReply;
    bool noAck = false, supported = false;
    size_t written = 0;

    void reply(string_view payload) {
        uint8_t sum = 0;
        for (auto c : payload) sum += uint8_t(c);
        lastLocalReply = "$" + string(payload) + "#" + hex(sum, 2);
        send(client, lastLocalReply);
        if (!noAck) ++pendingLocalAcks;
    }

    void process(string_view body) {
        if (body.starts_with("qRcmd,")) {
            string text;
            require((body.size() - 6) % 2 == 0, "Malformed qRcmd hex");
            for (size_t i = 6; i < body.size(); i += 2) text += char(number(body.substr(i, 2), 16));
            string line = shell.execute(text, true);
            if (!line.empty()) reply("O" + hexBytes(line + "\n"));
        } else if (body.starts_with("qXfer:memory-map:read::")) {
            auto map = memoryMap(shell.probe.profile);
            auto range = split(body.substr(body.rfind(':') + 1), ',');
            size_t start = number(range.at(0), 16), length = number(range.at(1), 16);
            if (start >= map.size()) reply("l");
            else reply((start + length >= map.size() ? "l" : "m") + map.substr(start, length));
            return;
        } else if (body.starts_with("vFlashErase:")) {
            blocks.clear();
            written = 0;
        } else if (body.starts_with("vFlashWrite:")) {
            auto i = body.find(':', 12);
            require(i != body.npos, "Missing flash address");
            auto address = number(body.substr(12, i - 12), 16);
            string bytes;
            for (++i; i < body.size(); ++i) bytes += body[i] == '}' ? char(body.at(++i) ^ 32) : body[i];
            const Flash flash(shell.probe.profile);
            require(flash.contains(address, bytes.size()) && written + bytes.size() <= flash.size && blocks.size() < 65535,
                    "vFlash outside chip");
            written += bytes.size();
            blocks.emplace_back(address, std::move(bytes));
        } else if (body == "vFlashDone") {
            if (!blocks.empty()) shell.probe.program(buildElf(blocks, Flash(shell.probe.profile).base), true, false);
            blocks.clear();
            written = 0;
        } else {
            reply("");
            return;
        }
        reply("OK");
    }

    void fromClient(const RspPacket &pkt) {
        const auto &data = pkt.raw;
        if (data.front() != '$') {
            char ch = data.front();
            if (ch == 3) {
                send(target, data);
            } else if (ch == '+') {
                if (pendingLocalAcks > 0) --pendingLocalAcks;
                else send(target, data);
            } else if (ch == '-') {
                if (pendingLocalAcks > 0 && !lastLocalReply.empty()) send(client, lastLocalReply);
                else send(target, data);
            } else {
                send(target, data);
            }
            return;
        }
        if (pkt.badChecksum) {
            if (!noAck) send(client, "-");
            return;
        }
        if (noAck) pendingLocalAcks = 0;
        auto body = string_view(data).substr(1, data.size() - 4);
        if (body.starts_with("vCont;") || body.starts_with('c') || body.starts_with('s')) shell.probe.command(13);
        const bool isLocal = body.starts_with("qSupported") || body == "QStartNoAckMode" || body.starts_with("qRcmd,") ||
                             body.starts_with("vFlash") || body.starts_with("qXfer:memory-map:read::");
        if (!isLocal) {
            send(target, data);
            return;
        }
        if (!noAck) send(client, "+");
        if (body.starts_with("qSupported") || body == "QStartNoAckMode") {
            send(target, data);
            int nacks = 0;
            for (;;) {
                auto p = targetBuf.readPacket(shell.shutdown);
                if (p.raw == "-") {
                    require(++nacks <= 3, "GDB target NACKed handshake");
                    send(target, data);
                    continue;
                }
                if (p.raw.front() != '$') continue;
                if (p.badChecksum) {
                    if (!noAck) send(target, "-");
                    continue;
                }
                if (!noAck) send(target, "+");
                auto response = p.raw.substr(1, p.raw.size() - 4);
                if (response.starts_with("S05") || response.starts_with("T05")) continue;
                if (body == "QStartNoAckMode") {
                    reply(response);
                    noAck = response == "OK";
                } else {
                    supported = true;
                    if (response.find("qXfer:memory-map:read+") == response.npos) response += ";qXfer:memory-map:read+";
                    reply(response);
                }
                return;
            }
        }
        try { process(body); }
        catch (const std::exception &e) {
            std::cerr << "Error: " << e.what() << '\n';
            reply("E01");
        }
    }

    void fromTarget(const RspPacket &pkt) {
        if (pkt.badChecksum) {
            if (!noAck) send(target, "-");
            return;
        }
        if (!supported && (pkt.raw.starts_with("$S") || pkt.raw.starts_with("$T"))) {
            if (!noAck) send(target, "+");
        } else {
            send(client, pkt.raw);
        }
    }

    void loop() {
        while (!shell.shutdown) {
            if (targetBuf.hasBuffered()) {
                fromTarget(targetBuf.readPacket(shell.shutdown));
                continue;
            }
            if (clientBuf.hasBuffered()) {
                fromClient(clientBuf.readPacket(shell.shutdown));
                continue;
            }
            fd_set read;
            FD_ZERO(&read);
            auto a = client.native_handle(), b = target.native_handle();
#ifndef _WIN32
            require(a < FD_SETSIZE && b < FD_SETSIZE, "GDB socket out of range");
#endif
            FD_SET(a, &read);
            FD_SET(b, &read);
            timeval timeout{0, 100000};
            int result = ::select(int(std::max(a, b) + 1), &read, nullptr, nullptr, &timeout);
            if (result < 0) {
#ifndef _WIN32
                if (errno == EINTR) continue;
#endif
                return;
            }
            if (result == 0) continue;
            if (FD_ISSET(b, &read)) fromTarget(targetBuf.readPacket(shell.shutdown));
            if (FD_ISSET(a, &read)) fromClient(clientBuf.readPacket(shell.shutdown));
        }
    }
};
} // namespace

void gdbSession(Socket &client, Shell &shell) {
    bool expected = false;
    if (!shell.gdbBusy.compare_exchange_strong(expected, true, std::memory_order_acq_rel)) return;
    struct BusyGuard {
        std::atomic<bool> &flag;
        ~BusyGuard() { flag.store(false, std::memory_order_release); }
    } busyGuard{shell.gdbBusy};

    timeouts(client, 5000);
    int port = shell.probe.startGdb();
    struct StubGuard {
        Probe &probe;
        ~StubGuard() {
            try { probe.command(12); } catch (...) {}
        }
    } stubGuard{shell.probe};

    auto target = connectTo(port);
    timeouts(target, 5000);
    Relay{client, target, shell}.loop();
}
} // namespace sm
