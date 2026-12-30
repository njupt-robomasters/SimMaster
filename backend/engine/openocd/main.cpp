#include "probe.hpp"
#include <csignal>

namespace sm {
namespace {
volatile std::sig_atomic_t stopping = 0;
void stop(int) { stopping = 1; }
int endpoint() {
    if (auto port = std::getenv("SIMMASTER_MEM_PORT")) return int(number(port));
    auto engine = executableDir().parent_path().parent_path();
    auto dir = engine / "user_data";
    if (auto config = std::getenv("SIMMASTER_CONFIG_DIR")) dir = pathOf(config);
    else if (lower(utf8(engine.parent_path().filename())) == "resources") {
        auto desktop = engine.parent_path().parent_path();
#ifdef __APPLE__
        desktop = desktop.parent_path().parent_path();
#endif
        dir = desktop / "user_data";
    }
    auto file = dir / "swd";
    if (!fs::is_regular_file(file)) return 0;
    return int(number(trim(readFile(file))));
}
void describe(const string &command, int port) {
    if (command == "adapter list") std::cerr << "cmsis-dap\n";
    if (command.starts_with("echo ")) {
        auto text = command.substr(5);
        for (auto [key, val] : {std::pair<string,string>{"[adapter name]","cmsis-dap"},{"[transport select]","swd"}})
            if (auto pos = text.find(key); pos != text.npos) text.replace(pos,key.size(),val);
        std::cerr << text << '\n';
    }
    if (!command.starts_with("puts EP_PROFILE_BEGIN")) return;
    std::cerr << "EP_PROFILE_BEGIN\n";
    for (auto &s : Strings{"adapter driver cmsis-dap", "cmsis-dap backend tcp", "cmsis-dap tcp host 127.0.0.1",
                          "cmsis-dap tcp port " + to_string(port), "transport select swd"}) {
        if (!port && s.starts_with("cmsis-dap tcp port")) continue;
        std::cerr << "EP_PROFILE_WORD=";
        for (unsigned char c : s) std::cerr << (c == ' ' ? ":" : hex(c,6));
        std::cerr << '\n';
    }
    std::cerr << "EP_PROFILE_END\n";
}
std::optional<int> forward(const Strings &args) {
    auto configured = std::getenv("SIMMASTER_REAL_OPENOCD");
    auto search = std::getenv("PATH");
    if (std::getenv("SIMMASTER_OPENOCD_FORWARDING")) return {};
    auto name = configured ? pathOf(configured) : pathOf(exe("openocd"));
    auto paths = name.is_absolute() ? Strings{""} : split(search ? search : "",
#ifdef _WIN32
        ';'
#else
        ':'
#endif
    );
    for (auto &dir : paths) {
        if (dir.empty() && !name.is_absolute()) continue;
        auto path = pathOf(dir) / name;
        std::error_code ec;
        if (!fs::is_regular_file(path,ec) || fs::equivalent(path,executableDir()/exe("openocd"),ec)) continue;
        if (fs::is_regular_file(path.parent_path().parent_path()/"scripts/interface/simmaster.cfg")) continue;
        Child child(path,args,{{"SIMMASTER_OPENOCD_FORWARDING","1"}},[](auto &line){ std::cerr << line << '\n'; });
        while (!stopping && !child.wait(100ms)) {}
        return child.exitCode();
    }
    return {};
}
struct Client {
    Socket socket;
    std::atomic<bool> done{false};
    std::jthread worker;
    Client(Socket socket, Shell &shell, bool gdb) : socket(std::move(socket)), worker([this,&shell,gdb] {
        try {
            this->socket.set_option(Tcp::no_delay(true));
            if (gdb) gdbSession(this->socket,shell);
            else tclSession(this->socket,shell);
        } catch (const asio::system_error &e) {
            if (e.code()!=asio::error::eof && e.code()!=asio::error::connection_reset && !shell.shutdown)
                std::cerr << "Error: " << e.what() << '\n';
        } catch (const std::exception &e) { std::cerr << "Error: " << e.what() << '\n'; }
        done = true;
    }) {}
    ~Client() { interrupt(socket); }
};
void serve(Shell &shell) {
    Listener gdb(io()), fallback(io());
    if (shell.gdb) listen(gdb,uint16_t(*shell.gdb));
    if (shell.tcl) {
        listen(fallback);
        auto tcl = shell.probe.startTcl(uint16_t(*shell.tcl),fallback.local_endpoint().port());
        std::cerr << "Info : Listening on port " << tcl << " for tcl connections\n";
    }
    if (shell.gdb) std::cerr << "Info : Listening on port " << gdb.local_endpoint().port() << " for gdb connections\n";
    std::vector<std::unique_ptr<Client>> clients;
    auto check = Clock::now();
    const bool managed = std::getenv("SIMMASTER_MEM_PORT") && std::getenv("SIMMASTER_CONFIG_DIR");
    while (!stopping && !shell.shutdown) {
        if (managed && stdinClosed()) break;
        if (Clock::now() >= check) {
            shell.probe.halted();
            check = Clock::now()+200ms;
        }
        std::erase_if(clients,[](auto &client){return client->done.load();});
        for (auto listener : {&gdb,&fallback}) {
            if (!listener->is_open()) continue;
            Socket peer(io());
            asio::error_code ec;
            listener->accept(peer,ec);
            if (!ec && clients.size() < 32) clients.push_back(std::make_unique<Client>(std::move(peer),shell,listener == &gdb));
        }
        std::this_thread::sleep_for(2ms);
    }
    shell.shutdown = true;
}
int launch(const Strings &args) {
    Strings commands;
    bool virtualProbe = false, realInterface = false, version = false, noInit = false;
    string target;
    for (size_t i = 0; i < args.size(); ++i) {
        auto arg = args[i];
        if (arg == "--") break;
        if (arg == "-v" || arg == "--version") version = true;
        if (arg == "-s" || arg == "--search" || arg == "-l" || arg == "--log_output") { ++i; continue; }
        if (arg == "-c" || arg == "--command") commands.push_back(args.at(++i));
        else if (arg.starts_with("--command=")) commands.push_back(arg.substr(10));
        else if (arg.starts_with("-c")) commands.push_back(arg.substr(2));
        else {
            if (arg == "-f" || arg == "--file") arg = args.at(++i);
            else if (arg.starts_with("--file=")) arg.erase(0,7);
            else if (arg.starts_with("-f")) arg.erase(0,2);
            else continue;
            auto file = pathOf(arg);
            auto parent = lower(utf8(file.parent_path().filename()));
            if (lower(utf8(file.filename())) == "simmaster.cfg") virtualProbe = true;
            else if (parent == "interface") realInterface = true;
            else if (parent == "target") target = lower(utf8(file.stem()));
        }
    }
    noInit = std::find(commands.begin(),commands.end(),"noinit") != commands.end();
    if (!virtualProbe) {
        if (auto code = forward(args)) return *code;
        require(version || noInit,"External OpenOCD not found. Set SIMMASTER_REAL_OPENOCD.");
    } else require(!realInterface,"Select one OpenOCD interface");
    std::cerr << banner << '\n';
    if (version) return 0;
    auto port = endpoint();
    if (noInit) { for (auto &s : commands) describe(s,port); return 0; }
    if (!port) throw std::runtime_error("TARGET_NOT_CONNECTED");
    Probe probe(port);
    require(target.empty() || target == lower(field(probe.profile,"debugTarget")),"Target does not match the active SWD board");
    std::cerr << "Info : SimMaster virtual SWD: board=" << field(probe.profile,"model") << ", chip=" << field(probe.profile,"chip")
              << ", endpoint=127.0.0.1:" << port << "\nInfo : [" << probe.target << "] Cortex-" << field(probe.profile,"core")
              << " r0p1 processor detected\nInfo : [" << probe.target << "] target has 6 breakpoints, 4 watchpoints\n";
    Shell shell(probe);
    for (auto &command : commands) {
        auto response = shell.execute(command);
        if (!response.empty()) std::cerr << response << '\n';
        if (shell.shutdown) return 0;
    }
    if (shell.tcl || shell.gdb) serve(shell);
    return 0;
}
}
} // namespace sm
int main(int argc, char **argv) {
    std::signal(SIGINT,sm::stop);
    std::signal(SIGTERM,sm::stop);
#ifndef _WIN32
    std::signal(SIGPIPE,SIG_IGN);
#endif
    try { return sm::launch(sm::arguments(argc,argv)); }
    catch (const std::exception &e) {
        auto error = dynamic_cast<const std::system_error *>(&e);
        if (sm::string_view(e.what()) == "TARGET_NOT_CONNECTED" || (error && (error->code() == asio::error::eof ||
            error->code() == asio::error::connection_refused || error->code() == asio::error::connection_reset))) {
            std::cerr << "Error: Error connecting DP: cannot read IDR\nError: DP initialisation failed (TARGET_NOT_CONNECTED)\n";
        } else std::cerr << "Error: " << e.what() << '\n';
        return 1;
    }
}
