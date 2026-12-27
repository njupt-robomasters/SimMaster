#pragma once
#include "Common/interface/RefCntAutoPtr.hpp"
#include "Graphics/GraphicsEngine/interface/PipelineStateCache.h"
#include "Graphics/GraphicsEngine/interface/RenderDevice.h"
#include "Graphics/GraphicsEngine/interface/Shader.h"

#include <cstdint>
#include <filesystem>
#include <string>
#include <map>
#include <vector>

namespace render {

class ShaderPsoCache {
  public:
    ShaderPsoCache(Diligent::IRenderDevice *device,
                   const std::filesystem::path &cacheRoot,
                   const std::string &shaderSourceDigest);

    bool isEnabled() const { return enabled_; }
    bool isWarmManifest() const { return warmManifest_; }
    bool isCold() const { return !enabled_ || !warmManifest_ || shaderMisses_ > 0; }
    const std::string &backendTag() const { return backendTag_; }
    const std::string &hardwareFingerprint() const { return hwFingerprint_; }
    const std::filesystem::path &shadersDir() const { return shadersDir_; }
    const std::filesystem::path &manifestPath() const { return manifestPath_; }

    Diligent::IPipelineStateCache *psoCache() const { return psoCache_.RawPtr(); }

    bool createOrLoadShader(Diligent::IRenderDevice *device,
                            const Diligent::ShaderCreateInfo &sourceCreateInfo,
                            const std::string &cacheKey,
                            Diligent::RefCntAutoPtr<Diligent::IShader> &outShader);

    void markPsoUpdated() { psoDirty_ = true; }
    void commitRenderedFrame();
    bool retryCold(Diligent::IRenderDevice *device);

    uint32_t shaderHits() const { return shaderHits_; }
    uint32_t shaderMisses() const { return shaderMisses_; }

    static std::string sha256Hex(const void *data, size_t size);
    static std::string sha256Hex(const std::string &text);

  private:
    std::filesystem::path cacheRoot_;
    std::filesystem::path shadersDir_;
    std::filesystem::path manifestPath_;
    std::filesystem::path psoCachePath_;
    std::string backendTag_;
    std::string engineVersion_;
    std::string sourceDigest_;
    std::string hwFingerprint_;
    std::string manifestEntryKey_;
    bool enabled_ = false;
    bool warmManifest_ = false;
    bool psoDirty_ = false;
    uint32_t shaderHits_ = 0;
    uint32_t shaderMisses_ = 0;
    Diligent::RefCntAutoPtr<Diligent::IPipelineStateCache> psoCache_;

    std::map<std::string, std::string> checksums_;
    std::map<std::string, Diligent::RefCntAutoPtr<Diligent::IShader>> pendingShaders_;
    std::vector<uint8_t> psoBytes_;
    bool loadManifest();
    void createNativeCache(Diligent::IRenderDevice *device);
    bool loadChecked(const std::filesystem::path &path, std::vector<uint8_t> &bytes) const;
    void updateManifest() const;
    std::string bytecodeExt(const Diligent::ShaderCreateInfo &ci) const;
};

} // namespace render
