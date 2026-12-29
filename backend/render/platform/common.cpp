#include "platform.hpp"
#include "logger.hpp"

#include <cstdlib>
#include <cstring>
#include <new>
#include <thread>

namespace render::platform {

static_assert(std::atomic<uint64_t>::is_always_lock_free && std::atomic<uint32_t>::is_always_lock_free);

SharedFramebuffer::~SharedFramebuffer() { destroy(); }

bool SharedFramebuffer::create(const std::string &name, uint32_t width, uint32_t height) {
    destroy();
    if (name.empty() || width == 0 || height == 0) return false;
    const uint64_t rawSlot = static_cast<uint64_t>(width) * 4u * height;
    if (width > UINT32_MAX / 4u || rawSlot > INT32_MAX - 63u) return false;
    const uint32_t stride = width * 4u;
    const uint32_t slotBytes = (static_cast<uint32_t>(rawSlot) + 63u) & ~63u;
    const size_t totalBytes = sizeof(SharedFrameHeader) + static_cast<size_t>(slotBytes) * 2u;
    void *view = map(name, totalBytes);
    if (!view) return false;

    auto *hdr = new (view) SharedFrameHeader{};
    hdr->magic = 0x534D4642u;
    hdr->version = 2u;
    hdr->width = width;
    hdr->height = height;
    hdr->stride = stride;
    hdr->format = 1u;
    hdr->slotBytes = slotBytes;
    hdr->writeBeginSeq.store(0, std::memory_order_relaxed);
    hdr->frameSeq.store(0, std::memory_order_relaxed);
    hdr->activeSlot.store(0, std::memory_order_relaxed);
    hdr->flags.store(1u, std::memory_order_release);

    name_ = name;
    width_ = width;
    height_ = height;
    stride_ = stride;
    slotBytes_ = slotBytes;
    totalBytes_ = totalBytes;
    header_ = hdr;
    slotsBase_ = reinterpret_cast<uint8_t *>(view) + sizeof(SharedFrameHeader);
    return true;
}

void SharedFramebuffer::destroy() {
    if (header_) {
        header_->~SharedFrameHeader();
        unmap();
        header_ = nullptr;
        slotsBase_ = nullptr;
        osHandle_ = nullptr;
    }
    name_.clear();
    width_ = height_ = stride_ = slotBytes_ = 0;
    totalBytes_ = 0;
}

void SharedFramebuffer::swap(SharedFramebuffer &other) noexcept {
    using std::swap;
    swap(name_, other.name_);
    swap(width_, other.width_);
    swap(height_, other.height_);
    swap(stride_, other.stride_);
    swap(slotBytes_, other.slotBytes_);
    swap(totalBytes_, other.totalBytes_);
    swap(header_, other.header_);
    swap(slotsBase_, other.slotsBase_);
    swap(osHandle_, other.osHandle_);
}

void SharedFramebuffer::publishFrame(const uint8_t *srcData, uint32_t srcRowStride, bool srcIsRgba, uint64_t timestampNs) {
    if (!header_ || !slotsBase_ || !srcData || srcRowStride < stride_) return;
    const uint32_t cur = header_->activeSlot.load(std::memory_order_relaxed) & 1u;
    const uint32_t next = 1u - cur;
    uint8_t *dst = slotsBase_ + static_cast<size_t>(next) * slotBytes_;
    // A reader of K can finish during K+1, but must see K+2 before any reuse of K's slot.
    const auto nextSeq = header_->frameSeq.load(std::memory_order_relaxed) + 1;
    header_->writeBeginSeq.exchange(static_cast<uint32_t>(nextSeq), std::memory_order_acq_rel);
    if (!srcIsRgba && srcRowStride == stride_) {
        std::memcpy(dst, srcData, static_cast<size_t>(stride_) * height_);
    } else if (!srcIsRgba) {
        for (uint32_t y = 0; y < height_; ++y)
            std::memcpy(dst + static_cast<size_t>(y) * stride_, srcData + static_cast<size_t>(y) * srcRowStride, stride_);
    } else {
        for (uint32_t y = 0; y < height_; ++y) {
            const uint8_t *s = srcData + static_cast<size_t>(y) * srcRowStride;
            uint8_t *d = dst + static_cast<size_t>(y) * stride_;
            for (uint32_t x = 0; x < width_; ++x) {
                d[x * 4 + 0] = s[x * 4 + 2];
                d[x * 4 + 1] = s[x * 4 + 1];
                d[x * 4 + 2] = s[x * 4 + 0];
                d[x * 4 + 3] = 255;
            }
        }
    }
    (next ? header_->timestamp1 : header_->timestamp0).store(timestampNs, std::memory_order_relaxed);
    header_->activeSlot.store(next, std::memory_order_release);
    header_->frameSeq.fetch_add(1, std::memory_order_release);
}

StdinEofWatcher::StdinEofWatcher() = default;
StdinEofWatcher::~StdinEofWatcher() { alive_->store(false, std::memory_order_release); }

void StdinEofWatcher::start() {
    if (started_) return;
    started_ = true;
    auto eofFlag = eof_;
    auto aliveFlag = alive_;
    std::thread([eofFlag, aliveFlag]() {
        waitForEof();
        if (!aliveFlag->load(std::memory_order_acquire)) return;
        logMsg(LogLevel::Info, "Received parent stdin EOF; shutting down Render");
        eofFlag->store(true, std::memory_order_release);
        std::this_thread::sleep_for(std::chrono::milliseconds(400));
        if (aliveFlag->load(std::memory_order_acquire)) {
            cleanupSharedFramebuffersOnExit();
            std::_Exit(0);
        }
    }).detach();
}

} // namespace render::platform
