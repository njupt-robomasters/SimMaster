#include "rpc.hpp"
#include "transport.hpp"
#include "video/stream.hpp"
#include "platform/host.hpp"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include <atomic>
#include <chrono>
#include <cstring>
#include <iostream>
#include <random>
#include <stdexcept>
#include <thread>
#include <vector>

namespace render::video {
std::unique_ptr<Encoder> open(const Config &) {
    throw std::runtime_error("Hardware encoder disabled in unit test");
}
} // namespace render::video

namespace {
void check(bool ok, const char *msg) {
    if (!ok) throw std::runtime_error(msg);
}

#ifdef _WIN32
using SockFd = SOCKET;
constexpr SockFd kInvalidSock = INVALID_SOCKET;
void closeSock(SockFd s) { if (s != kInvalidSock) closesocket(s); }
#else
using SockFd = int;
constexpr SockFd kInvalidSock = -1;
void closeSock(SockFd s) { if (s != kInvalidSock) ::close(s); }
#endif

bool readAllSock(SockFd s, void *dst, size_t n) {
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    while (got < n) {
        const auto r = recv(s, p + got, static_cast<int>(n - got), 0);
        if (r <= 0) return false;
        got += static_cast<size_t>(r);
    }
    return true;
}

struct LoopbackServer {
    SockFd listenFd = kInvalidSock;
    uint16_t port = 0;

    LoopbackServer() {
#ifdef _WIN32
        WSADATA wsa{};
        WSAStartup(MAKEWORD(2, 2), &wsa);
#endif
        listenFd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        check(listenFd != kInvalidSock, "server socket failed");
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        check(bind(listenFd, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) == 0, "server bind failed");
        check(listen(listenFd, 2) == 0, "server listen failed");
#ifdef _WIN32
        int len = sizeof(addr);
#else
        socklen_t len = sizeof(addr);
#endif
        check(getsockname(listenFd, reinterpret_cast<sockaddr *>(&addr), &len) == 0, "getsockname failed");
        port = ntohs(addr.sin_port);
    }
    ~LoopbackServer() {
        closeSock(listenFd);
#ifdef _WIN32
        WSACleanup();
#endif
    }
    SockFd acceptOne() {
        return accept(listenFd, nullptr, nullptr);
    }
};

struct FramePacket {
    bool binary = false;
    std::vector<uint8_t> body;
};

bool readFramed(SockFd s, FramePacket &out) {
    uint8_t lenBuf[4]{};
    if (!readAllSock(s, lenBuf, 4)) return false;
    const uint32_t tag = uint32_t(lenBuf[0]) | (uint32_t(lenBuf[1]) << 8) |
                         (uint32_t(lenBuf[2]) << 16) | (uint32_t(lenBuf[3]) << 24);
    out.binary = (tag >> 31) != 0;
    const uint32_t len = tag & 0x7fffffffu;
    out.body.resize(len);
    return len == 0 || readAllSock(s, out.body.data(), len);
}

// 1. SMFB v2 seqlock stress test (validates seq_cst writeBeginSeq fence + zero torn reads).
void testShmConcurrency() {
    std::random_device rd;
    const std::string name = "simmaster_test_fb_" + std::to_string(rd());
    constexpr uint32_t kW = 64, kH = 32;
    render::platform::SharedFramebuffer fb;
    check(fb.create(name, kW, kH), "SharedFramebuffer create failed");

#ifdef _WIN32
    std::wstring wname(name.begin(), name.end());
    HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wname.c_str());
    check(hMap != nullptr, "OpenFileMappingW failed");
    const size_t totalBytes = sizeof(render::platform::SharedFrameHeader) + size_t(fb.slotBytes()) * 2;
    const void *view = MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, totalBytes);
    check(view != nullptr, "MapViewOfFile failed");
#else
    const std::string shmName = "/" + name;
    int fd = shm_open(shmName.c_str(), O_RDONLY, 0);
    check(fd >= 0, "shm_open reader failed");
    const size_t totalBytes = sizeof(render::platform::SharedFrameHeader) + size_t(fb.slotBytes()) * 2;
    const void *view = mmap(nullptr, totalBytes, PROT_READ, MAP_SHARED, fd, 0);
    ::close(fd);
    check(view != MAP_FAILED, "mmap reader failed");
