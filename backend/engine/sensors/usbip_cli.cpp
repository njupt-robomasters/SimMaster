#include "usbip_protocol.hpp"
#include "core/system.hpp"
#ifdef __linux__
#include <unistd.h>
#endif

namespace sm::usbip {
namespace {
std::map<string,Strings> parseLinks(const string &text) {
    auto links = Json::parse(text).get<std::map<string,Strings>>();
    std::set<string> used;
    for (auto &[bus,paths] : links) {
        require(bus == camera || serialBus(bus),"USB/IP 总线无效");
        require(paths.size() <= (bus == camera ? 1u : 7u),"USB/IP 软链数量超出接口上限");
        for (auto &path : paths) {
            path = trim(path);
            if (path.empty()) continue;
            validateLink(path);
            require(used.insert(path).second,"Duplicate serial symlink: " + path);
        }
    }
    return links;
}
}
Options parse(const Strings &args) {
    Strings ports, ids;
    Options opts;
    std::set<string> seen;
    auto select = [&](Action action) {
        require(opts.action == Action::Attach,"请选择一种 USB/IP 操作");
        opts.action = action;
    };
    for (size_t i = 0; i < args.size(); ++i) {
        const auto equals = args[i].find('=');
        const string flag = args[i].substr(0,equals);
        require(flag == "--unlink" || flag == "--bus" || seen.insert(flag).second,"重复的 USB/IP 参数 " + flag);
        auto value = [&]() {
            require(equals != string::npos || i+1 < args.size(),"缺少 USB/IP 参数值 " + flag);
            auto text = equals == string::npos ? args[++i] : args[i].substr(equals+1);
            require(!text.empty() && !text.starts_with("--") && text.find_first_of("\r\n") == string::npos,
                    "USB/IP 参数值无效 " + flag);
            return text;
        };
        if (flag == "--host") opts.host = value();
        else if (flag == "--port") opts.port = decimal(value());
        else if (flag == "--bus") {
            auto bus = value();
            require(bus == camera || serialBus(bus),"USB/IP 总线应为 1-1 至 1-8");
            require(opts.buses.insert(bus).second,"重复的 USB/IP 总线 " + bus);
        }
        else if (flag == "--symlinks-json") opts.symlinks = parseLinks(value());
        else if (flag == "--protocol") opts.protocol = value();
        else if (flag == "--symlink") opts.link = value();
        else if (flag == "--unlink") opts.unlink.push_back(value());
        else if (flag == "--user") opts.user = value();
        else if (flag == "--mount-id") ids = split(value(),',');
        else if (flag == "--distro") opts.distro = value();
        else if (flag == "--state-file") opts.state = fs::absolute(pathOf(value()));
        else if (flag == "--detach" || flag == "--detach-ports") {
            select(Action::Detach);
            ports = flag == "--detach" ? Strings{value()} : split(value(),',');
        }
        else if (flag == "--detach-bus") { select(Action::DetachBus); opts.bus = value(); }
        else {
            require(equals == string::npos,"USB/IP 开关不接受参数值 " + flag);
            if (flag == "--json") opts.json = true;
            else if (flag == "--reverse") opts.reverse = true;
            else if (flag == "--replace") opts.replace = true;
            else if (flag == "--status") select(Action::Status);
            else if (flag == "--list-distros") select(Action::Distros);
            else throw std::invalid_argument("未知 USB/IP 参数 " + flag);
        }
    }
    require(opts.port > 0 && opts.port <= 65535,"端口范围 1–65535");
    require(ids.empty() || (ids.size() == ports.size() && opts.unlink.empty()),"USB/IP 挂载标识数量无效");
    for (size_t i=0; i<ports.size(); ++i) {
        const int port = decimal(trim(ports[i]));
        require(port >= 0,"本地端口号必须为非负整数");
        if (!ids.empty()) require(ids[i].size() == 32 && ids[i].find_first_not_of("0123456789abcdef") == string::npos,
                                  "USB/IP 挂载标识无效");
        require(opts.detachPorts.emplace(port,ids.empty() ? string{} : ids[i]).second,"重复的本地端口号");
    }
    if (opts.action == Action::DetachBus)
        require(opts.bus == camera || serialBus(opts.bus) || opts.bus == "serial","USB/IP 卸载总线无效");
    require(opts.protocol.empty() || opts.protocol == "uvc" || opts.protocol == "u3v" || opts.protocol == "serial",
            "未知 USB/IP 协议");
    if (opts.action != Action::Attach) {
        require(!opts.reverse && !opts.replace && opts.link.empty() && opts.buses.empty() && !seen.contains("--symlinks-json") &&
                !seen.contains("--protocol") && !seen.contains("--host") && !seen.contains("--port"),
                "挂载参数不能用于卸载或查询");
    }
    require(opts.unlink.empty() || opts.action == Action::Detach || opts.action == Action::DetachBus,
            "--unlink 仅用于卸载");
    for (auto &path : opts.unlink) validateLink(path);
    require(!opts.reverse || !opts.buses.empty(),"--reverse 需要 --bus");
    require(opts.link.empty() || (opts.symlinks.empty() && opts.buses.size() <= 1),"多总线软链请使用 --symlinks-json");
    if (opts.buses.size() == 1) opts.bus = *opts.buses.begin();
    if (!opts.link.empty()) validateLink(opts.link);
    if (opts.host == "localhost") opts.host = "127.0.0.1";
    if (!opts.host.empty()) {
        constexpr auto message = "USB/IP 主机应为单播 IPv4 地址";
        const auto address = parseIpv4(opts.host, message);
        require(!address.is_unspecified() && !address.is_multicast() && address != Address::broadcast(), message);
    }
    if (!opts.buses.empty() && !opts.buses.contains(camera)) opts.protocol = "serial";
    if (opts.protocol.empty()) opts.protocol = "uvc";
    require(!opts.buses.contains(camera) || opts.protocol != "serial","相机协议应为 uvc 或 u3v");
    return opts;
}

namespace {
Json perform(Options opts, Guest &guest, const Ready &ready) {
    const bool status = opts.action == Action::Status;
    std::optional<FileLock> lock;
    if (!status) {
        auto path = opts.state;
        path += ".lock";
        lock.emplace(path);
    }
    Json ports = Json::object();
    if (fs::exists(opts.state)) {
        require(fs::is_regular_file(fs::symlink_status(opts.state)) && fs::file_size(opts.state) <= (1u<<20),
                "USB/IP 状态文件无效");
        auto saved = readJson(opts.state);
        require(saved.is_object() && saved.contains("ports"),"USB/IP 状态文件缺少端口信息");
        ports = saved.at("ports");
    }
    Devices found;
    if (opts.action == Action::Attach) {
        if (opts.reverse) {
            if (opts.host.empty()) opts.host = "127.0.0.1";
            for (const auto &bus : opts.buses) found[bus] = serialBus(bus) ? "serial" : opts.protocol;
        } else {
            string errors;
            for (auto &host : nativeHosts(opts.host)) {
                try {
                    auto devices = queryDevices(host,opts.port);
                    if (!opts.buses.empty()) {
                        std::erase_if(devices,[&](const auto &item) { return !opts.buses.contains(item.first); });
                        require(devices.size() == opts.buses.size(),"未导出全部指定外设");
                    }
                    found = std::move(devices);
                    if (!found.empty()) { opts.host = host; break; }
                    errors += " " + host + " 未导出指定外设";
                } catch (const std::exception &error) { errors += " " + string(error.what()); }
            }
            require(!found.empty(),"请检查 USB/IP 主机、端口和外设开关。" + errors);
        }
    }
    return transact(guest,opts,found,ports,[&](const Json &current) {
        atomicWrite(opts.state,Json{{"ports",current}}.dump(2));
    },ready);
}
}

Json execute(const Strings &args, const Ready &ready, [[maybe_unused]] bool closing) {
    auto options = parse(args);
    if (options.state.empty()) options.state = executableDir()/"user_data"/"usbip.json";
#ifdef _WIN32
    auto distros = sensors::wslDistros();
    if (options.action == Action::Distros) return {{"ok",true},{"distros",distros}};
    if (options.distro.empty() && !distros.empty()) options.distro = distros.front();
    require(std::find(distros.begin(),distros.end(),options.distro) != distros.end(),"请选择已安装的 WSL2 发行版");
    auto guest = wslGuest(options.distro);
#else
    require(options.distro.empty() && options.action != Action::Distros,"仅 Windows 支持 WSL2 发行版选项");
#ifdef __linux__
    if (options.action != Action::Status && geteuid()) {
        // The unprivileged user must retain ownership of the default settings directory.
        if (options.state == executableDir()/"user_data"/"usbip.json")
            fs::create_directories(options.state.parent_path());
        return elevated(args,ready,closing);
    }
#endif
    auto guest = nativeGuest();
#endif
    return perform(std::move(options),*guest,ready);
}
} // namespace sm::usbip

