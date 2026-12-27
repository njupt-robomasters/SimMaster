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

constexpr const char *kEngineCacheVersion = "Render-3.4-Diligent-PSO-v3";

// Self-contained RFC 6234 SHA-256 (zero external/OS dependencies, cross-platform).
struct Sha256 {
    uint32_t h[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
    };
    uint8_t block[64]{};
    size_t blockLen = 0;
    uint64_t totalBits = 0;

    static inline uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32u - n)); }

    void compress(const uint8_t b[64]) {
        static constexpr uint32_t k[64] = {
            0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
            0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
            0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
            0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
            0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
            0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
            0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
            0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
        };
        uint32_t w[64];
        for (int i = 0; i < 16; ++i) {
            w[i] = (uint32_t(b[i * 4]) << 24) | (uint32_t(b[i * 4 + 1]) << 16) |
                   (uint32_t(b[i * 4 + 2]) << 8) | uint32_t(b[i * 4 + 3]);
        }
        for (int i = 16; i < 64; ++i) {
            const uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
            const uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint32_t a = h[0], b0 = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
        for (int i = 0; i < 64; ++i) {
            const uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const uint32_t ch = (e & f) ^ ((~e) & g);
            const uint32_t t1 = hh + S1 + ch + k[i] + w[i];
            const uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const uint32_t maj = (a & b0) ^ (a & c) ^ (b0 & c);
            const uint32_t t2 = S0 + maj;
            hh = g; g = f; f = e; e = d + t1; d = c; c = b0; b0 = a; a = t1 + t2;
        }
        h[0] += a; h[1] += b0; h[2] += c; h[3] += d;
        h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }

    void update(const void *data, size_t len) {
        const auto *p = static_cast<const uint8_t *>(data);
        totalBits += uint64_t(len) * 8ull;
        while (len > 0) {
            const size_t take = std::min(len, 64 - blockLen);
            std::memcpy(block + blockLen, p, take);
            blockLen += take;
            p += take;
            len -= take;
            if (blockLen == 64) {
                compress(block);
                blockLen = 0;
            }
        }
    }

    std::string finalHex() {
        block[blockLen++] = 0x80u;
        if (blockLen > 56) {
            while (blockLen < 64) block[blockLen++] = 0;
            compress(block);
            blockLen = 0;
        }
        while (blockLen < 56) block[blockLen++] = 0;
        for (int i = 7; i >= 0; --i) block[blockLen++] = static_cast<uint8_t>((totalBits >> (i * 8)) & 0xFFu);
        compress(block);
        static constexpr char hex[] = "0123456789abcdef";
        std::string out;
        out.reserve(64);
        for (int i = 0; i < 8; ++i) {
            for (int shift = 28; shift >= 0; shift -= 4) out.push_back(hex[(h[i] >> shift) & 0xFu]);
        }
        return out;
    }
};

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
    for (const auto &[file, shader] : pendingShaders_) {
        if (shader->GetStatus(false) != SHADER_STATUS_READY) continue;
        const void *bytes = nullptr;
        Uint64 size = 0;
        shader->GetBytecode(&bytes, size);
        if (bytes && size && platform::writeBinaryFileAtomic(shadersDir_ / file, bytes, size))
            checksums_[file] = sha256Hex(bytes, size);
    }
    pendingShaders_.clear();
    if (blob && platform::writeBinaryFileAtomic(psoCachePath_, blob->GetConstDataPtr(), blob->GetSize()))
        checksums_[psoCachePath_.filename().u8string()] = sha256Hex(blob->GetConstDataPtr(), blob->GetSize());
    psoDirty_ = false;
    if (!checksums_.empty()) updateManifest();
}

} // namespace render
