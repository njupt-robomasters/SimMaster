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
constexpr size_t captureLimit = 1 << 20;

// render's stderr already uses the rolling log format. Forward its severity
// before applying the engine's threshold and keep the original crash time.
constexpr bool renderError(string_view line) {
    constexpr size_t prefix = string_view("YYYY-MM-DD HH:MM:SS.mmm ").size();
    if (line.size() < prefix || line[4] != '-' || line[7] != '-' || line[10] != ' ' ||
        line[13] != ':' || line[16] != ':' || line[19] != '.' || line[23] != ' ') return false;
    const auto body = line.substr(prefix);
    return body.starts_with("ERROR [RENDER] ") || body.starts_with("ERROR [FATAL] [RENDER] ");
}
static_assert(renderError("2027-01-01 12:00:00.123 ERROR [RENDER] submit failed"));
static_assert(renderError("2027-01-01 12:00:00.123 ERROR [FATAL] [RENDER] lost"));
static_assert(!renderError("2027-01-01 12:00:00.123 INFO  [RENDER] last level=ERROR"));

struct DesktopFile {
    fs::path path;
    fs::file_time_type modified;
    bool active;
};
bool desktopFilename(const string &name) {
    return name == "desktop.log" || (name.starts_with("desktop") && name.ends_with(".log") &&
        name.size() >= 12 && (name[7] == '_' || name[7] == '-' || name[7] == '.'));
}

std::vector<DesktopFile> desktopFiles(const fs::path &dir, size_t &errors) {
    std::vector<DesktopFile> files;
    std::error_code ec;
    for (fs::directory_iterator it(dir, ec), end; !ec && it != end; it.increment(ec)) {
        auto name = lower(utf8(it->path().filename()));
        if (!desktopFilename(name)) continue;
        std::error_code itemError;
        auto status = it->symlink_status(itemError);
        if (itemError) { ++errors; continue; }
        if (!fs::is_regular_file(status)) continue;
        auto modified = it->last_write_time(itemError);
        if (itemError) { ++errors; continue; }
        files.push_back({it->path(), modified, name == "desktop.log"});
    }
    if (ec) ++errors;
    std::sort(files.begin(), files.end(), [](const auto &a, const auto &b) {
        if (a.active != b.active) return a.active;
        if (a.modified != b.modified) return a.modified > b.modified;
        return a.path > b.path;
    });
    return files;
}

// Only resume at a complete desktop record. A cut through a stack or a multiline
// diagnostic could otherwise leave an unlabelled private continuation at the front.
size_t nextDesktopRecord(const string &text) {
    for (auto i = text.find('\n'); i != string::npos; i = text.find('\n', i + 1)) {
        string_view rest(text.data() + i + 1, text.size() - i - 1);
        if (rest.size() >= 40 && rest[4] == '-' && rest[7] == '-' && rest.substr(30).starts_with("[DESKTOP] ")) return i + 1;
    }
    return text.size();
}
string desktopTail(const fs::path &dir, size_t &errors, bool &truncated) {
    std::deque<string> parts;
    size_t remaining = captureLimit;
    for (const auto &file : desktopFiles(dir, errors)) {
        if (!remaining) { truncated = true; break; }
        std::ifstream input(file.path, std::ios::binary | std::ios::ate);
        const std::streamoff length = input.tellg();
        if (length < 0) { ++errors; continue; }
        if (!length) continue;
        // Include the preceding byte to tell whether the first line is complete.
        const bool cut = length > static_cast<std::streamoff>(remaining);
        const auto size = cut ? remaining + 1 : static_cast<size_t>(length);
        input.seekg(length - static_cast<std::streamoff>(size));
        string part(size, '\0');
        if (!input.read(part.data(), static_cast<std::streamsize>(size))) { ++errors; continue; }
        if (cut) {
            truncated = true;
            part.erase(0, nextDesktopRecord(part));
        }
        remaining -= part.size();
        parts.push_front(std::move(part));
        if (cut) break;
    }
    string result;
    for (const auto &part : parts) result += part;
    return result;
}
} // namespace