namespace sm::sensors {
int runUsbip(const Strings &args) {
    if (args.empty() || std::find(args.begin(),args.end(),"--help") != args.end() || args.front() == "-h") {
        std::cout <<
            "SimMaster.Engine usbip [--host IPv4] [--port 3241] [--bus ID]... [--replace]\n"
            "  [--reverse --bus ID --protocol uvc|u3v|serial] [--symlink /dev/NAME | --symlinks-json JSON] [--user USER]\n"
            "  [--detach PORT [--mount-id ID] | --detach-ports PORT,... | --detach-bus ID|serial] [--unlink /dev/NAME] [--status]\n"
            "  [--state-file FILE] [--json] [--distro NAME | --list-distros]\n"
            "1-1 相机，1-2 至 1-8 串口。挂载需要 Linux 或 WSL2 内核支持。\n";
        return 0;
    }
    const bool json = std::find(args.begin(),args.end(),"--json") != args.end();
    try {
        auto result = usbip::execute(args,[](int port) {
            std::cout << Json{{"ready",true},{"listenPort",port}}.dump() << std::endl;
        },false);
        if (json || result.contains("ports")) std::cout << result.dump() << std::endl;
        else if (result.contains("distros")) {
            for (auto &name : result.at("distros")) std::cout << name.get<string>() << '\n';
        } else if (result.contains("attached")) {
            for (auto &device : result.at("attached")) {
                std::cout << "已挂载 " << field(device,"bus") << " 至本地端口 " << device.at("rhport");
                for (auto &node : device.at("nodes")) std::cout << " " << node.get<string>();
                for (auto &link : device.at("symlinks")) std::cout << " " << field(link,"link");
                std::cout << '\n';
                if (field(device,"dialoutWarning",false)) std::cout << field(device,"dialoutHint") << '\n';
            }
        } else std::cout << "已卸载本地端口 " << result.at("detached") << '\n';
        return 0;
    } catch (const std::exception &error) {
        if (json) std::cout << Json{{"ok",false},{"error",error.what()}}.dump() << std::endl;
        else std::cerr << "USB/IP " << error.what() << std::endl;
        return 1;
    }
}
} // namespace sm::sensors
