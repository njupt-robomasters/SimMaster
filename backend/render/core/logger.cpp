#include "logger.hpp"
#include "json.hpp"
#include <cstdlib>
#include "app_version.hpp"
#include "platform/host.hpp"
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <iomanip>
#include <iostream>
#include <vector>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace render {

namespace {
std::string formatTimestamp(bool forFileName) {
    using namespace std::chrono;
    const auto now = system_clock::now();
    const auto ms = duration_cast<milliseconds>(now.time_since_epoch()) % 1000;
    const std::time_t tt = system_clock::to_time_t(now);
    std::tm tm{};
    platform::localTime(tt, tm);
    char buf[64];
    if (forFileName) {
        std::snprintf(buf, sizeof(buf), "%04d-%02d-%02d_%02d-%02d-%02d",
                      tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday,
                      tm.tm_hour, tm.tm_min, tm.tm_sec);
    } else {
        std::snprintf(buf, sizeof(buf), "%04d-%02d-%02d %02d:%02d:%02d.%03d",
                      tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday,
                      tm.tm_hour, tm.tm_min, tm.tm_sec, static_cast<int>(ms.count()));
    }
    return buf;
}
} // namespace

bool parseLogLevel(const std::string &text, LogLevel &out) {
    std::string lower = text;
    std::transform(lower.begin(), lower.end(), lower.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    if (lower == "debug") { out = LogLevel::Debug; return true; }
    if (lower == "info") { out = LogLevel::Info; return true; }
    if (lower == "warn") { out = LogLevel::Warn; return true; }
    if (lower == "error") { out = LogLevel::Error; return true; }
    return false;
}

const char *logLevelName(LogLevel level) {
    switch (level) {
    case LogLevel::Debug: return "DEBUG";
    case LogLevel::Info: return "INFO";
    case LogLevel::Warn: return "WARN";
    case LogLevel::Error: return "ERROR";
    }
    return "INFO";
}

namespace {
const char *logLevelPadded(LogLevel level) {
    switch (level) {
    case LogLevel::Debug: return "DEBUG";
    case LogLevel::Info: return "INFO ";
    case LogLevel::Warn: return "WARN ";
    case LogLevel::Error: return "ERROR";
    }
    return "INFO ";
}
} // namespace

RollingLogger &logger() {
    static RollingLogger instance;
    return instance;
}

void RollingLogger::configure(const std::filesystem::path &logDir, LogLevel level,
                              uint64_t maxTotalBytes, uint64_t maxFileBytes, int retentionDays) {
    std::lock_guard lock(mutex_);
    closeWriterLocked();
    logDir_ = logDir;
    maxFileBytes_ = std::max<uint64_t>(1024, maxFileBytes);
    // maxTotalBytes == 0 means unlimited (never delete historical log files by size).
    maxTotalBytes_ = maxTotalBytes == 0 ? 0 : std::max<uint64_t>(1024, maxTotalBytes);
    retentionDays_ = std::max(0, retentionDays);
    minLevel_.store(static_cast<int>(level), std::memory_order_relaxed);
    configured_ = !logDir_.empty();
    if (configured_) {
        std::error_code ec;
        std::filesystem::create_directories(logDir_, ec);
        sessionStamp_ = formatTimestamp(true);
        sequence_ = 0;
        const auto crashPath = logDir_ / ("render_crash_" + sessionStamp_ + ".log");
        crashPathReady_.store(false, std::memory_order_release);
#ifdef _WIN32
        const std::wstring wpath = crashPath.wstring();
        if (!wpath.empty() && wpath.size() < std::size(crashPathW_)) {
            std::memcpy(crashPathW_, wpath.c_str(), (wpath.size() + 1) * sizeof(wchar_t));
            crashPathReady_.store(true, std::memory_order_release);
        }
#else
        const std::string upath = crashPath.u8string();
        if (!upath.empty() && upath.size() < std::size(crashPathUtf8_)) {
            std::memcpy(crashPathUtf8_, upath.c_str(), upath.size() + 1);
            crashPathReady_.store(true, std::memory_order_release);
        }
#endif
        pruneLocked();
    } else {
        crashPathReady_.store(false, std::memory_order_release);
    }
}

void RollingLogger::setGraphicsInfo(const std::string &name, const std::string &driver) {
    std::lock_guard lock(mutex_);
    graphics_ = "gpu=" + name + " driver=" + driver;
    if (std::getenv("SIMMASTER_RENDER_NONCE"))
        std::cerr << "SIMMASTER_GRAPHICS " << json::stringify(json::Object{{"gpu", name}, {"driver", driver}}) << '\n';
    if (stream_.is_open()) {
        const auto line = formatTimestamp(false) + " INFO  [RENDER] " + graphics_ + "\n";
        stream_ << line;
        currentBytes_ += line.size();
    }
}

void RollingLogger::setLevel(LogLevel level) {
    minLevel_.store(static_cast<int>(level), std::memory_order_relaxed);
}

void RollingLogger::setMaxTotalBytes(uint64_t bytes) {
    std::lock_guard lock(mutex_);
    maxTotalBytes_ = bytes == 0 ? 0 : std::max<uint64_t>(1024, bytes);
    if (configured_ && (maxTotalBytes_ > 0 || retentionDays_ > 0)) pruneLocked();
}

void RollingLogger::setRetentionDays(int days) {
    std::lock_guard lock(mutex_);
    retentionDays_ = std::max(0, days);
    if (configured_ && (retentionDays_ > 0 || maxTotalBytes_ > 0)) pruneLocked();
}

void RollingLogger::write(LogLevel level, const std::string &message) {
    if (static_cast<int>(level) < minLevel_.load(std::memory_order_relaxed)) return;
    const std::string line = formatTimestamp(false) + " " + logLevelPadded(level) + " [RENDER] " + message + "\n";
    if (level >= LogLevel::Error) {
        std::cerr << line;
        std::cerr.flush();
    }
    std::lock_guard lock(mutex_);
    if (!configured_) return;
    try {
        ensureWriterLocked(line.size());
        if (stream_.is_open()) {
            stream_.write(line.data(), static_cast<std::streamsize>(line.size()));
            stream_.flush();
            currentBytes_ += line.size();
        }
    } catch (...) {
        // Logger must never interrupt rendering.
    }
}

void RollingLogger::writeCrashSync(const char *message) noexcept {
    if (!message) return;
    // Strictly async-signal-safe: stack buffer + raw OS descriptors only (no heap/mutex/fstream/localtime).
    char buf[1024];
    size_t pos = 0;
    auto append = [&](const char *s) noexcept {
        if (!s) return;
        while (*s && pos + 2 < sizeof(buf)) buf[pos++] = *s++;
    };
    append("ERROR [FATAL] [RENDER] version=");
    append(kAppVersion);
    append(" ");
    append(message);
    buf[pos++] = '\n';
#ifdef _WIN32
    DWORD written = 0;
    HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    if (err && err != INVALID_HANDLE_VALUE) {
        WriteFile(err, buf, static_cast<DWORD>(pos), &written, nullptr);
    }
    if (crashPathReady_.load(std::memory_order_acquire)) {
        HANDLE file = CreateFileW(crashPathW_, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                                  OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file && file != INVALID_HANDLE_VALUE) {
            WriteFile(file, buf, static_cast<DWORD>(pos), &written, nullptr);
            CloseHandle(file);
        }
    }
#else
    auto writeAllFd = [](int fd, const char *data, size_t len) noexcept {
        size_t off = 0;
        while (off < len) {
            const ssize_t n = ::write(fd, data + off, len - off);
            if (n <= 0) break;
            off += static_cast<size_t>(n);
        }
    };
    writeAllFd(STDERR_FILENO, buf, pos);
    if (crashPathReady_.load(std::memory_order_acquire)) {
        const int fd = ::open(crashPathUtf8_, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (fd >= 0) {
            writeAllFd(fd, buf, pos);
            ::close(fd);
        }
    }
#endif
}

void RollingLogger::pruneOldFiles() {
    std::lock_guard lock(mutex_);
    if (configured_) pruneLocked();
}

void RollingLogger::shutdown() {
    std::lock_guard lock(mutex_);
    closeWriterLocked();
    crashPathReady_.store(false, std::memory_order_release);
    configured_ = false;
}

void RollingLogger::closeWriterLocked() {
    if (stream_.is_open()) {
        stream_.flush();
        stream_.close();
    }
    activeFile_.clear();
    currentBytes_ = 0;
}

void RollingLogger::ensureWriterLocked(size_t incomingBytes) {
    const uint64_t effectiveMaxFileBytes =
        maxTotalBytes_ > 0 ? std::min(maxFileBytes_, maxTotalBytes_) : maxFileBytes_;
    if (stream_.is_open() && currentBytes_ + incomingBytes > effectiveMaxFileBytes) {
        closeWriterLocked();
    }
    if (stream_.is_open()) return;

    std::error_code ec;
    std::filesystem::create_directories(logDir_, ec);
    pruneLocked();

    constexpr int kMaxLogSequence = 10000;
    bool opened = false;
    while (sequence_ < kMaxLogSequence) {
        char suffix[20]{};
        if (++sequence_ > 1) std::snprintf(suffix, sizeof(suffix), "_%02d", sequence_);
        activeFile_ = logDir_ / ("render_" + sessionStamp_ + suffix + ".log");
        if (platform::createExclusiveFile(activeFile_)) {
            opened = true;
            break;
        }
        if (!std::filesystem::exists(activeFile_, ec)) return;
    }
    if (!opened) return;
    stream_.open(activeFile_, std::ios::binary | std::ios::out);
    const std::string prefix = formatTimestamp(false) + " INFO  [RENDER] os=" RENDER_OS " ";
    const std::string header = prefix + "version=" + kAppVersion + (graphics_.empty() ? "" : " " + graphics_) + "\n";
    stream_ << header;
    currentBytes_ = header.size();
}

void RollingLogger::pruneLocked() {
    if (maxTotalBytes_ == 0 && retentionDays_ <= 0) return;
    std::error_code ec;
    if (logDir_.empty() || !std::filesystem::exists(logDir_, ec)) return;

    struct Entry {
        std::filesystem::path path;
        std::filesystem::file_time_type mtime;
        uint64_t size;
    };
    std::vector<Entry> files;
    uint64_t totalBytes = 0;

    const auto nowFt = std::filesystem::file_time_type::clock::now();
    const auto maxAge = std::chrono::hours(24LL * std::max(0, retentionDays_));

    for (const auto &item : std::filesystem::directory_iterator(logDir_, ec)) {
        if (!item.is_regular_file(ec)) continue;
        if (item.path().extension() != ".log") continue;
        const uint64_t sz = item.file_size(ec);
        if (ec) { ec.clear(); continue; }
        const auto mt = item.last_write_time(ec);
        if (ec) { ec.clear(); continue; }
        if (retentionDays_ > 0 && (activeFile_.empty() || item.path() != activeFile_) && (nowFt - mt) > maxAge) {
            std::error_code rmEc;
            if (std::filesystem::remove(item.path(), rmEc) && !rmEc) continue;
        }
        totalBytes += sz;
        files.push_back({item.path(), mt, sz});
    }
    if (maxTotalBytes_ == 0 || totalBytes <= maxTotalBytes_) return;

    // Delete oldest non-active *.log across ALL components until totalBytes <= maxTotalBytes_.
    std::sort(files.begin(), files.end(), [](const Entry &a, const Entry &b) {
        if (a.mtime != b.mtime) return a.mtime < b.mtime;
        return a.path.filename().u8string() < b.path.filename().u8string();
    });

    for (const auto &entry : files) {
        if (totalBytes <= maxTotalBytes_) break;
        if (!activeFile_.empty() && entry.path == activeFile_) continue;
        std::error_code rmEc;
        if (std::filesystem::remove(entry.path, rmEc) && !rmEc) {
            totalBytes = totalBytes >= entry.size ? totalBytes - entry.size : 0;
        }
    }
}

} // namespace render