#endif

    const auto *hdr = static_cast<const render::platform::SharedFrameHeader *>(view);
    const auto *slots = static_cast<const uint8_t *>(view) + sizeof(render::platform::SharedFrameHeader);
    const uint32_t slotBytes = hdr->slotBytes;
    const uint32_t imgBytes = kW * kH * 4;

    std::atomic<bool> readerReady{false};
    std::atomic<bool> done{false};
    std::atomic<int> torn{0};
    std::atomic<int> verified{0};

    std::thread reader([&] {
        std::vector<uint8_t> copy(imgBytes);
        readerReady.store(true, std::memory_order_release);
        while (!done.load(std::memory_order_acquire)) {
            const uint64_t seq1 = hdr->frameSeq.load(std::memory_order_acquire);
            if (seq1 == 0) {
                std::this_thread::yield();
                continue;
            }
            const uint32_t slot = hdr->activeSlot.load(std::memory_order_acquire) & 1u;
            std::memcpy(copy.data(), slots + size_t(slot) * slotBytes, imgBytes);
            std::atomic_thread_fence(std::memory_order_seq_cst);
            const uint32_t writeBegin = hdr->writeBeginSeq.load(std::memory_order_acquire);
            const uint64_t seq2 = hdr->frameSeq.load(std::memory_order_acquire);
            // Only validate snapshots not concurrently overwritten (SMFB v2 contract: writeBegin - seq1 < 2).
            if (seq1 == seq2 && uint32_t(writeBegin - uint32_t(seq1)) < 2u) {
                const uint8_t expected = static_cast<uint8_t>(seq1 & 0xFFu);
                for (uint8_t b : copy) {
                    if (b != expected) {
                        torn.fetch_add(1, std::memory_order_relaxed);
                        break;
                    }
                }
                verified.fetch_add(1, std::memory_order_relaxed);
            }
        }
    });

    while (!readerReady.load(std::memory_order_acquire)) std::this_thread::yield();
    std::vector<uint8_t> src(imgBytes);
    const auto startTime = std::chrono::steady_clock::now();
    for (uint64_t frame = 1; frame <= 20000; ++frame) {
        std::memset(src.data(), static_cast<int>(frame & 0xFFu), imgBytes);
        fb.publishFrame(src.data(), kW * 4, frame * 1000ull);
        if ((frame & 31u) == 0) std::this_thread::yield();
        if (frame >= 500 && verified.load(std::memory_order_relaxed) >= 100) break;
        if (std::chrono::steady_clock::now() - startTime > std::chrono::milliseconds(500)) break;
    }
    done.store(true, std::memory_order_release);
    reader.join();

#ifdef _WIN32
    UnmapViewOfFile(view);
    CloseHandle(hMap);
#else
    munmap(const_cast<void *>(view), totalBytes);
#endif
    fb.destroy();
    check(torn.load() == 0, "SMFB v2 torn frame detected");
    check(verified.load() > 0, "SMFB v2 reader verified zero frames");
}

// 2. Async RpcChannel framing (writeAllV), latest-frame overwrite, and VideoStream mock encoder tests.
class MockEncoder final : public render::video::Encoder {
  public:
    std::atomic<int> calls{0};
    std::atomic<int> forcedKeys{0};
    bool dropNext = false;
    bool failNext = false;

    const char *name() const override { return "MockEncoder"; }
    void encode(const uint8_t *, render::video::AccessUnit &unit, bool forceKey) override {
        const int n = ++calls;
        if (forceKey) ++forcedKeys;
        if (failNext) throw std::runtime_error("Simulated encoder fault");
        if (dropNext) {
            dropNext = false;
            unit.bytes.clear();
            unit.key = false;
            return;
        }
        unit.key = forceKey || n == 1;
        unit.bytes = {0, 0, 0, 1, uint8_t(unit.key ? 0x65 : 0x41), uint8_t(n & 0xFF)};
    }
};