void Log::Window::append(const string &entry) {
    if (entry.size() > captureLimit) { truncated = true; return; }
    while (bytes + entry.size() > captureLimit) {
        bytes -= entries.front().size();
        entries.pop_front();
        truncated = true;
    }
    entries.push_back(entry);
    bytes += entry.size();
}
string Log::Window::text() const {
    string result;
    result.reserve(bytes);
    for (const auto &entry : entries) result += entry;
    return result;
}
Log::Log(const fs::path &directory) : dir(directory) {
    fs::create_directories(dir);
    rotate();
    write("BOOT", "SimMaster.Engine " ENGINE_VERSION " (PID=" + to_string(processId()) + ")");
}
void Log::rotate() {
    if (stream.is_open()) stream.close();
    struct EngineLogFile {
        fs::path path;
        fs::file_time_type modified;
        uintmax_t size;
    };
    std::vector<EngineLogFile> files;
    std::error_code ec;
    for (fs::directory_iterator it(dir, ec), end; !ec && it != end; it.increment(ec)) {
        const auto name = utf8(it->path().filename());
        if (!name.starts_with("SimMasterEngine_") || !name.ends_with(".log")) continue;
        std::error_code itemEc;
        const auto status = it->symlink_status(itemEc);
        if (itemEc || !fs::is_regular_file(status)) continue;
        const auto modified = it->last_write_time(itemEc);
        if (itemEc) continue;
        const auto size = it->file_size(itemEc);
        if (itemEc) continue;
        files.push_back({it->path(), modified, size});
    }
    std::sort(files.begin(), files.end(), [](const auto &a, const auto &b) {
        if (a.modified != b.modified) return a.modified > b.modified;
        return a.path > b.path;
    });
    uintmax_t total = 0;
    const auto now = fs::file_time_type::clock::now();
    for (const auto &item : files) {
        total += item.size;
        if ((maxBytes && total > maxBytes) || (retention && now - item.modified > std::chrono::days(retention))) {
            std::error_code rmEc;
            fs::remove(item.path, rmEc);
        }
    }
    current = dir / ("SimMasterEngine_" + timestamp("%Y-%m-%d_%H-%M-%S") + ".log");
    stream.open(current, std::ios::app | std::ios::binary);
    std::error_code szEc;
    currentBytes = fs::is_regular_file(current, szEc) ? static_cast<size_t>(fs::file_size(current, szEc)) : 0;
}
void Log::write(const string &section, const string &message, bool warning) {
    record(section, message, warning ? Severity::Warn : Severity::Info);
}
void Log::error(const string &section, const string &message) {
    record(section, message, Severity::Error);
}
void Log::record(const string &section, const string &message, Severity severity) {
    const bool forwarded = section == "RENDER" && renderError(message);
    if (forwarded) severity = Severity::Error;
    std::lock_guard lock(mutex);
    if (severity != Severity::Error && (level == "Error" || (level == "Warn" && severity == Severity::Info))) return;
    const char *label = severity == Severity::Error ? " ERROR [" : severity == Severity::Warn ? " WARN  [" : " INFO  [";
    string clean;
    string_view body = message;
    if (!forwarded && message.find_first_of("\r\n") != string::npos) {
        clean = message;
        for (char &c : clean) if (c == '\r' || c == '\n') c = ' ';
        body = clean;
    }
    auto line = forwarded ? string(body) + "\n" : timestamp("%Y-%m-%d %H:%M:%S") + label + section + "] " + string(body) + "\n";
    recent[section == "MCU" ? "mcu" : section == "RENDER" ? "render" : "engine"].append(line);
    if (currentBytes >= (2 << 20)) rotate();
    if (!stream.is_open()) stream.open(current, std::ios::app | std::ios::binary);
    stream.write(line.data(), static_cast<std::streamsize>(line.size()));
    stream.flush();
    if (!stream) {
        ++writeErrors;
        stream.clear();
        stream.close();
    } else {
        currentBytes += line.size();
    }
}
void Log::policy(const Json &p) {
    std::lock_guard lock(mutex);
    const auto nextLevel = field(p, "level", level);
    require(nextLevel == "Error" || nextLevel == "Warn" || nextLevel == "Info" || nextLevel == "Debug", "Invalid log level");
    level = nextLevel;
    int requested = field(p, "maxTotalBytes", int(maxBytes));
    maxBytes = requested <= 0 ? 0 : std::clamp(requested, 1 << 20, 1024 << 20);
    retention = std::clamp(field(p, "retentionDays", retention), 0, 365);
}
Json Log::bundle() {
    Json result;
    Strings truncated;
    size_t diskErrors;
    {
        std::lock_guard lock(mutex);
        for (auto name : {"engine", "mcu", "render"}) {
            const auto &window = recent[name];
            result[string(name) + "LogText"] = window.text();
            if (window.truncated) truncated.push_back(name);
        }
        diskErrors = writeErrors;
    }
    // Reading the desktop process's files must not stall engine log writers.
    size_t desktopErrors = 0;
    bool desktopTruncated = false;
    result["desktopLogText"] = desktopTail(dir, desktopErrors, desktopTruncated);
    if (desktopTruncated) truncated.emplace_back("desktop");
    result["capture"] = {{"truncated", truncated}, {"desktopReadErrors", desktopErrors}, {"engineWriteErrors", diskErrors}};
    result["generatedAtIso"] = timestamp("%Y-%m-%dT%H:%M:%S", true) + "Z";
    return result;
}
} // namespace sm
