#pragma once
#include "transport.hpp"
#include "encoder.hpp"

namespace render::video {
std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &config, uint32_t surfaceSeq);
} // namespace render::video
