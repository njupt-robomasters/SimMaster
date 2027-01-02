#include "cli.hpp"
#include "core/socket.hpp"
#include "server/origin.hpp"
#include <asio/ip/network_v4.hpp>
#ifdef _WIN32
#include <io.h>
#else
#include <cerrno>
#include <unistd.h>
#endif

namespace sm {
namespace {
int number(string_view text, int min, int max, const char *message) {
    int value = 0;
    auto [end, error] = std::from_chars(text.data(), text.data() + text.size(), value);
    require(!text.empty() && text.front() != '-' && error == std::errc{} &&
            end == text.data() + text.size() && value >= min && value <= max, message);
    return value;
}

void setPorts(ServerSettings &settings, string_view value, bool allowRandom) {
    const auto message = allowRandom
        ? "端口应为 0（随机）、1..65535 或升序范围，如 18740-18744"
        : "端口应为 1..65535 或升序范围，如 18740-18744";
    const auto sep = value.find('-');
    settings.port = number(value.substr(0, sep), allowRandom && sep == value.npos ? 0 : 1, 65535, message);
    settings.lastPort = sep == value.npos ? settings.port : number(value.substr(sep + 1), settings.port, 65535, message);
}

string portText(const ServerSettings &settings) {
    auto result = to_string(settings.port);
    if (settings.lastPort != settings.port) result += "-" + to_string(settings.lastPort);
    return result;
}

std::chrono::milliseconds timeout(string_view value) {
    return std::chrono::milliseconds(number(value, 1, 86400000, "空闲时间应为 1..86400000 毫秒"));
}

LanScope lanScopeFor(const string &text, bool allowLocal = false) {
    if (text == "0.0.0.0") return {};
    constexpr auto message = "请输入本机网卡 IPv4 地址或网段，如 192.168.1.0/24";
    auto sep = text.find('/');
    const auto ip = parseIpv4(text.substr(0, sep), message);
    require((!ip.is_loopback() || (allowLocal && text == "127.0.0.1")) &&
            (ip.to_uint() >> 24) > 0 && (ip.to_uint() >> 24) < 224, message);
    int prefix = sep == text.npos ? 32 : number(string_view(text).substr(sep + 1), 1, 32, message);
    const asio::ip::network_v4 range(ip, static_cast<unsigned short>(prefix));
    require(range.network() == ip, message);
    return {text, ip.to_uint(), range.netmask().to_uint()};
}

fs::path absolutePath(const string &value) {
    require(!value.empty(), "路径不能为空");
    return fs::absolute(pathOf(value));
}

string readTokenLine(std::istream &input) {
    string line;
    if (&input != &std::cin) {
        require(bool(std::getline(input, line)), "无法从标准输入读取会话令牌");
    } else {
        // Read raw bytes up to '\n' so stdio buffering never interferes with
        // subsequent `--exit-on-stdin-eof` checks on the still-open pipe.
        char ch = 0;
        bool gotAny = false;
        while (line.size() < 256) {
#ifdef _WIN32
            int n = _read(_fileno(stdin), &ch, 1);
#else
            ssize_t n = ::read(STDIN_FILENO, &ch, 1);
            if (n < 0 && errno == EINTR) continue;
#endif
            if (n <= 0) break;
            gotAny = true;
            if (ch == '\n') break;
            line.push_back(ch);
        }
        require(gotAny, "无法从标准输入读取会话令牌");
    }
    if (!line.empty() && line.back() == '\r') line.pop_back();
    return line;
}

void validateToken(const string &value) {
    require(value.size() == 64 && value.find_first_not_of("0123456789abcdefABCDEF") == value.npos,
            "会话令牌应为 64 位十六进制字符串");
}

ServerSettings readSettings(const fs::path &path) {
    ServerSettings settings;
    if (!fs::exists(path)) return settings;
    constexpr auto invalid = "engine.json 配置无效，请重新运行 configure";
    require(fs::is_regular_file(path) && fs::file_size(path) <= 16384, invalid);
    const auto data = Json::parse(readFile(path), nullptr, false);
    require(data.is_object() && data.size() == 4 && data.contains("port") && data.at("port").is_string() &&
            data.contains("idleTimeoutMs") && data.at("idleTimeoutMs").is_number_integer() &&
            data.contains("lanInterface") && data.at("lanInterface").is_string() &&
            data.contains("autoMount") && data.at("autoMount").is_boolean(), invalid);
    setPorts(settings, data.at("port").get<string>(), false);
    settings.idle = timeout(data.at("idleTimeoutMs").dump());
    settings.lanScope = lanScopeFor(data.at("lanInterface").get<string>());
    settings.noAutoMount = !data.at("autoMount").get<bool>();
    return settings;
}

Json savedSettings(const ServerSettings &settings) {
    return {{"port", portText(settings)}, {"idleTimeoutMs", settings.idle.count()},
            {"lanInterface", settings.lanScope.text}, {"autoMount", !settings.noAutoMount}};
}

string optionValue(const Strings &args, size_t &index, size_t sep) {
    if (sep != string::npos) return args[index].substr(sep + 1);
    require(index + 1 < args.size() && !args[index + 1].starts_with("--"), "缺少参数值");
    return args[++index];
}
} // namespace

Options::Options(const Strings &args, std::istream &input) {
    data = root / "user_data";
    assets = root / "assets";
    qemu = root / "runtime" / "qemu";
    render = root / "runtime" / "render" / exe("render");
    std::set<string> supplied;
    bool tokenFromStdin = false;
    for (size_t i = 0; i < args.size(); ++i) {
        auto sep = args[i].find('=');
        auto key = args[i].substr(0, sep);
        require(key == "--allow-origin" || supplied.insert(key).second, "重复的启动参数");
        if (key == "--headless") {
            require(sep == string::npos || args[i] == "--headless=new", "无效的 --headless 参数");
            isolated = true;
            continue;
        }
        if (key == "--exit-on-stdin-eof") exitOnEof = true;
        else if (key == "--keep-alive") keepAlive = true;
        else if (key == "--allow-lan") allowLan = true;
        else if (key == "--loopback-only") loopbackOnly = ephemeralSensors = true;
        else if (key == "--ephemeral-sensors") ephemeralSensors = true;
        else if (key == "--no-auto-mount") noAutoMount = true;
        else if (key == "--dry-run") dryRun = true;
        else if (key == "--no-activate" || key == "--mute-audio") isolated = true;
        else if (key == "--session-token-stdin") tokenFromStdin = embedded = true;
        else {
            auto value = [&] { return optionValue(args, i, sep); };
            if (key == "--port") setPorts(*this, value(), true);
            else if (key == "--listen") lanScope = lanScopeFor(value(), true);
            else if (key == "--session-token") {
                token = value();
                validateToken(token);
                embedded = true;
            } else if (key == "--idle-timeout-ms") idle = timeout(value());
            else if (key == "--allow-origin") {
                auto origin = value();
                if (origin.ends_with('/')) origin.pop_back();
                require(trustedOrigin(origin, *this, true), "来源应为有效的 HTTP(S) Origin，如 https://example.org");
                origins.insert(lower(origin));
            } else if (key == "--config-dir") data = absolutePath(value());
            else if (key == "--cache-dir") cache = absolutePath(value());
            else if (key == "--log-dir") logs = absolutePath(value());
            else if (key == "--assets-dir") assets = absolutePath(value());
            else if (key == "--qemu-dir") qemu = absolutePath(value());
            else if (key == "--render-path") render = absolutePath(value());
            else throw std::invalid_argument("未知参数，请运行 --help");
            continue;
        }
        require(sep == string::npos, "开关参数不接受值");
    }

    require(!(tokenFromStdin && supplied.contains("--session-token")),
            "不能同时指定 --session-token 与 --session-token-stdin");
    require(!embedded || !supplied.contains("--port") || (port == 0 && lastPort == 0),
            "内嵌模式仅支持随机端口（--port 0）");
    require(!allowLan || canEnableLan(), "局域网调试需要独立引擎且不能限制为仅回环");
    require(!supplied.contains("--listen") || lanScope.loopback() || allowLan,
            "监听其他网卡需要 --allow-lan 和配对");
    if (tokenFromStdin) {
        token = readTokenLine(input);
        validateToken(token);
    }
    isolated = isolated || embedded || exitOnEof || ephemeralSensors || port == 0;
    if (!isolated) {
        const auto settings = readSettings(data / "engine.json");
        if (!supplied.contains("--port")) { port = settings.port; lastPort = settings.lastPort; }
        if (!supplied.contains("--idle-timeout-ms")) idle = settings.idle;
        if (!supplied.contains("--listen")) lanScope = settings.lanScope;
        noAutoMount = noAutoMount || settings.noAutoMount;
    }
    if (embedded) { port = lastPort = 0; keepAlive = true; }
    else if (!dryRun) token = randomToken();
    if (logs.empty()) logs = data / "logs";
    if (cache.empty()) cache = data / "cache";
}

namespace cli {
Json effectiveSettings(const Options &opts) {
    auto info = savedSettings(opts);
    info["hostMode"] = opts.embedded ? "desktop-embedded" : "standalone";
    info["listen"] = "127.0.0.1";
    info["allowLan"] = opts.allowLan;
    if (!opts.allowLan) info["lanInterface"] = nullptr;
    else if (opts.ephemeralSensors) info["lanInterface"] = "127.0.0.1";
    info["keepAlive"] = opts.keepAlive;
    info["autoMount"] = !opts.loopbackOnly && !opts.noAutoMount;
    info["ephemeralSensors"] = opts.ephemeralSensors;
    return info;
}

void configure(const Strings &args, std::istream &in, std::ostream &out) {
    fs::path data = executableDir() / "user_data";
    if (!args.empty()) {
        size_t i = 0;
        auto sep = args.front().find('=');
        require(args.front().substr(0, sep) == "--config-dir", "configure 仅接受 --config-dir DIR");
        data = absolutePath(optionValue(args, i, sep));
        require(i + 1 == args.size(), "configure 仅接受 --config-dir DIR");
    }
    const auto path = data / "engine.json";
    ServerSettings settings;
    try { settings = readSettings(path); }
    catch (const std::invalid_argument &) { out << "已有配置无效，按默认值重新配置。\n"; }
    auto ask = [&](const char *label, const string &initial) {
        out << label << " [" << initial << "] " << std::flush;
        string value;
        require(bool(std::getline(in, value)), "已取消，未保存");
        value = trim(value);
        return value.empty() ? initial : value;
    };
    out << "回车保留当前值。网页自动检测 127.0.0.1 的 18740–18744 端口。\n";
    setPorts(settings, ask("端口或范围", portText(settings)), false);
    settings.idle = timeout(ask("空闲退出毫秒", to_string(settings.idle.count())));
    settings.lanScope = lanScopeFor(ask("局域网网卡或网段，0.0.0.0 表示全部，仍需显式开启", settings.lanScope.text));
    const auto mount = lower(ask("自动挂载相机与串口 y/n", settings.noAutoMount ? "n" : "y"));
    require(mount == "y" || mount == "n", "请输入 y 或 n，未保存");
    settings.noAutoMount = mount == "n";
    atomicWrite(path, savedSettings(settings).dump(2) + "\n");
    out << "已保存到 " << utf8(path) << "，下次启动生效。\n";
}
} // namespace cli
} // namespace sm
