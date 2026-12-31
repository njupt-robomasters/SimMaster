#include "driver.hpp"
#include "nv12.hpp"
#include <va/va.h>
#include <va/va_drm.h>
#include <fcntl.h>
#include <unistd.h>
#include <filesystem>

namespace render::video {
namespace {
void check(VAStatus status, const char *stage) {
    if (status != VA_STATUS_SUCCESS)
        throw std::runtime_error(std::string("VA-API ") + stage + ": " + std::to_string(status));
}

struct Driver {
    Library va{"libva.so.2"}, drm{"libva-drm.so.2"};
    decltype(&vaGetDisplayDRM) display = drm.load<decltype(vaGetDisplayDRM)>("vaGetDisplayDRM");
#define VA_FUNCTION(name) decltype(&va##name) name = va.load<decltype(va##name)>("va" #name)
    VA_FUNCTION(Initialize);
    VA_FUNCTION(Terminate);
    VA_FUNCTION(CreateConfig);
    VA_FUNCTION(DestroyConfig);
    VA_FUNCTION(CreateContext);
    VA_FUNCTION(DestroyContext);
    VA_FUNCTION(CreateSurfaces);
    VA_FUNCTION(DestroySurfaces);
    VA_FUNCTION(DeriveImage);
    VA_FUNCTION(DestroyImage);
    VA_FUNCTION(CreateBuffer);
    VA_FUNCTION(DestroyBuffer);
    VA_FUNCTION(MapBuffer);
    VA_FUNCTION(UnmapBuffer);
    VA_FUNCTION(BeginPicture);
    VA_FUNCTION(RenderPicture);
    VA_FUNCTION(EndPicture);
    VA_FUNCTION(SyncSurface);
#undef VA_FUNCTION
};

class VaEncoder final : public Encoder {
    Driver api;
    Config cfg;
    int fd = -1;
    VADisplay display = nullptr;
    VAConfigID profile = VA_INVALID_ID;
    VAContextID context = VA_INVALID_ID;
    VASurfaceID surfaces[3]{VA_INVALID_SURFACE, VA_INVALID_SURFACE, VA_INVALID_SURFACE};
    VABufferID bitstream = VA_INVALID_ID;
    unsigned index = 0;
    VAPictureH264 reference{};
    VAEncSequenceParameterBufferH264 sequence{};
    void upload(const uint8_t *bgra) {
        VAImage img{};
        check(api.DeriveImage(display, surfaces[0], &img), "map surface");
        if (img.format.fourcc != VA_FOURCC_NV12 || img.num_planes < 2) {
            api.DestroyImage(display, img.image_id);
            throw std::runtime_error("NV12 surface unavailable");
        }
        void *data = nullptr;
        auto status = api.MapBuffer(display, img.buf, &data);
        if (status == VA_STATUS_SUCCESS) {
            auto *pixels = static_cast<uint8_t *>(data);
            nv12(bgra, cfg.width, cfg.height, pixels + img.offsets[0], img.pitches[0],
                 pixels + img.offsets[1], img.pitches[1]);
            status = api.UnmapBuffer(display, img.buf);
        }
        api.DestroyImage(display, img.image_id);
        check(status, "upload");
    }
    template<class T> void submit(VABufferType type, T &value) {
        VABufferID buffer;
        check(api.CreateBuffer(display, context, type, sizeof(T), 1, &value, &buffer), "parameters");
        auto result = api.RenderPicture(display, context, &buffer, 1);
        api.DestroyBuffer(display, buffer);
        check(result, "submit");
    }
    void read(AccessUnit &unit) {
        void *data = nullptr;
        check(api.MapBuffer(display, bitstream, &data), "read");
        for (auto *part = static_cast<VACodedBufferSegment *>(data); part;
             part = static_cast<VACodedBufferSegment *>(part->next)) {
            if (part->status & (VA_CODED_BUF_STATUS_BAD_BITSTREAM | VA_CODED_BUF_STATUS_FRAME_SIZE_OVERFLOW |
                                VA_CODED_BUF_STATUS_SLICE_OVERFLOW_MASK)) {
                api.UnmapBuffer(display, bitstream);
                throw std::runtime_error("VA-API bitstream error");
            }
            if (!part->size) continue;
            const auto *bytes = static_cast<const uint8_t *>(part->buf);
            unit.bytes.insert(unit.bytes.end(), bytes, bytes + part->size);
        }
        check(api.UnmapBuffer(display, bitstream), "release");
    }
public:
    explicit VaEncoder(const Config &config) : cfg(config) {}
    bool start(const std::filesystem::path &node) {
        fd = ::open(node.c_str(), O_RDWR | O_CLOEXEC);
        if (fd < 0) return false;
        int major, minor;
        display = api.display(fd);
        if (!display || api.Initialize(display, &major, &minor) != VA_STATUS_SUCCESS) return false;
        VAConfigAttrib attrs[] = {{VAConfigAttribRTFormat, VA_RT_FORMAT_YUV420},
            {VAConfigAttribRateControl, VA_RC_CQP}, {VAConfigAttribEncPackedHeaders, VA_ENC_PACKED_HEADER_NONE}};
        for (auto entry : {VAEntrypointEncSlice, VAEntrypointEncSliceLP}) {
            if (api.CreateConfig(display, VAProfileH264High, entry, attrs, 3, &profile) == VA_STATUS_SUCCESS) break;
        }
        if (profile == VA_INVALID_ID) return false;
        VASurfaceAttrib format{};
        format.type = VASurfaceAttribPixelFormat;
        format.flags = VA_SURFACE_ATTRIB_SETTABLE;
        format.value.type = VAGenericValueTypeInteger;
        format.value.value.i = VA_FOURCC_NV12;
        const unsigned w = (cfg.width + 15) & ~15u, h = (cfg.height + 15) & ~15u;
        if (api.CreateSurfaces(display, VA_RT_FORMAT_YUV420, w, h, surfaces, 3, &format, 1)) return false;
        if (api.CreateContext(display, profile, w, h, VA_PROGRESSIVE, surfaces, 3, &context)) return false;
        if (api.CreateBuffer(display, context, VAEncCodedBufferType, w*h*2, 1, nullptr, &bitstream)) return false;
        sequence.level_idc = 52;
        sequence.intra_period = sequence.intra_idr_period = cfg.fps;
        sequence.ip_period = 1;
        sequence.max_num_ref_frames = 1;
        sequence.picture_width_in_mbs = w / 16;
        sequence.picture_height_in_mbs = h / 16;
        sequence.seq_fields.bits.chroma_format_idc = 1;
        sequence.seq_fields.bits.frame_mbs_only_flag = 1;
        sequence.seq_fields.bits.direct_8x8_inference_flag = 1;
        sequence.seq_fields.bits.log2_max_frame_num_minus4 = 4;
        sequence.seq_fields.bits.log2_max_pic_order_cnt_lsb_minus4 = 5;
        sequence.frame_cropping_flag = w != cfg.width || h != cfg.height;
        sequence.frame_crop_right_offset = (w - cfg.width) / 2;
        sequence.frame_crop_bottom_offset = (h - cfg.height) / 2;
        sequence.vui_parameters_present_flag = 1;
        sequence.vui_fields.bits.timing_info_present_flag = 1;
        sequence.num_units_in_tick = 1;
        sequence.time_scale = cfg.fps * 2;
        return true;
    }
    ~VaEncoder() override {
        if (bitstream != VA_INVALID_ID) api.DestroyBuffer(display, bitstream);
        if (context != VA_INVALID_ID) api.DestroyContext(display, context);
        if (surfaces[0] != VA_INVALID_SURFACE) api.DestroySurfaces(display, surfaces, 3);
        if (profile != VA_INVALID_ID) api.DestroyConfig(display, profile);
        if (display) api.Terminate(display);
        if (fd >= 0) ::close(fd);
    }
    const char *name() const override { return "VA-API"; }
    void encode(const uint8_t *bgra, AccessUnit &unit) override {
        upload(bgra);
        const unsigned n = index % cfg.fps;
        unit.key = !n;
        VAEncPictureParameterBufferH264 picture{};
        VAEncSliceParameterBufferH264 slice{};
        VAPictureH264 invalid{};
        invalid.picture_id = VA_INVALID_SURFACE;
        invalid.flags = VA_PICTURE_H264_INVALID;
        for (auto &item : picture.ReferenceFrames) item = invalid;
        for (auto &item : slice.RefPicList0) item = invalid;
        for (auto &item : slice.RefPicList1) item = invalid;
        if (!unit.key) picture.ReferenceFrames[0] = slice.RefPicList0[0] = reference;
        auto &current = picture.CurrPic;
        current.picture_id = surfaces[1 + (index & 1)];
        current.frame_idx = n;
        current.flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE;
        current.TopFieldOrderCnt = current.BottomFieldOrderCnt = 2 * n;
        picture.frame_num = n;
        picture.coded_buf = bitstream;
        picture.pic_init_qp = 19;
        picture.pic_fields.bits.idr_pic_flag = unit.key;
        picture.pic_fields.bits.reference_pic_flag = 1;
        picture.pic_fields.bits.entropy_coding_mode_flag = 1;
        picture.pic_fields.bits.deblocking_filter_control_present_flag = 1;
        slice.num_macroblocks = sequence.picture_width_in_mbs * sequence.picture_height_in_mbs;
        slice.macroblock_info = VA_INVALID_ID;
        slice.slice_type = unit.key ? 2 : 0;
        slice.idr_pic_id = (index / cfg.fps) & 1;
        slice.pic_order_cnt_lsb = 2 * n;
        check(api.BeginPicture(display, context, surfaces[0]), "begin");
        if (unit.key) submit(VAEncSequenceParameterBufferType, sequence);
        submit(VAEncPictureParameterBufferType, picture);
        submit(VAEncSliceParameterBufferType, slice);
        check(api.EndPicture(display, context), "encode");
        check(api.SyncSurface(display, surfaces[0]), "completion");
        read(unit);
        reference = current;
        ++index;
    }
};
} // namespace
std::unique_ptr<Encoder> vaapi(const Config &config) {
    if (config.hevc()) throw std::runtime_error("VA-API requires H.264");
    for (auto &node : std::filesystem::directory_iterator("/dev/dri")) {
        if (node.path().filename().string().compare(0, 7, "renderD")) continue;
        auto encoder = std::make_unique<VaEncoder>(config);
        if (encoder->start(node.path())) return encoder;
    }
    throw std::runtime_error("No compatible VA-API render node");
}
} // namespace render::video
