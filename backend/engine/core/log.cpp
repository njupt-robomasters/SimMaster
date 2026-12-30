#include "engine_version.hpp"
#include "log.hpp"
#include <iomanip>

namespace sm {
namespace {
string timestamp(const char *format, bool utc = false) {
    using namespace std::chrono;
    const auto time = system_clock::now();
    const auto seconds = system_clock::to_time_t(time);
    std::tm date{};
#ifdef _WIN32
    if (utc) gmtime_s(&date, &seconds); else localtime_s(&date, &seconds);
#else
    if (utc) gmtime_r(&seconds, &date); else localtime_r(&seconds, &date);
#endif
    std::ostringstream stream;
    stream << std::put_time(&date, format) << '.' << std::setfill('0') << std::setw(3)
           << duration_cast<milliseconds>(time.time_since_epoch()).count() % 1000;
    return stream.str();
}
void append(string &text, const string &line) {
    text += line;
    if (text.size() > (1 << 20)) text.erase(0, text.find('\n', text.size() - (1 << 20)) + 1);
}
}
Log::Log(const fs::path &directory) : dir(directory) {
    fs::create_directories(dir);
    rotate();
    write("BOOT", "SimMaster.Engine " ENGINE_VERSION " (PID=" + to_string(processId()) + ")");
}
void Log::rotate() {
    std::vector<fs::directory_entry> files;
    for (auto &item : fs::directory_iterator(dir)) {
        auto name = utf8(item.path().filename());
        if (item.is_regular_file() && !item.is_symlink() && name.starts_with("SimMasterEngine_") && name.ends_with(".log"))
            files.push_back(item);
    }
    std::sort(files.begin(), files.end(), [](auto &a, auto &b) { return a.last_write_time() > b.last_write_time(); });
    uintmax_t total = 0;
    for (auto &item : files) {
        total += item.file_size();
        if ((maxBytes && total > maxBytes) || (retention && fs::file_time_type::clock::now() - item.last_write_time() > std::chrono::days(retention))) {
            std::error_code ec;
            fs::remove(item.path(), ec);
        }
    }
    current = dir / ("SimMasterEngine_" + timestamp("%Y-%m-%d_%H-%M-%S") + ".log");
}
void Log::write(const string &section, const string &message, bool warning) {
    std::lock_guard lock(mutex);
    if (!warning && (level == "Warn" || level == "Error")) return;
    auto line = timestamp("%Y-%m-%d %H:%M:%S") + (warning ? " WARN  [" : " INFO  [") + section + "] " + message + "\n";
    append(recent[section == "MCU" || section == "RENDER" ? section : "Engine"], line);
    std::error_code ec;
    if (fs::file_size(current, ec) >= (2 << 20) && !ec) rotate();
    std::ofstream(current, std::ios::app | std::ios::binary) << line;
}
void Log::policy(const Json &p) {
    std::lock_guard lock(mutex);
    level = field(p, "level", level);
    int requested = field(p, "maxTotalBytes", int(maxBytes));
    maxBytes = requested <= 0 ? 0 : std::clamp(requested, 1 << 20, 1024 << 20);
    retention = std::clamp(field(p, "retentionDays", retention), 0, 365);
}
Json Log::bundle() {
    std::lock_guard lock(mutex);
    string desktop;
    for (auto &item : fs::directory_iterator(dir)) {
        auto name = lower(utf8(item.path().filename()));
        if (name.ends_with(".log") && name.find("desktop") != name.npos && !item.is_symlink() && item.is_regular_file())
            append(desktop, readFile(item.path()));
    }
    return {{"engineLogText", recent["Engine"]}, {"mcuLogText", recent["MCU"]}, {"renderLogText", recent["RENDER"]},
            {"desktopLogText", desktop}, {"generatedAtIso", timestamp("%Y-%m-%dT%H:%M:%S", true) + "Z"}};
}
} // namespace sm
