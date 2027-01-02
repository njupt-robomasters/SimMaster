#include "../../common/sha256.hpp"
#include "shader_cache.hpp"
#include "json.hpp"
#include "logger.hpp"
#include "platform/platform.hpp"
#include "platform/cache.hpp"

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <fstream>
#include <sstream>
#include <vector>

using namespace Diligent;
namespace fs = std::filesystem;

namespace render {

namespace {

constexpr const char *kEngineCacheVersion = "SimMaster-Diligent-PSO-v4";

using sm::Sha256;

std::string deviceBackendTag(IRenderDevice *dev) {
    if (!dev) return "unknown";
    switch (dev->GetDeviceInfo().Type) {
    case RENDER_DEVICE_TYPE_D3D12: return "d3d12";
    case RENDER_DEVICE_TYPE_VULKAN: return "vulkan";
    case RENDER_DEVICE_TYPE_METAL: return "metal";
    default: return "other";
    }
}

std::string sanitizeKey(const std::string &key) {
    std::string out;
    out.reserve(key.size());
    for (unsigned char c : key) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-')
            out.push_back(static_cast<char>(c));
        else
            out.push_back('_');
    }
    return out.empty() ? "shader" : out;
}

bool readBinaryFile(const fs::path &path, std::vector<uint8_t> &out) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in) return false;
    const auto sz = in.tellg();
    if (sz <= 0 || sz > 64 * 1024 * 1024) return false;
    out.resize(static_cast<size_t>(sz));
    in.seekg(0, std::ios::beg);
    return static_cast<bool>(in.read(reinterpret_cast<char *>(out.data()), sz));
}

} // namespace

std::string ShaderPsoCache::sha256Hex(const void *data, size_t size) {
    Sha256 ctx;
    if (data && size > 0) ctx.update(data, size);
    return ctx.finalHex();
}

std::string ShaderPsoCache::sha256Hex(const std::string &text) {
    return sha256Hex(text.data(), text.size());
}

ShaderPsoCache::ShaderPsoCache(IRenderDevice *device,
                               const fs::path &cacheRoot,
                               const std::string &shaderSourceDigest)
    : cacheRoot_(cacheRoot),
      shadersDir_(cacheRoot / "shaders"),
      manifestPath_(cacheRoot / "manifest.json"),
      backendTag_(deviceBackendTag(device)),
      engineVersion_(kEngineCacheVersion),
      sourceDigest_(shaderSourceDigest),
      manifestEntryKey_("shaders/" + backendTag_) {
    if (!device || cacheRoot_.empty()) return;

    const auto &ad = device->GetAdapterInfo();
    std::ostringstream fp;
    fp << backendTag_ << "|v=" << static_cast<int>(ad.Vendor)
       << "|dev=" << ad.DeviceId
       << "|type=" << static_cast<int>(ad.Type)
       << "|driver=" << platform::driverVersion(device) << "|desc=" << ad.Description;
    hwFingerprint_ = fp.str();
    psoCachePath_ = shadersDir_ / ("pso_" + backendTag_ + ".bin");

    std::error_code ec;
    fs::create_directories(shadersDir_, ec);
    if (ec) {
        logMsg(LogLevel::Warn, "ShaderPsoCache disabled: cannot create ", shadersDir_.u8string());
        return;
    }
    enabled_ = true;

    warmManifest_ = loadManifest();
    if (!warmManifest_) {
        checksums_.clear();
        psoBytes_.clear();
    }
    createNativeCache(device);
    if (!psoCache_ && !psoBytes_.empty()) retryCold(device);
    logMsg(LogLevel::Info, "ShaderPsoCache initialized (mode=", warmManifest_ ? "warm" : "cold",
           ", backend=", backendTag_, ", hardware=", hwFingerprint_, ", psoBlobBytes=", psoBytes_.size(), ")");
}

void ShaderPsoCache::createNativeCache(IRenderDevice *device) {
    PipelineStateCacheCreateInfo pci{};
    pci.Desc.Name = "Render Native PSO Cache";
    pci.Desc.Mode = PSO_CACHE_MODE_LOAD_STORE;
    pci.Desc.Flags = PSO_CACHE_FLAG_NONE;
    if (!psoBytes_.empty()) {
        pci.pCacheData = psoBytes_.data();
        pci.CacheDataSize = static_cast<Uint32>(psoBytes_.size());
    }
    device->CreatePipelineStateCache(pci, &psoCache_);
}

