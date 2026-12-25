/**
 * Optional C++17 N-API native shared memory framebuffer reader for SimRender.
 * Reads the exact 64-byte v2 `SharedFrameHeader` with atomic acquire/release
 * double-sequence verification to discard torn frames on Windows and Linux.
 *
 * At runtime, `desktop/src/shm-bridge.cjs` uses `koffi` for zero-compile execution;
 * this N-API addon provides an optional compiled fast-path when MSVC/gcc is present.
 */

#include <node_api.h>

#include <atomic>
#include <cstdint>
#include <cstring>
#include <string>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#elif defined(__linux__) || defined(__APPLE__)
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace {

constexpr uint32_t kShmMagic = 0x534D4642u;  // 'SMFB'
constexpr uint32_t kShmVersion = 2u;
constexpr uint32_t kShmFormatBgra8 = 1u;

struct SharedFrameHeader {
    uint32_t magic;
    uint32_t version;
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint32_t format;
    uint32_t slotBytes;
    uint32_t reserved0;
    std::atomic<uint64_t> frameSeq;
    std::atomic<uint32_t> activeSlot;
    std::atomic<uint32_t> flags;
    std::atomic<uint64_t> timestamp0;
    std::atomic<uint64_t> timestamp1;
};
static_assert(sizeof(SharedFrameHeader) == 64, "SharedFrameHeader must be 64 bytes");

struct MappingState {
#if defined(_WIN32)
    HANDLE handle = nullptr;
#endif
    void* base = nullptr;
    size_t totalBytes = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t stride = 0;
    uint32_t slotBytes = 0;
    uint64_t lastSeq = 0;
};

MappingState g_state;

void CloseMapping() {
    if (g_state.base) {
#if defined(_WIN32)
        UnmapViewOfFile(g_state.base);
#elif defined(__linux__) || defined(__APPLE__)
        munmap(g_state.base, g_state.totalBytes);
#endif
        g_state.base = nullptr;
    }
#if defined(_WIN32)
    if (g_state.handle) {
        CloseHandle(g_state.handle);
        g_state.handle = nullptr;
    }
#endif
    g_state.totalBytes = 0;
    g_state.width = g_state.height = g_state.stride = g_state.slotBytes = 0;
    g_state.lastSeq = 0;
}

#if defined(_WIN32)
std::wstring Utf8ToWide(const std::string& utf8) {
    if (utf8.empty()) return {};
    int count = MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), static_cast<int>(utf8.size()), nullptr, 0);
    if (count <= 0) return {};
    std::wstring out(static_cast<size_t>(count), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), static_cast<int>(utf8.size()), out.data(), count);
    return out;
}
#endif

napi_value OpenShm(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    napi_value result;
    if (argc < 4) {
        napi_get_boolean(env, false, &result);
        return result;
    }

    size_t nameLen = 0;
    napi_get_value_string_utf8(env, argv[0], nullptr, 0, &nameLen);
    std::string name(nameLen, '\0');
    napi_get_value_string_utf8(env, argv[0], name.data(), nameLen + 1, &nameLen);

    uint32_t expectedW = 0, expectedH = 0, expectedSlot = 0;
    napi_get_value_uint32(env, argv[1], &expectedW);
    napi_get_value_uint32(env, argv[2], &expectedH);
    napi_get_value_uint32(env, argv[3], &expectedSlot);

    CloseMapping();
    const size_t totalBytes = sizeof(SharedFrameHeader) + static_cast<size_t>(expectedSlot) * 2u;

#if defined(_WIN32)
    std::wstring wname = Utf8ToWide(name);
    HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wname.c_str());
    if (!hMap) {
        napi_get_boolean(env, false, &result);
        return result;
    }
    void* view = MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, totalBytes);
    if (!view) {
        CloseHandle(hMap);
        napi_get_boolean(env, false, &result);
        return result;
    }
    g_state.handle = hMap;
    g_state.base = view;
