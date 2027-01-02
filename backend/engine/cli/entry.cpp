#include "cli.hpp"
#include "launch.hpp"
#include "sensors/usbip_cli.hpp"
#include "engine_version.hpp"

namespace sm::cli {
namespace {
int help() {
    std::cout << R"(SimMaster.Engine [serve] [选项]

  serve                       启动本机引擎
  configure [--config-dir DIR] 交互设置端口、空闲时间、局域网网卡和自动挂载
  register | unregister       注册或移除当前用户的 simmaster-engine://launch
  doctor | check              外设自检，详见 doctor --help
  usbip --help                USB/IP 挂载与卸载
  --version | --help          查看版本或帮助

  --port N|N-M                单个端口、升序范围或 0（随机）
  --listen IPv4[/前缀]        127.0.0.1 限本机，其他网卡或网段须同时指定 --allow-lan
  --allow-lan                 开启配对调试，配对码仅本机主控可见
  --allow-origin URL          额外信任的 HTTP(S) 来源，可重复
  --idle-timeout-ms N         无客户端及活跃外设时自动退出，默认 30000 毫秒
  --keep-alive                保持运行
  --no-auto-mount             关闭外设自动挂载
  --dry-run                   只打印生效配置，不启动服务
  --config-dir DIR            配置目录，默认引擎旁的 user_data
  --cache-dir DIR  --log-dir DIR  --assets-dir DIR  --qemu-dir DIR  --render-path FILE
  --loopback-only             限本机，禁用局域网和外设自动挂载
  --ephemeral-sensors  --exit-on-stdin-eof  --headless
  --session-token HEX         指定 64 位十六进制内嵌会话令牌
  --session-token-stdin       从标准输入首行读取 64 位十六进制内嵌会话令牌

网页自动检测 127.0.0.1:18740–18744，其他端口请手动连接。
内嵌、无头、测试模式和 --port 0 忽略保存的配置。
双击启动会注册引擎并打开 SimMaster 网页。网页唤起只启动引擎。
)";
    return 0;
}

bool wantsHelp(const Strings &args) {
    return args.size() == 2 && (args[1] == "--help" || args[1] == "-h");
}

void onlyCommand(const Strings &args) {
    require(args.size() == 1, "该命令不接受其他参数");
}
} // namespace

int dispatchEngine(const Strings &args) {
    if (args.empty()) {
        if (!desktopLaunch()) return help();
        backgroundLaunch();
        return serve(Options({}), Launch::Desktop);
    }
    const auto &command = args.front();
    if (command == "--protocol") {
        require(args.size() == 2 && isLaunchUri(args[1]), "无效的引擎启动链接");
        backgroundLaunch();
        return serve(Options({}), Launch::Protocol);
    }
    if (command == "--version" || command == "-v") {
        onlyCommand(args);
        std::cout << ENGINE_VERSION << std::endl;
        return 0;
    }
    if (command == "--help" || command == "-h" || command == "help") {
        onlyCommand(args);
        return help();
    }
    if (command == "register" || command == "--register") {
        if (wantsHelp(args)) {
            std::cout << "SimMaster.Engine register\n\n  为当前用户注册 simmaster-engine://launch 协议处理器。\n";
            return 0;
        }
        onlyCommand(args);
        registerEngine();
        std::cout << "已注册 SimMaster.Engine\n";
        return 0;
    }
    if (command == "unregister" || command == "--unregister") {
        if (wantsHelp(args)) {
            std::cout << "SimMaster.Engine unregister\n\n  移除当前用户的 simmaster-engine://launch 协议处理器。\n";
            return 0;
        }
        onlyCommand(args);
        unregisterEngine();
        std::cout << "已移除 SimMaster.Engine 注册\n";
        return 0;
    }
    auto rest = [&] { return Strings(args.begin() + 1, args.end()); };
    if (command == "doctor" || command == "check") return runDoctor(rest());
    if (command == "usbip") return sensors::runUsbip(rest());
    if (command == "configure") {
        if (wantsHelp(args)) {
            std::cout << "SimMaster.Engine configure [--config-dir DIR]\n\n"
                      << "  交互设置默认端口、空闲退出时间、局域网网卡和外设自动挂载。\n";
            return 0;
        }
        configure(rest(), std::cin, std::cout);
        return 0;
    }
    if (command == "serve" && wantsHelp(args)) return help();
    Options opts(command == "serve" ? rest() : args);
    if (opts.dryRun) {
        std::cout << effectiveSettings(opts).dump(2) << '\n';
        return 0;
    }
    return serve(std::move(opts), Launch::CommandLine);
}
} // namespace sm::cli