void testRpcAndVideoStream() {
    LoopbackServer server;
    std::vector<FramePacket> received;
    std::atomic<bool> serverReady{false};
    std::thread srv([&] {
        SockFd client = server.acceptOne();
        check(client != kInvalidSock, "accept failed");
        char token[8]{};
        check(readAllSock(client, token, 8), "token read failed");
        check(std::memcmp(token, "01234567", 8) == 0, "token mismatch");
        serverReady.store(true, std::memory_order_release);
        FramePacket pkt;
        while (readFramed(client, pkt)) {
            received.push_back(std::move(pkt));
        }
        closeSock(client);
    });

    render::RpcChannel rpc;
    check(rpc.connect(server.port, "01234567", 2000), "RpcChannel connect failed");
    while (!serverReady.load(std::memory_order_acquire)) std::this_thread::sleep_for(std::chrono::milliseconds(1));

    // Control notification + latest-frame binary overwrite.
    check(rpc.sendNotification("ping", render::json::Object{{"ok", true}}), "sendNotification failed");
    const uint32_t hdr[2] = {0x534d4642u, 2u};
    const uint8_t payload[16]{1, 2, 3, 4};
    check(rpc.sendBinaryLatest(hdr, sizeof(hdr), payload, sizeof(payload)), "sendBinaryLatest failed");

    // VideoStream with mock encoder: normal frame, invalidate() -> forceKey, non-fatal drop -> forceKey, then error -> videoFallback.
    MockEncoder *rawMock = nullptr;
    auto stream = render::video::makeStream(
        rpc, {64, 64, 60, "mock", "avc1.640034"}, 9,
        [&](const render::video::Config &) {
            auto m = std::make_unique<MockEncoder>();
            rawMock = m.get();
            return m;
        });
    check(stream != nullptr && rawMock != nullptr, "VideoStream mock creation failed");
    std::vector<uint8_t> bgra(64 * 64 * 4, 0x7F);

    // Frame 1 (initial IDR).
    stream->publish(bgra.data(), 64 * 4, 101);
    for (int i = 0; i < 200 && rawMock->calls.load() < 1; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    stream->poll();
    check(rawMock->forcedKeys.load() == 1, "Initial frame did not request keyframe");

    // Invalidate must force keyframe on the next frame.
    stream->invalidate();
    stream->publish(bgra.data(), 64 * 4, 102);
    for (int i = 0; i < 200 && rawMock->calls.load() < 2; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    stream->poll();
    check(rawMock->forcedKeys.load() == 2, "invalidate() did not force IDR on next frame");

    // Non-fatal single-frame drop must not fault and must force IDR on the following frame.
    rawMock->dropNext = true;
    stream->publish(bgra.data(), 64 * 4, 103);
    for (int i = 0; i < 200 && rawMock->calls.load() < 3; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    stream->poll();

    stream->publish(bgra.data(), 64 * 4, 104);
    for (int i = 0; i < 200 && rawMock->calls.load() < 4; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    stream->poll();
    check(rawMock->forcedKeys.load() == 3, "Non-fatal drop did not force IDR recovery");

    // Fatal encoder error must emit render.videoFallback.
    rawMock->failNext = true;
    stream->publish(bgra.data(), 64 * 4, 105);
    for (int i = 0; i < 200 && rawMock->calls.load() < 5; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::this_thread::sleep_for(std::chrono::milliseconds(15));
    stream->poll();

    stream.reset();
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    rpc.disconnect(true);
    srv.join();

    bool sawPing = false, sawFallback = false;
    int videoUnits = 0;
    for (const auto &p : received) {
        if (!p.binary) {
            const std::string text(p.body.begin(), p.body.end());
            const auto doc = render::json::parse(text);
            const auto *method = doc.find("method");
            if (method && method->asString() == "ping") sawPing = true;
            if (method && method->asString() == "render.videoFallback") sawFallback = true;
        } else if (p.body.size() >= 32) {
            uint32_t magic = 0;
            std::memcpy(&magic, p.body.data(), 4);
            if (magic == 0x534d5643u) ++videoUnits;
        }
    }
    check(sawPing, "Missing ping notification on wire");
    check(sawFallback, "Missing render.videoFallback notification on encoder fault");
    check(videoUnits >= 2, "Expected at least 2 encoded video access units on wire");
}
} // namespace

int main() try {
    testShmConcurrency();
    testRpcAndVideoStream();
    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
