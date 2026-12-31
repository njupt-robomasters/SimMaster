#include "doctor.hpp"
#include "peripheral.hpp"
#include "core/socket.hpp"
#include <cstdlib>

namespace sm::cli::peripheral {
namespace {
constexpr auto help = R"(SimMaster.Engine doctor [项目 [操作]] [选项]
SimMaster.Engine check 与 doctor 等价。无参数时只读检查运行环境。

  --menu                         交互菜单
  --dry-run                      预览命令，不执行检查或修改
  --json                         输出 JSON，适用于检查与预览
  --wsl <发行版>                 从 Windows 选择 WSL2
  wsl                            列出 WSL2，指定发行版后检查挂载工具
  install-deps                   按需安装 Linux 调试包并配置用户组和 MVS
  uvc [check|config|view]        标准相机检查、配置、预览
      -d, --device /dev/video0   可指定设备或固定软链
      --width 1440 --height 1080 --fps 120 --format MJPG|YUYV
      --exposure 20 --gain 0     手动曝光单位 100 μs，增益单位 0.1 dB
  hik [check|fix-mvs|view|aravis] 海康 USB3 Vision、MVS 与 Aravis
      --config <路径>            默认 /opt/MVS/bin/Cfg/LocalConfig.ini
  serial [check|hex]             CDC-ACM 节点、权限与十六进制终端
      -d, --device /dev/ttyACM0  -b, --baud 115200
      --send "AA 55 01 02"       --duration <秒>
  lidar [check]                  MID-360 发现与点云、IMU 校验
      --host <IPv4>              --port 56000 --duration 2.5
      --redirect                 临时切换推流端口，结束时恢复
)";
const std::map<string, Strings> actions{
    {"summary", {"check"}}, {"wsl", {"check"}}, {"install-deps", {"install"}},
    {"uvc", {"check", "config", "view"}}, {"hik", {"check", "fix-mvs", "view", "aravis"}},
    {"serial", {"check", "hex"}}, {"lidar", {"check"}}
};
bool contains(const auto &values, const auto &item) {
    return std::find(values.begin(), values.end(), item) != values.end();
}
bool printable(const string &text) {
    return !text.empty() && std::none_of(text.begin(), text.end(), [](unsigned char c) { return c < 32 || c == 127; });
}
int menu(const string &distro) {
    const std::vector<std::pair<Strings, string>> choices{
        {{}, "检查依赖和用户组"}, {{"install-deps"}, "安装依赖并配置用户组"},
        {{"uvc", "check"}, "检查 UVC"}, {{"uvc", "view"}, "预览 UVC"},
        {{"hik", "check"}, "检查海康 USB3 Vision"}, {{"hik", "view"}, "启动 MVS"},
        {{"hik", "aravis"}, "启动 Aravis"}, {{"serial", "check"}, "检查串口"},
        {{"serial", "hex"}, "打开十六进制终端"}, {{"lidar", "check"}, "检查 MID-360"},
        {{"uvc", "config"}, "配置 UVC"}, {{"hik", "fix-mvs"}, "关闭 MVS 引导页"}
    };
    for (;;) {
        std::cout << "\nSimMaster 外设调试\n";
        for (size_t i = 0; i < choices.size(); ++i)
            std::cout << "  " << i+1 << ". " << choices[i].second << '\n';
        std::cout << "  0. 退出\n请选择编号 > " << std::flush;
        string line;
        if (!std::getline(std::cin, line) || trim(line) == "0") return 0;
        int index;
        try { index = parseNumber("编号", trim(line), 1, int(choices.size())); }
        catch (const std::invalid_argument &) { continue; }
        auto args = choices[size_t(index-1)].first;
        if (!distro.empty()) args.insert(args.end(), {"--wsl", distro});
        runDoctor(args);
    }
}
} // namespace