#elif defined(__linux__) || defined(__APPLE__)
    std::string posixName = (!name.empty() && name[0] == '/') ? name : ("/" + name);
    int fd = shm_open(posixName.c_str(), O_RDONLY, 0);
    if (fd < 0) {
        napi_get_boolean(env, false, &result);
        return result;
    }
    void* view = mmap(nullptr, totalBytes, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (view == MAP_FAILED) {
        napi_get_boolean(env, false, &result);
        return result;
    }
    g_state.base = view;
#endif

    g_state.totalBytes = totalBytes;
    const auto* hdr = reinterpret_cast<const SharedFrameHeader*>(g_state.base);
    if (hdr->magic != kShmMagic || hdr->version != kShmVersion || hdr->format != kShmFormatBgra8 ||
        hdr->width != expectedW || hdr->height != expectedH || hdr->stride < expectedW * 4u ||
        hdr->slotBytes != expectedSlot ||
        static_cast<uint64_t>(hdr->stride) * hdr->height > hdr->slotBytes) {
        CloseMapping();
        napi_get_boolean(env, false, &result);
        return result;
    }

    g_state.width = hdr->width;
    g_state.height = hdr->height;
    g_state.stride = hdr->stride;
    g_state.slotBytes = hdr->slotBytes;
    g_state.lastSeq = 0;

    napi_get_boolean(env, true, &result);
    return result;
}

napi_value ReadLatestFrame(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    napi_value nullVal;
    napi_get_null(env, &nullVal);
    if (!g_state.base || argc < 1) return nullVal;

    void* dstData = nullptr;
    size_t dstLen = 0;
    if (napi_get_buffer_info(env, argv[0], &dstData, &dstLen) != napi_ok) return nullVal;

    const size_t needed = static_cast<size_t>(g_state.width) * 4u * g_state.height;
    if (dstLen < needed) return nullVal;

    const auto* hdr = reinterpret_cast<const SharedFrameHeader*>(g_state.base);
    const auto* slotsBase = reinterpret_cast<const uint8_t*>(g_state.base) + sizeof(SharedFrameHeader);
    auto* dst = reinterpret_cast<uint8_t*>(dstData);

    for (int attempt = 0; attempt < 3; ++attempt) {
        const uint64_t seqBefore = hdr->frameSeq.load(std::memory_order_acquire);
        if (seqBefore == 0 || seqBefore == g_state.lastSeq) return nullVal;

        const uint32_t slot = hdr->activeSlot.load(std::memory_order_acquire) & 1u;
        const uint8_t* src = slotsBase + static_cast<size_t>(slot) * g_state.slotBytes;

        // Convert BGRA8 -> RGBA8 into destination buffer
        for (uint32_t y = 0; y < g_state.height; ++y) {
            const uint8_t* srow = src + static_cast<size_t>(y) * g_state.stride;
            uint8_t* drow = dst + static_cast<size_t>(y) * g_state.width * 4u;
            for (uint32_t x = 0; x < g_state.width; ++x) {
                drow[x * 4 + 0] = srow[x * 4 + 2];
                drow[x * 4 + 1] = srow[x * 4 + 1];
                drow[x * 4 + 2] = srow[x * 4 + 0];
                drow[x * 4 + 3] = srow[x * 4 + 3];
            }
        }

        std::atomic_thread_fence(std::memory_order_acquire);
        const uint64_t seqAfter = hdr->frameSeq.load(std::memory_order_acquire);
        if (seqAfter == seqBefore && (seqAfter & 1u) == slot) {
            g_state.lastSeq = seqAfter;
            const uint64_t ts = (slot ? hdr->timestamp1 : hdr->timestamp0).load(std::memory_order_relaxed);
            napi_value obj, vSeq, vTs, vW, vH;
            napi_create_object(env, &obj);
            napi_create_bigint_uint64(env, seqAfter, &vSeq);
            napi_create_bigint_uint64(env, ts, &vTs);
            napi_create_uint32(env, g_state.width, &vW);
            napi_create_uint32(env, g_state.height, &vH);
            napi_set_named_property(env, obj, "seq", vSeq);
            napi_set_named_property(env, obj, "timestampNs", vTs);
            napi_set_named_property(env, obj, "width", vW);
            napi_set_named_property(env, obj, "height", vH);
            return obj;
        }
    }

    return nullVal;
}

napi_value CloseShm(napi_env env, napi_callback_info /*info*/) {
    CloseMapping();
    napi_value ok;
    napi_get_undefined(env, &ok);
    return ok;
}

napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor props[] = {
        {"open", nullptr, OpenShm, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"readLatestFrame", nullptr, ReadLatestFrame, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"close", nullptr, CloseShm, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
    return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
