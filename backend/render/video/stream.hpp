#pragma once
#include "transport.hpp"
#include "encoder.hpp"
#include <functional>

namespace render::video {
using EncoderFactory = std::function<std::unique_ptr<Encoder>(const Config &)>;
std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &config, uint32_t surfaceSeq);
std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &config, uint32_t surfaceSeq,
                                            EncoderFactory factory);
} // namespace render::video
