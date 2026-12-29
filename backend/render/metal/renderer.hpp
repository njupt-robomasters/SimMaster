#pragma once
#include "host.hpp"
namespace render::metal {
std::unique_ptr<IHostedRenderer> createRenderer();
} // namespace render::metal
