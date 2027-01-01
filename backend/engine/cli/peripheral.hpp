#pragma once
#include "core/base.hpp"

namespace sm::cli::peripheral {
constexpr auto mvsLauncher = "/opt/MVS/bin/MVS.sh";
constexpr auto mvsConfig = "/opt/MVS/bin/Cfg/LocalConfig.ini";

struct Request {
    string scope = "summary", action = "check", distro;
    bool preview = false, json = false, menu = false, redirect = false;
    string device, format = "MJPG", config = mvsConfig;
    int width = 1440, height = 1080, fps = 60, baud = 115200;
    bool cameraDefaults = true;
    std::optional<int> exposure, gain;
    Bytes send;
    std::optional<double> duration;
    string host;
    uint16_t port = 56000;
};

struct Output {
    int code;
    string text;
    explicit operator bool() const { return code == 0; }
};
using Runner = std::function<Output(const Strings &, bool live)>;
struct Report {
    const Request &request;
    Runner execute;
    Json details = Json::object();
    Strings messages;
    std::vector<Strings> commands;

    Report(const Request &r, Runner runner) : request(r), execute(std::move(runner)) {}

    void note(const string &message);
    void show(const Strings &args);
    Output probe(const Strings &args);
    Output run(const Strings &args, bool live = false);
    void finish(int code, const string &error = {});
};

string shellWords(const Strings &args);
bool terminal();
int parseNumber(string_view name, string_view value, int low, int high);
Request parseRequest(const Strings &args);
bool selectWsl(Request &request, Report &report, const Strings &distros);
void checkEnvironment(Request &request, Report &report);
Runner systemRunner(const Request &request);
void dependencies(Report &report);
Strings deviceNodes(Report &report, const string &prefix);
bool hasTool(Report &report, const string &tool);
bool canAccess(Report &report, const string &path);
void camera(Report &report);
void checkMvs(Report &report);
void fixMvs(Report &report);
Bytes parseHex(string_view text);
string hexAscii(View bytes);
struct SerialConnection {
    std::function<void(View)> write;
    std::function<size_t(std::span<uint8_t>)> read;
    std::function<bool()> stopped;
    std::function<std::optional<string>()> input;
};
void runTerminal(Report &report, const SerialConnection &port);
void serial(Report &report);
void lidar(Report &report);

#ifdef _WIN32
// Only interactive CDC and binary UDP samples need a bidirectional pipe in WSL.
class WslPipe {
    struct Native;
    std::unique_ptr<Native> native;
public:
    WslPipe(const string &distro, const Strings &command);
    ~WslPipe();
    WslPipe(const WslPipe &) = delete;
    void write(View bytes);
    size_t read(std::span<uint8_t> buffer);
};
void requireSocat(Report &report);
Output invokeWsl(const string &distro, const Strings &command, bool live);
#endif
} // namespace sm::cli::peripheral
