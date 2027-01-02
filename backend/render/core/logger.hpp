#pragma once
#include <atomic>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <sstream>
#include <string>

namespace render {

// Unified 4-level model aligned with the engine log policy.
enum class LogLevel : int {
    Debug,
    Info,
    Warn,
    Error
};

bool parseLogLevel(const std::string &text, LogLevel &out);
const char *logLevelName(LogLevel level);

class RollingLogger {
  public:
    static constexpr uint64_t kDefaultMaxFileBytes = 2ull * 1024ull * 1024ull;
    static constexpr uint64_t kDefaultMaxTotalBytes = 10ull * 1024ull * 1024ull;
    static constexpr int kDefaultRetentionDays = 7;

    void configure(const std::filesystem::path &logDir, LogLevel level,
                   uint64_t maxTotalBytes = kDefaultMaxTotalBytes,
                   uint64_t maxFileBytes = kDefaultMaxFileBytes,
                   int retentionDays = kDefaultRetentionDays);
    void setGraphicsInfo(const std::string &name, const std::string &driver);
    void setLevel(LogLevel level);
    LogLevel level() const { return static_cast<LogLevel>(minLevel_.load(std::memory_order_relaxed)); }
    void setMaxTotalBytes(uint64_t bytes);
    void setRetentionDays(int days);
    void write(LogLevel level, const std::string &message);
    void writeCrashSync(const char *message) noexcept;
    void pruneOldFiles();
    void shutdown();

  private:
    void ensureWriterLocked(size_t incomingBytes);
    void closeWriterLocked();
    void pruneLocked();

    std::mutex mutex_;
    std::filesystem::path logDir_;
    std::filesystem::path activeFile_;
    std::ofstream stream_;
    uint64_t currentBytes_ = 0;
    uint64_t maxFileBytes_ = kDefaultMaxFileBytes;
    uint64_t maxTotalBytes_ = kDefaultMaxTotalBytes;
    int retentionDays_ = kDefaultRetentionDays;
    int sequence_ = 0;
    std::string sessionStamp_;
    std::string graphics_;
    std::atomic<int> minLevel_{static_cast<int>(LogLevel::Info)};
    std::atomic<bool> crashPathReady_{false};
#ifdef _WIN32
    wchar_t crashPathW_[512]{};
#else
    char crashPathUtf8_[512]{};
#endif
    bool configured_ = false;
};

RollingLogger &logger();

template <class... Args>
void logMsg(LogLevel level, Args &&...args) {
    if (static_cast<int>(level) < static_cast<int>(logger().level())) return;
    std::ostringstream oss;
    (oss << ... << std::forward<Args>(args));
    logger().write(level, oss.str());
}

} // namespace render