bool ShaderPsoCache::retryCold(IRenderDevice *device) {
    if (!warmManifest_) return false;
    logMsg(LogLevel::Warn, "Rejected warm shader/PSO cache; retrying cold");
    warmManifest_ = false;
    psoCache_.Release();
    psoBytes_.clear();
    checksums_.clear();
    createNativeCache(device);
    return true;
}

std::string ShaderPsoCache::bytecodeExt(const ShaderCreateInfo &ci) const {
    if (backendTag_ == "vulkan") return ".spv";
    if (backendTag_ == "metal") return ".air";
    if (backendTag_ == "d3d12") {
        return (ci.ShaderCompiler == SHADER_COMPILER_DXC || ci.HLSLVersion.Major >= 6) ? ".dxil" : ".dxbc";
    }
    return ".bin";
}

bool ShaderPsoCache::loadManifest() {
    platform::ManifestLock guard(cacheRoot_);
    if (!guard) return false;
    std::error_code ec;
    if (!fs::is_regular_file(manifestPath_, ec)) return false;
    try {
        std::ifstream in(manifestPath_, std::ios::binary);
        if (!in) return false;
        std::ostringstream ss;
        ss << in.rdbuf();
        const auto root = json::parse(ss.str());
        if (!root.isObject()) return false;
        const auto *entries = root.find("entries");
        if (!entries || !entries->isObject()) return false;
        const auto *entry = entries->find(manifestEntryKey_);
        if (!entry || !entry->isObject()) return false;
        const auto *sha = entry->find("sourceSha256");
        const auto *eng = entry->find("engineVersion");
        const auto *hw = entry->find("hardwareFingerprint");
        const auto *blobs = entry->find("blobs");
        if (!sha || !eng || !hw || !blobs || blobs->asObject().empty() ||
            sha->asString() != sourceDigest_ || eng->asString() != engineVersion_ ||
            hw->asString() != hwFingerprint_) return false;
        for (const auto &[file, digest] : blobs->asObject()) {
            if (fs::path(file).filename() != file || digest.asString().size() != 64) return false;
            checksums_[file] = digest.asString();
        }
        if (checksums_.count(psoCachePath_.filename().u8string()) && !loadChecked(psoCachePath_, psoBytes_)) {
            logMsg(LogLevel::Warn, "Invalid PSO cache data; rebuilding cold");
            return false;
        }
        return true;
    } catch (...) {
        return false;
    }
}

bool ShaderPsoCache::loadChecked(const fs::path &path, std::vector<uint8_t> &bytes) const {
    const auto it = checksums_.find(path.filename().u8string());
    return it != checksums_.end() && readBinaryFile(path, bytes) && sha256Hex(bytes.data(), bytes.size()) == it->second;
}

bool ShaderPsoCache::createOrLoadShader(IRenderDevice *device,
                                        const ShaderCreateInfo &sourceCreateInfo,
                                        const std::string &cacheKey,
                                        RefCntAutoPtr<IShader> &outShader) {
    outShader.Release();
    if (!device) return false;

    std::string perShaderHash;
    fs::path blobPath;
    if (enabled_) {
        std::ostringstream keyMaterial;
        keyMaterial << backendTag_ << '|' << cacheKey << '|'
                    << static_cast<int>(sourceCreateInfo.Desc.ShaderType) << '|'
                    << (sourceCreateInfo.EntryPoint ? sourceCreateInfo.EntryPoint : "") << '|'
                    << static_cast<int>(sourceCreateInfo.ShaderCompiler) << '|'
                    << static_cast<int>(sourceCreateInfo.HLSLVersion.Major) << '.'
                    << static_cast<int>(sourceCreateInfo.HLSLVersion.Minor) << '|'
                    << (sourceCreateInfo.Desc.UseCombinedTextureSamplers ? 1 : 0) << '|'
                    << (sourceCreateInfo.Source ? sourceCreateInfo.Source : "");
        perShaderHash = sha256Hex(keyMaterial.str()).substr(0, 16);
        blobPath = shadersDir_ / (sanitizeKey(cacheKey) + "_" + perShaderHash + bytecodeExt(sourceCreateInfo));

        if (warmManifest_ && checksums_.count(blobPath.filename().u8string())) {
            std::vector<uint8_t> bytes;
            if (loadChecked(blobPath, bytes)) {
                ShaderCreateInfo bcCi = sourceCreateInfo;
                bcCi.CompileFlags = SHADER_COMPILE_FLAG_NONE;
                bcCi.Source = nullptr;
                bcCi.SourceLength = 0;
                bcCi.FilePath = nullptr;
                bcCi.ByteCode = bytes.data();
                bcCi.ByteCodeSize = bytes.size();
                device->CreateShader(bcCi, &outShader);
                if (outShader && outShader->GetStatus(true) == SHADER_STATUS_READY) {
                    ++shaderHits_;
                    return true;
                }
                outShader.Release();
            }
            retryCold(device);
        }
    }

    device->CreateShader(sourceCreateInfo, &outShader);
    if (!outShader) return false;
    ++shaderMisses_;

    // Do not read bytecode here: cold shaders can still be compiling on the worker pool.
    if (enabled_) pendingShaders_[blobPath.filename().u8string()] = outShader;
    return true;
}