int parseNumber(string_view name, string_view value, int low, int high) {
    int number = 0;
    const auto end = value.data() + value.size();
    auto result = std::from_chars(value.data(), end, number);
    require(result.ec == std::errc{} && result.ptr == end && number >= low && number <= high,
            string(name) + " 应为 " + to_string(low) + " 至 " + to_string(high) + " 的整数");
    return number;
}

Request parseRequest(const Strings &args) {
    Request r;
    Strings positional;
    std::map<string,string> options;
    for (size_t i = 0; i < args.size(); ++i) {
        const auto &word = args[i];
        if (!word.starts_with('-')) { positional.push_back(word); continue; }
        auto eq = word.find('=');
        string key = word.substr(0,eq);
        if (key == "-b") key = "--baud";
        if (key == "-d") key = "--device";
        require(!options.contains(key), "重复选项 " + key);
        if (key == "--dry-run" || key == "--json" || key == "--menu" || key == "--redirect") {
            require(eq == string::npos, "选项无需参数 " + key);
            options.emplace(key,"");
        } else {
            require(eq != string::npos || (i+1 < args.size() && !args[i+1].starts_with('-')), "缺少参数 " + key);
            const string value = eq == string::npos ? args[++i] : word.substr(eq+1);
            require(printable(value), "参数为空或包含控制字符 " + key);
            options.emplace(key, value);
        }
    }
    if (!positional.empty()) r.scope = positional.front();
    require(actions.contains(r.scope), "未知检查项目 " + r.scope);
    if (r.scope == "install-deps") {
        require(positional.size() == 1, "安装依赖无需指定操作，只读检查请用 doctor");
        r.action = "install";
    }
    if (positional.size() == 2) r.action = positional.back();
    require(positional.size() <= 2 && contains(actions.at(r.scope),r.action), "操作无效，请查看 doctor --help");
    if (r.action == "config") r.fps = 120;
    const bool uvc = r.scope == "uvc", hex = r.action == "hex";
    for (auto &[key, value] : options) {
        if (key == "--dry-run") r.preview = true;
        else if (key == "--json") r.json = true;
        else if (key == "--menu") r.menu = true;
        else if (key == "--redirect" && r.scope == "lidar") r.redirect = true;
        else if (key == "--wsl") {
            require(!value.starts_with('-') && value.size() <= 256, "WSL2 发行版名称无效");
            r.distro = value;
        } else if (key == "--config" && r.scope == "hik" && r.action != "aravis") {
            require(!value.starts_with('-') && !value.ends_with('/'), "配置文件路径无效");
            r.config = value;
        } else if (key == "--device" && (uvc || r.scope == "serial")) {
            require(value.starts_with("/dev/") && value.size() > 5 && value.find('/',5) == string::npos &&
                    value.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.",5) == string::npos &&
                    value != "/dev/." && value != "/dev/..", "请指定 /dev/ 下的设备节点或固定软链");
            r.device = value;
        } else if (key == "--duration" && (hex || r.scope == "lidar")) {
            char *end = nullptr;
            double seconds = std::strtod(value.c_str(), &end);
            require(value.find_first_not_of("0123456789.") == string::npos && end == value.c_str()+value.size() &&
                    std::isfinite(seconds) && seconds > 0 && seconds <= 86400, "采样时长应大于 0 且不超过 86400 秒");
            r.duration = seconds;
        } else if (key == "--port" && r.scope == "lidar") r.port = uint16_t(parseNumber(key, value, 1, 65535));
        else if (key == "--host" && r.scope == "lidar") {
            asio::error_code ec;
            auto address = asio::ip::make_address_v4(value,ec);
            require(!ec && !address.is_unspecified() && !address.is_multicast(), "请指定雷达 IPv4 地址或广播地址");
            r.host = address.to_string();
        } else if (key == "--baud" && hex) {
            r.baud = parseNumber(key,value,9600,921600);
            constexpr int rates[]{9600,19200,38400,57600,115200,230400,460800,921600};
            require(std::find(std::begin(rates),std::end(rates),r.baud) != std::end(rates), "不支持该波特率");
        } else if (key == "--send" && hex) {
            r.send = parseHex(value);
            require(!r.send.empty(), "请提供十六进制字节");
        } else if (uvc && r.action != "check") {
            r.cameraDefaults = false;
            if (key == "--width") r.width = parseNumber(key,value,1,65535);
            else if (key == "--height") r.height = parseNumber(key,value,1,65535);
            else if (key == "--fps") r.fps = parseNumber(key,value,1,65535);
            else if (key == "--format") {
                require(lower(value) == "mjpg" || lower(value) == "yuyv", "像素格式应为 MJPG 或 YUYV");
                r.format = lower(value) == "mjpg" ? "MJPG" : "YUYV";
            } else if (key == "--exposure" && r.action == "config") r.exposure = parseNumber(key,value,1,2147483647);
            else if (key == "--gain" && r.action == "config") r.gain = parseNumber(key,value,0,2147483647);
            else throw std::invalid_argument("UVC 选项无效 " + key);
        } else throw std::invalid_argument("选项无效 " + key);
    }
    require(!r.menu || (positional.empty() && !r.preview && !r.json), "--menu 仅支持搭配 --wsl");
    require(!r.json || r.preview || (r.scope != "install-deps" && r.action == "check"),
            "--json 仅用于检查或 --dry-run 预览");
    return r;
}

