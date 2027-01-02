#include "host.hpp"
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
    hdr->flags.store(3u, std::memory_order_release);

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

void SharedFramebuffer::publishFrame(const uint8_t *srcData, uint32_t srcRowStride, uint64_t timestampNs) {
    if (!header_ || !slotsBase_ || !srcData || srcRowStride < stride_) return;
    const uint32_t cur = header_->activeSlot.load(std::memory_order_relaxed) & 1u;
    const uint32_t next = 1u - cur;
    uint8_t *dst = slotsBase_ + static_cast<size_t>(next) * slotBytes_;
    // A reader of K can finish during K+1, but must see K+2 before any reuse of K's slot.
    // Explicit seq_cst fence guarantees writeBeginSeq is globally visible before any pixel store on ARM64.
    const auto nextSeq = header_->frameSeq.load(std::memory_order_relaxed) + 1;
    header_->writeBeginSeq.store(static_cast<uint32_t>(nextSeq), std::memory_order_relaxed);
    std::atomic_thread_fence(std::memory_order_seq_cst);
    if (srcRowStride == stride_) {
        std::memcpy(dst, srcData, static_cast<size_t>(stride_) * height_);
    } else {
        for (uint32_t y = 0; y < height_; ++y)
            std::memcpy(dst + static_cast<size_t>(y) * stride_, srcData + static_cast<size_t>(y) * srcRowStride, stride_);
    }
    (next ? header_->timestamp1 : header_->timestamp0).store(timestampNs, std::memory_order_relaxed);
    header_->activeSlot.store(next, std::memory_order_release);
    header_->frameSeq.fetch_add(1, std::memory_order_release);
}

StdinEofWatcher::StdinEofWatcher() = default;
StdinEofWatcher::~StdinEofWatcher() { alive_->store(false, std::memory_order_release); }

void StdinEofWatcher::beginShutdown() {
    shuttingDown_->store(true, std::memory_order_release);
}

void StdinEofWatcher::start() {
    if (started_) return;
    started_ = true;
    auto eofFlag = eof_;
    auto aliveFlag = alive_;
    auto shutdownFlag = shuttingDown_;
    std::thread([eofFlag, aliveFlag, shutdownFlag]() {
        waitForEof();
        if (!aliveFlag->load(std::memory_order_acquire)) return;
        logMsg(LogLevel::Info, "Received parent stdin EOF; shutting down Render");
        eofFlag->store(true, std::memory_order_release);
        const auto start = std::chrono::steady_clock::now();
        for (;;) {
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
            if (!aliveFlag->load(std::memory_order_acquire)) return;
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - start).count();
            const int64_t graceMs = shutdownFlag->load(std::memory_order_acquire) ? 2500 : 600;
            if (elapsed >= graceMs) break;
        }
        if (aliveFlag->load(std::memory_order_acquire)) {
            cleanupSharedFramebuffersOnExit();
            std::_Exit(0);
        }
    }).detach();
}

} // namespace render::platform