void ShaderPsoCache::updateManifest() const {
    json::Value root = json::Object{};
    std::error_code ec;
    if (fs::is_regular_file(manifestPath_, ec)) {
        try {
            std::ifstream in(manifestPath_, std::ios::binary);
            if (!in) return;
            {
                std::ostringstream ss;
                ss << in.rdbuf();
                if (in.bad()) return;
                auto parsed = json::parse(ss.str());
                if (parsed.isObject()) root = std::move(parsed);
            }
        } catch (...) {
            root = json::Object{};
        }
    }

    root["schemaVersion"] = 1;
    auto &entries = root["entries"].asObjectMut();
    json::Object entry;
    json::Object blobs;
    for (const auto &[file, digest] : checksums_) blobs[file] = digest;
    entry["blobs"] = std::move(blobs);
    entry["category"] = "shaders";
    entry["relativePath"] = "shaders/";
    entry["sourceSha256"] = sourceDigest_;
    entry["engineVersion"] = engineVersion_;
    entry["hardwareFingerprint"] = hwFingerprint_;
    entry["updatedEpochSec"] = std::to_string(std::time(nullptr));
    entries[manifestEntryKey_] = json::Value(std::move(entry));

    const std::string text = json::stringifyPretty(root) + "\n";
    platform::writeBinaryFileAtomic(manifestPath_, text.data(), text.size());
}

void ShaderPsoCache::commitRenderedFrame() {
    if (!enabled_ || (!psoDirty_ && pendingShaders_.empty())) return;
    // Driver serialization may wait on the GPU. Keep it outside the cross-process lock.
    RefCntAutoPtr<IDataBlob> blob;
    if (psoCache_ && psoDirty_) psoCache_->GetData(&blob);
    platform::ManifestLock guard(cacheRoot_);
    if (!guard) return;
    // The manifest is the commit record. Until a frame succeeds all new bytecode lives in memory.
    // Keep shaders still compiling on the async pool pending for the next commit.
    for (auto it = pendingShaders_.begin(); it != pendingShaders_.end();) {
        const auto status = it->second->GetStatus(false);
        if (status == SHADER_STATUS_COMPILING) {
            ++it;
            continue;
        }
        if (status == SHADER_STATUS_READY) {
            const void *bytes = nullptr;
            Uint64 size = 0;
            it->second->GetBytecode(&bytes, size);
            if (bytes && size && platform::writeBinaryFileAtomic(shadersDir_ / it->first, bytes, size))
                checksums_[it->first] = sha256Hex(bytes, size);
        }
        it = pendingShaders_.erase(it);
    }
    if (blob && platform::writeBinaryFileAtomic(psoCachePath_, blob->GetConstDataPtr(), blob->GetSize()))
        checksums_[psoCachePath_.filename().u8string()] = sha256Hex(blob->GetConstDataPtr(), blob->GetSize());
    psoDirty_ = false;
    if (!checksums_.empty()) updateManifest();
}

} // namespace render
