#include "probe.hpp"

namespace sm {
namespace {
using Blocks = std::vector<std::pair<uint32_t, string>>;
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
        if (!field(region,"ram",false) && !field(region,"readOnly",false)) continue;
        string type = field(region,"readOnly",false) ? "rom" : "ram";
        result += "<memory type=\"" + type + "\" start=\"0x" + hex(region.at("base")) + "\" length=\"0x" + hex(region.at("size")) + "\"/>";
    }
    return result + "</memory-map>";
}
// Each RSP block keeps its physical load address. Gaps between segments are not erase requests.
string buildElf(const Blocks &blocks, uint32_t base) {
    require(blocks.size() <= 65535, "Too many flash blocks");
    string elf(52 + blocks.size()*32, '\0');
    elf.replace(0,7,"\x7f" "ELF\1\1\1",7);
    auto put = [&](size_t offset, uint32_t value) { store(elf.data()+offset,value); };
    put(16,40u << 16 | 2); put(20,1); put(28,52); put(40,32u << 16 | 52); put(44,uint32_t(blocks.size()));
    size_t header = 52;
    for (auto &[address, bytes] : blocks) {
        put(header,1); put(header+4,uint32_t(elf.size()));
        put(header+8,address); put(header+12,address);
        put(header+16,uint32_t(bytes.size())); put(header+20,uint32_t(bytes.size())); put(header+24,5);
        if (address == base && bytes.size() >= 8) put(24,load<uint32_t>(bytes.data()+4));
        elf.append(bytes);
        header += 32;
    }
    return elf;
}
string packet(Socket &socket) {
    char ch;
    receive(socket,&ch,1);
    string data(1,ch);
    if (ch != '$') return data;
    while (data.size() < 1024*1024) {
        receive(socket,&ch,1);
        data += ch;
        if (ch != '#') continue;
        char checksum[2];
        receive(socket,checksum,2);
        return data.append(checksum,2);
    }
    throw std::runtime_error("Oversized GDB packet");
}
void reply(Socket &client, string_view payload) {
    uint8_t sum = 0;
    for (auto c : payload) sum += uint8_t(c);
    send(client,"$" + string(payload) + "#" + hex(sum,2));
}
struct Relay {
    Socket &client, &target;
    Shell &shell;
    Blocks blocks;
    bool local = false, noAck = false, supported = false;
    size_t written = 0;
    void process(string_view body) {
        if (body.starts_with("qRcmd,")) {
            string text;
            for (size_t i = 6; i < body.size(); i += 2) text += char(number(body.substr(i,2),16));
            string line = shell.execute(text);
            if (!line.empty()) reply(client,"O" + hexBytes(line+"\n"));
        } else if (body.starts_with("qXfer:memory-map:read::")) {
            auto map = memoryMap(shell.probe.profile);
            auto range = split(body.substr(body.rfind(':')+1), ',');
            size_t start = number(range.at(0),16), length = number(range.at(1),16);
            if (start >= map.size()) reply(client,"l");
            else reply(client,(start+length >= map.size() ? "l" : "m") + map.substr(start,length));
            return;
        } else if (body.starts_with("vFlashErase:")) {
            blocks.clear(); written = 0;
        } else if (body.starts_with("vFlashWrite:")) {
            auto i = body.find(':',12);
            require(i != body.npos,"Missing flash address");
            auto address = number(body.substr(12,i-12),16);
            string bytes;
            for (++i; i < body.size(); ++i) bytes += body[i] == '}' ? char(body.at(++i)^32) : body[i];
            const Flash flash(shell.probe.profile);
            require(flash.contains(address,bytes.size()) && written+bytes.size() <= flash.size && blocks.size() < 65535,
                    "vFlash outside chip");
            written += bytes.size();
            blocks.emplace_back(address,std::move(bytes));
        } else if (body == "vFlashDone") {
            if (!blocks.empty()) shell.probe.program(buildElf(blocks, Flash(shell.probe.profile).base),true,false);
            blocks.clear(); written = 0;
        } else { reply(client,""); return; }
        reply(client,"OK");
    }
    void fromClient(const string &data) {
        if (data.front() != '$') {
            if (!local || data.front() == 3) send(target,data);
            return;
        }
        auto body = string_view(data).substr(1,data.size()-4);
        if (body.starts_with("vCont;") || body.starts_with('c') || body.starts_with('s')) shell.probe.command(13);
        local = body.starts_with("qSupported") || body == "QStartNoAckMode" || body.starts_with("qRcmd,") ||
                body.starts_with("vFlash") || body.starts_with("qXfer:memory-map:read::");
        if (!local) { send(target,data); return; }
        if (!noAck) send(client,"+");
        if (body.starts_with("qSupported") || body == "QStartNoAckMode") {
            send(target,data);
            for (;;) {
                auto p = packet(target);
                if (p.front() != '$') continue;
                if (!noAck) send(target,"+");
                auto response = p.substr(1,p.size()-4);
                if (response.starts_with("S05") || response.starts_with("T05")) continue;
                if (body == "QStartNoAckMode") noAck = response == "OK";
                else {
                    supported = true;
                    if (response.find("qXfer:memory-map:read+") == response.npos) response += ";qXfer:memory-map:read+";
                }
                reply(client,response);
                return;
            }
        }
        try { process(body); }
        catch (const std::exception &e) { std::cerr << "Error: " << e.what() << '\n'; reply(client,"E01"); }
    }
    void loop() {
        while (!shell.shutdown) {
            fd_set read;
            FD_ZERO(&read);
            auto a = client.native_handle(), b = target.native_handle();
#ifndef _WIN32
            require(a < FD_SETSIZE && b < FD_SETSIZE,"GDB socket out of range");
#endif
            FD_SET(a,&read); FD_SET(b,&read);
            timeval timeout{0,100000};
            int result = ::select(int(std::max(a,b)+1),&read,nullptr,nullptr,&timeout);
            if (result < 0) return;
            if (FD_ISSET(b,&read)) {
                auto data = packet(target);
                if (!supported && (data.starts_with("$S") || data.starts_with("$T"))) send(target,"+");
                else send(client,data);
            }
            if (FD_ISSET(a,&read)) fromClient(packet(client));
        }
    }
};
}
void gdbSession(Socket &client, Shell &shell) {
    int port = shell.probe.startGdb();
    try {
        auto target = connectTo(port);
        timeouts(target,5000);
        Relay{client,target,shell}.loop();
    } catch (...) {
        shell.probe.command(12);
        throw;
    }
    shell.probe.command(12);
}
} // namespace sm
