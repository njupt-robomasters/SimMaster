#pragma once
#include "logger.hpp"
#include <vector>

namespace render {
struct CliArgs {
    bool listAdapters = false;
    bool headless = false;
    bool showUi = false;
    bool noUi = false;
    bool noActivate = false;
    bool dx12Debug = false;
    bool allowSoftwareAdapter = false;
    bool rtFullRes = false;
    uint16_t hostPort = 0;
    std::string sessionToken;
    std::string adapter = "auto";
    std::filesystem::path configDir;
    std::filesystem::path logDir;
    std::filesystem::path cacheDir;
    std::filesystem::path assetsDir;
    bool hasLogLevel = false;
    LogLevel logLevel = LogLevel::Info;
    int logMaxMb = -1;
    int logRetentionDays = -1;
    std::filesystem::path assetPath;
    std::string arenaId = "rmuc2027_7v7";
    std::filesystem::path capturePath;
    unsigned width = 1280, height = 720;
    bool sizeSpecified = false;
    bool tierSpecified = false;
    int tier = 2;
    int rt = -1; // -1 = auto
    int camera = 1;
    int view = 1;
    int venue = 0;
    int preset = 0;
    int detailPanel = 0; // 1=quality, 2=ray, 3=imaging
    int hintPreview = 0;
    int propsPanel = -1; // 0..4 opens props panel on that tab
    int rtAoSamples = -1;
    std::string msaaOverride;
    float advanceSec = 0.f;
    std::string propEvents;
};

CliArgs parseArgs(const std::vector<std::string> &argv);
} // namespace render
