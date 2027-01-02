#include "probe.hpp"

namespace sm {
uint32_t number(string_view s, int base) {
    if (s.starts_with("0x") || s.starts_with("0X")) { base = 16; s.remove_prefix(2); }
    uint32_t v = 0;
    auto [end, ec] = std::from_chars(s.data(), s.data()+s.size(), v, base);
    require(ec == std::errc{} && end == s.data()+s.size(), "Invalid number");
    return v;
}
string hex(uint64_t value, unsigned width) {
    char digits[16];
    auto end = std::to_chars(digits,digits+16,value,16).ptr;
    size_t n = end-digits;
    return string(n < width ? width-n : 0,'0') + string(digits,end);
}
string hexBytes(string_view data) {
    string out;
    out.reserve(2*data.size());
    for (uint8_t c : data) out += hex(c,2);
    return out;
}
string Probe::readText() {
    unsigned size = 0;
    for (int shift = 0; shift <= 21; shift += 7) {
        uint8_t ch;
        receive(socket,&ch,1);
        size |= unsigned(ch & 127) << shift;
        if (ch < 128) {
            require(size <= 65536, "SWD reply too long");
            string text(size,'\0');
            receive(socket,text.data(),size);
            return text;
        }
    }
    throw std::runtime_error("Malformed SWD string");
}
void Probe::exchange(uint8_t opcode, View data) {
    std::array<asio::const_buffer,2> buffers{asio::buffer(&opcode,1),asio::buffer(data.data(),data.size())};
    asio::write(socket,buffers);
    uint8_t status;
    receive(socket,&status,1);
    if (status != 0) throw std::runtime_error(readText());
}
Probe::Probe(int port, const fs::path &boardsDir) : socket(connectTo(port, 0ms)) {
    timeouts(socket,10000);
    exchange(3);
    auto platform = readText();
    uint8_t rest[13];
    receive(socket,rest,sizeof(rest));
    require(identifier(platform), "Invalid board profile");
    auto dir = boardsDir.empty() ? executableDir().parent_path().parent_path() / "runtime" / "boards" : boardsDir;
    profile = readJson(dir / (platform + ".board.json"));
    target = field(profile,"debugTarget") + ".cpu";
}
bool Probe::halted() {
    std::lock_guard lock(mutex);
    exchange(3);
    readText();
    uint8_t rest[13];
    receive(socket,rest,sizeof(rest));
    return rest[0] != 0;
}
bool Probe::tryCheckAlive() {
    std::unique_lock lock(mutex, std::try_to_lock);
    if (!lock.owns_lock()) return true;
    exchange(3);
    readText();
    uint8_t rest[13];
    receive(socket, rest, sizeof(rest));
    return true;
}
void Probe::command(uint8_t opcode) { std::lock_guard lock(mutex); exchange(opcode); }
void Probe::reset(bool run) { std::lock_guard lock(mutex); exchange(7,Bytes{uint8_t(run)}); }
int Probe::startTcl(uint16_t port, uint16_t fallback) {
    std::lock_guard lock(mutex);
    Packet packet;
    packet.put(port); packet.put(fallback);
    exchange(5,packet.bytes);
    int result;
    receive(socket,&result,4);
    return result;
}
int Probe::startGdb() {
    std::lock_guard lock(mutex);
    exchange(4);
    int result;
    receive(socket,&result,4);
    return result;
}
uint32_t Probe::reg(uint8_t id, std::optional<uint32_t> value) {
    std::lock_guard lock(mutex);
    Packet packet;
    packet.put(id); packet.put<uint8_t>(value.has_value());
    if (value) packet.put(*value);
    exchange(10,packet.bytes);
    uint32_t result;
    receive(socket,&result,4);
    return result;
}
string Probe::read(uint32_t address, size_t count) {
    require(count <= 16*1024*1024 && address+count <= 0x100000000ull, "SWD read range");
    std::lock_guard lock(mutex);
    string result(count,0);
    for (size_t offset = 0; offset < count; offset += 32768) {
        Packet packet;
        auto length = uint16_t(std::min<size_t>(32768,count-offset));
        packet.put(address+uint32_t(offset)); packet.put(length);
        exchange(1,packet.bytes);
        receive(socket,result.data()+offset,length);
    }
    return result;
}
void Probe::write(uint32_t address, View data) {
    require(data.size() < 65536 && address+data.size() <= 0x100000000ull, "SWD write range");
    std::lock_guard lock(mutex);
    Packet packet;
    packet.put(address); packet.put<uint16_t>(uint16_t(data.size())); packet.append(data);
    exchange(2,packet.bytes);
}
void Probe::program(string_view elf, bool verify, bool run, bool verifyOnly) {
    require(elf.size() <= 16*1024*1024, "Firmware too large");
    auto segments = Flash(profile).segments(elf);
    if (verifyOnly) {
        for (auto &[address, data] : segments) require(read(address,data.size()) == data,"Flash verification failed");
    } else {
        Packet packet;
        packet.put<uint8_t>(run); packet.put<uint32_t>(uint32_t(elf.size()));
        packet.bytes.insert(packet.bytes.end(),elf.begin(),elf.end());
        std::lock_guard lock(mutex);
        exchange(6,packet.bytes);
    }
    if (verify || verifyOnly) std::cerr << "** Verified OK **\n";
}
} // namespace sm