void Report::note(const string &message) {
    if (request.json) messages.push_back(message);
    else std::cout << message << std::endl;
}
void Report::show(const Strings &args) {
    auto words = args;
    if (!request.distro.empty()) {
        if (words.front() == "SimMaster.Engine") words.insert(words.end(), {"--wsl",request.distro});
        else words.insert(words.begin(), {"wsl.exe","-d",request.distro,"--exec"});
    }
    if (request.json) commands.push_back(std::move(words));
    else std::cout << (request.preview ? "[预览] $ " : "$ ") << shellWords(words) << std::endl;
}
Output Report::probe(const Strings &args) {
    if (request.preview) throw std::logic_error("预览禁止探测");
    return execute(args,false);
}
Output Report::run(const Strings &args, bool live) {
    show(args);
    if (request.preview) return {0,{}};
    auto out = execute(args, live);
    if (!live && !trim(out.text).empty()) note(trim(out.text));
    if (!out) throw std::runtime_error(args.front() + " 退出码 " + to_string(out.code));
    return out;
}
void Report::finish(int code, const string &error) {
    if (!request.json) {
        if (!error.empty()) std::cerr << error << '\n';
        return;
    }
    Json data{{"scope",request.scope},{"action",request.action},{"dryRun",request.preview},{"ok",code==0},
              {"commands",commands},{"messages",messages},{"details",details}};
    if (!error.empty()) data["error"] = error;
    std::cout << data.dump(-1,' ',false,Json::error_handler_t::replace) << std::endl;
}
} // namespace sm::cli::peripheral

namespace sm::cli {
int runDoctor(const Strings &args) {
    using namespace peripheral;
    if (contains(args,"--help") || contains(args,"-h")) { std::cout << help; return 0; }
    Request request;
    request.json = contains(args,"--json");
    request.preview = contains(args,"--dry-run");
    Report report{request,{}};
    try {
        request = parseRequest(args);
        if (request.menu) return menu(request.distro);
        report.execute = systemRunner(request);
        checkEnvironment(request,report);
        if (request.scope == "install-deps") dependencies(report);
        if (request.scope == "uvc" || request.scope == "hik") camera(report);
        if (request.scope == "serial") serial(report);
        if (request.scope == "lidar") lidar(report);
        report.finish(0);
        return 0;
    } catch (const std::invalid_argument &e) {
        report.finish(2,e.what());
        return 2;
    } catch (const std::exception &e) {
        report.finish(1,e.what());
        return 1;
    }
}
} // namespace sm::cli
