#include "logger.hpp"
#include "app_version.hpp"
#include "platform/platform.hpp"
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <iomanip>
#include <iostream>
#include <vector>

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
    if (lower == "trace") { out = LogLevel::Debug; return true; }
    if (lower == "debug") { out = LogLevel::Debug; return true; }
    if (lower == "info") { out = LogLevel::Info; return true; }
    if (lower == "warn" || lower == "warning") { out = LogLevel::Warn; return true; }
    if (lower == "error") { out = LogLevel::Error; return true; }
    if (lower == "fatal") { out = LogLevel::Error; return true; }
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
        crashFallbackPath_ = logDir_ / ("render_crash_" + sessionStamp_ + ".log");
        pruneLocked();
    } else {
        crashFallbackPath_.clear();
    }
}

namespace {
std::string graphicsField(std::string text) {
    if (text.size() > 192) text = "gpu=see-handshake driver=see-handshake";
    text.resize(192, ' ');
    return text;
}
} // namespace

void RollingLogger::setGraphicsInfo(const std::string &name, const std::string &driver) {
    std::lock_guard lock(mutex_);
    graphics_ = "gpu=" + name + " driver=" + driver;
    if (stream_.is_open()) {
        stream_.seekp(graphicsOffset_);
        stream_ << graphicsField(graphics_);
        stream_.seekp(0, std::ios::end);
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
    try {
        const std::string line = formatTimestamp(false) + " ERROR [FATAL] [RENDER] version=" + kAppVersion + " " + message + "\n";
        std::cerr << line;
        std::cerr.flush();
        if (mutex_.try_lock()) {
            std::lock_guard lock(mutex_, std::adopt_lock);
            if (configured_) {
                ensureWriterLocked(line.size());
                if (stream_.is_open()) {
                    stream_.write(line.data(), static_cast<std::streamsize>(line.size()));
                    stream_.flush();
                    currentBytes_ += line.size();
                }
            }
        } else if (!crashFallbackPath_.empty()) {
            std::ofstream fallback(crashFallbackPath_, std::ios::binary | std::ios::app);
            if (fallback.is_open()) {
                fallback.write(line.data(), static_cast<std::streamsize>(line.size()));
                fallback.flush();
            }
        }
    } catch (...) {
    }
}

void RollingLogger::pruneOldFiles() {
    std::lock_guard lock(mutex_);
    if (configured_) pruneLocked();
}

void RollingLogger::shutdown() {
    std::lock_guard lock(mutex_);
    closeWriterLocked();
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

    do {
        char suffix[20]{};
        if (++sequence_ > 1) std::snprintf(suffix, sizeof(suffix), "_%02d", sequence_);
        activeFile_ = logDir_ / ("render_" + sessionStamp_ + suffix + ".log");
        if (platform::createExclusiveFile(activeFile_)) break;
        if (!std::filesystem::exists(activeFile_, ec)) return;
    } while (true);
    stream_.open(activeFile_, std::ios::binary | std::ios::out);
    const std::string prefix = formatTimestamp(false) + " INFO  [RENDER] os=" RENDER_OS " ";
    graphicsOffset_ = static_cast<std::streamoff>(prefix.size());
    const std::string header = prefix + graphicsField(graphics_) + " version=" + kAppVersion + "\n";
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
