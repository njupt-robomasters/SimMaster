#include "peripheral.hpp"
#include "peripheral_signals.hpp"
#include <cctype>
#include <cerrno>
#include <iomanip>
#include <sstream>
#ifdef _WIN32
#include <conio.h>
#elif defined(__linux__)
#include <fcntl.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#endif

namespace sm::cli::peripheral {
Bytes parseHex(string_view text) {
    string cleaned;
    for (size_t i=0; i<text.size(); ++i) {
        char c = text[i];
        if (c == '0' && i+1 < text.size() && (text[i+1] == 'x' || text[i+1] == 'X')) {
            require(i+2 < text.size() && std::isxdigit(static_cast<unsigned char>(text[i+2])), "0x 后缺少字节");
            ++i;
        } else cleaned += (c == ',' || c == ';') ? ' ' : c;
    }
    std::istringstream input(cleaned);
    Strings tokens;
    for (string token; input >> token;) tokens.push_back(token);
    Bytes bytes;
    for (auto &token : tokens) {
        require(token.size() <= 2 || (tokens.size() == 1 && token.size()%2 == 0),
                "请输入 AA 55 01 02 或偶数长度的连续十六进制字符串");
        for (size_t i=0; i<token.size(); i+=2) {
            uint8_t b = 0;
            auto end = token.data()+std::min(token.size(),i+2);
            auto value = std::from_chars(token.data()+i,end,b,16);
            require(value.ec == std::errc{} && value.ptr == end, "无效十六进制字节");
            bytes.push_back(b);
        }
    }
    return bytes;
}
string hexAscii(View bytes) {
    constexpr auto digits = "0123456789ABCDEF";
    string out;
    out.reserve(4*bytes.size()+5);
    for (auto b : bytes) {
        if (!out.empty()) out += ' ';
        out += digits[b >> 4];
        out += digits[b & 15];
    }
    out += "  |  ";
    for (auto b : bytes) out += b >= 32 && b <= 126 ? char(b) : '.';
    return out;
}

namespace {
void checkSerial(Report &report, const Strings &nodes) {
    Strings list{"ls","-la","--"};
    list.insert(list.end(),nodes.begin(),nodes.end());
    report.run(list);
    report.run({"find","/dev","-maxdepth","1","-type","l","-lname","*ttyACM*","-ls"});
    if (report.request.preview) { report.show({"lsusb"}); return; }
    if (hasTool(report,"lsusb")) {
        report.show({"lsusb"});
        auto buses = report.probe({"lsusb"});
        for (auto &line : split(buses.text,'\n'))
            if (!line.empty() && lower(line).find("linux foundation") == string::npos &&
                lower(line).find("2bdf:0001") == string::npos) report.note(line);
    }
    Strings denied;
    for (const auto &dev : nodes) if (!canAccess(report,dev)) denied.push_back(dev);
    report.details["denied"] = denied;
    if (!denied.empty()) throw std::runtime_error("无法读写 " + shellWords(denied) + "，请加入 dialout 组后重新登录");
    report.note("串口节点与读写权限正常。");
}

#ifdef __linux__
class SerialPort {
    int fd = -1;
    termios original{};
    static speed_t speed(int baud) {
        switch (baud) {
            case 9600: return B9600;
            case 19200: return B19200;
            case 38400: return B38400;
            case 57600: return B57600;
            case 115200: return B115200;
            case 230400: return B230400;
            case 460800: return B460800;
            case 921600: return B921600;
            default: throw std::invalid_argument("波特率无效");
        }
    }
public:
    SerialPort(const string &device, int baud) {
        auto rate = speed(baud);
        fd = ::open(device.c_str(), O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0) throw std::runtime_error("无法打开 " + device + "，请检查 dialout 权限");
        if (::tcgetattr(fd,&original)) { ::close(fd); throw std::runtime_error("无法读取串口参数"); }
        auto raw = original;
        ::cfmakeraw(&raw);
        raw.c_cflag = (raw.c_cflag & ~(CSIZE | PARENB | CSTOPB | CRTSCTS)) | CS8 | CREAD | CLOCAL;
        raw.c_cc[VMIN] = 1;
        raw.c_cc[VTIME] = 0;
        if (::cfsetispeed(&raw,rate) || ::cfsetospeed(&raw,rate) || ::tcsetattr(fd,TCSANOW,&raw)) {
            ::close(fd);
            throw std::runtime_error("设置串口参数失败");
        }
        int flags = TIOCM_DTR | TIOCM_RTS;
        if (::ioctl(fd,TIOCMBIS,&flags) < 0 && errno != ENOTTY && errno != EINVAL) {
            ::tcsetattr(fd,TCSANOW,&original);
            ::close(fd);
            throw std::runtime_error("设置 DTR/RTS 失败");
        }
    }
    SerialPort(const SerialPort &) = delete;
    ~SerialPort() { ::tcsetattr(fd,TCSANOW,&original); ::close(fd); }
    void write(View bytes) {
        auto deadline = Clock::now()+2s;
        while (!bytes.empty()) {
            if (Clock::now() >= deadline) throw std::runtime_error("串口写入超时");
            auto n = ::write(fd,bytes.data(),bytes.size());
            if (n > 0) { bytes = bytes.subspan(size_t(n)); continue; }
            if (n == 0 || (errno != EAGAIN && errno != EINTR)) throw std::runtime_error("串口写入失败");
            pollfd event{fd,POLLOUT,0};
            if (::poll(&event,1,50) < 0 && errno != EINTR) throw std::runtime_error("串口写入失败");
        }
    }
    size_t read(std::span<uint8_t> bytes) {
        auto n = ::read(fd,bytes.data(),bytes.size());
        if (n < 0 && (errno == EAGAIN || errno == EINTR)) return 0;
        if (n <= 0) throw std::runtime_error("串口已断开");
        return size_t(n);
    }
};
#endif

#if defined(_WIN32) || defined(__linux__)
struct Input {
    string line;
    std::optional<string> next() {
#ifdef _WIN32
        while (_kbhit()) {
            int c = _getch();
            if (c == 3 || c == 4) { std::cout << std::endl; return ":q"; }
            if (c == 0 || c == 224) { _getch(); continue; }
            if (c == '\r' || c == '\n') { std::cout << std::endl; return std::exchange(line,{}); }
            if (c == '\b' && !line.empty()) { line.pop_back(); std::cout << "\b \b" << std::flush; }
            if (c >= 32 && c < 127) { line += char(c); std::cout << char(c) << std::flush; }
        }
#else
        for (;;) {
            pollfd event{STDIN_FILENO, POLLIN | POLLHUP | POLLERR, 0};
            int ready = ::poll(&event, 1, 0);
            if (ready <= 0) break;
            if (!(event.revents & POLLIN)) {
                if (event.revents & (POLLHUP | POLLERR)) return ":q";
                break;
            }
            char ch = 0;
            ssize_t n = ::read(STDIN_FILENO, &ch, 1);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return ":q";
            if (ch == '\r') continue;
            if (ch == '\n') return std::exchange(line, {});
            if (line.size() < 4096) line.push_back(ch);
        }
#endif
        return {};
    }
};
#endif
} // namespace

void runTerminal(Report &report, const SerialConnection &port) {
    const auto &r = report.request;
    bool interactive = !r.duration && bool(port.input);
    struct Counts { uint64_t frames = 0, bytes = 0; };
    Counts rx,tx;
    auto start = Clock::now();
    auto elapsed = [&] { return std::chrono::duration<double>(Clock::now()-start).count(); };
    auto frame = [&](Counts &count, View bytes, const string &label) {
        ++count.frames;
        count.bytes += bytes.size();
        std::ostringstream prefix;
        prefix << '[' << label << " #" << count.frames << " +" << std::fixed << std::setprecision(3) << elapsed()
               << "s " << bytes.size() << "B] ";
        report.note(prefix.str()+hexAscii(bytes));
    };
    auto stats = [&] {
        report.note("RX " + to_string(rx.frames) + " 帧 / " + to_string(rx.bytes) + " B，TX " +
                    to_string(tx.frames) + " 帧 / " + to_string(tx.bytes) + " B");
    };
    auto send = [&](View bytes) {
        if (bytes.empty()) return;
        port.write(bytes);
        frame(tx,bytes,"TX");
    };
    try {
        send(r.send);
        if (interactive) report.note("输入 AA 55 01 02 发送，:stats 查看统计，:quit 退出。");
        std::array<uint8_t,4096> buffer;
        while (!port.stopped() && (!r.duration || elapsed() < *r.duration)) {
            auto n = port.read(buffer);
            if (n) frame(rx,View(buffer).first(n),"RX");
            if (auto line = interactive ? port.input() : std::nullopt) {
                auto cmd = trim(*line);
                if (cmd == ":q" || cmd == ":quit" || cmd == "quit" || cmd == "exit") break;
                if (cmd == ":stats") { stats(); continue; }
                try { send(parseHex(cmd)); }
                catch (const std::invalid_argument &e) { report.note(e.what()); }
            }
            if (!n) std::this_thread::sleep_for(5ms);
        }
    } catch (...) {
        stats();
        throw;
    }
    stats();
}

void serial(Report &report) {
    const auto &r = report.request;
    auto nodes = deviceNodes(report,"ttyACM");
    report.details["devices"] = nodes;
    if (r.action == "check") { checkSerial(report,nodes); return; }
    const auto &node = nodes.front();
    Strings command{"socat","STDIO",node+",raw,echo=0,cs8,clocal,cread,parenb=0,cstopb=0,b"+to_string(r.baud)};
    if (!r.distro.empty()) {
        report.details["requiredTools"] = Strings{"socat"};
        report.show(command);
    } else report.show({"stty","-F",node,to_string(r.baud),"raw","-echo","cs8","-parenb","-cstopb"});
    if (r.preview) {
        if (!r.send.empty()) report.note("TX " + hexAscii(r.send));
        if (r.duration) report.details["seconds"] = *r.duration;
        return;
    }
    if (!canAccess(report,node)) throw std::runtime_error("无法读写 " + node + "，请检查 dialout 权限");
#if defined(_WIN32) || defined(__linux__)
    InterruptGuard signals;
#ifdef _WIN32
    requireSocat(report);
    WslPipe port(r.distro,command);
#else
    SerialPort port(node,r.baud);
#endif
    Input input;
    SerialConnection link{
        [&](View bytes){ port.write(bytes); },
        [&](std::span<uint8_t> bytes){ return port.read(bytes); },
        [&]{ return signals.stopped(); },{}
    };
    if (terminal()) link.input = [&]{ return input.next(); };
    runTerminal(report,link);
#else
    throw std::runtime_error("串口终端需要 Linux 或 WSL2");
#endif
}
} // namespace sm::cli::peripheral
