#include "peripheral.hpp"
#include <iomanip>
#include <sstream>

namespace sm::cli::peripheral {
namespace {
// Run unchanged in Linux and WSL. The path is a positional argument, never shell syntax.
// Replace only GuidePage.ShowPage, preserve all other sections, publish by rename.
constexpr auto updateGuide = R"sh(set -eu
file=$1
[ ! -L "$file" ] && { [ ! -e "$file" ] || [ -f "$file" ]; } || exit 1
mkdir -p -- "$(dirname -- "$file")" || exit 73
tmp=$(mktemp -- "$file.XXXXXX") || exit 73
trap 'rm -f -- "$tmp"' EXIT
src=/dev/null
if [ -f "$file" ]; then
  src=$file
  if [ "$(id -u)" = 0 ]; then chown --reference="$file" -- "$tmp"; fi
  chmod --reference="$file" -- "$tmp"
elif [ "$file" = /opt/MVS/bin/Cfg/LocalConfig.ini ]; then
  chmod 0644 -- "$tmp"
fi
awk '
function finish() { if (guide && !written) print "ShowPage=false" }
{
  key=tolower($0); gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
  if (key ~ /^\[.*\]$/) {
    finish(); written=0; guide=(key=="[guidepage]"); if (guide) found=1
  }
  if (guide && key ~ /^showpage[[:space:]]*=/) {
    if (!written) print "ShowPage=false"; written=1; next
  }
  print
}
END { finish(); if (!found) print "[GuidePage]\nShowPage=false" }
' < "$src" > "$tmp"
mv -f -- "$tmp" "$file"
)sh";

string prompt(const string &name, const string &fallback = {}) {
    std::cout << name << (fallback.empty() ? "（留空跳过）" : " [" + fallback + "]") << " > " << std::flush;
    string line;
    if (!std::getline(std::cin,line)) throw std::runtime_error("已取消配置");
    return trim(line).empty() ? fallback : trim(line);
}

void configure(Report &report, const string &node) {
    auto r = report.request;
    if (r.cameraDefaults && !r.preview && terminal()) {
        r.width = parseNumber("宽度",prompt("宽度","1440"),1,65535);
        r.height = parseNumber("高度",prompt("高度","1080"),1,65535);
        r.fps = parseNumber("帧率",prompt("帧率","120"),1,65535);
        string fmt = lower(prompt("像素格式 MJPG/YUYV","MJPG"));
        require(fmt == "mjpg" || fmt == "yuyv", "像素格式应为 MJPG 或 YUYV");
        r.format = fmt == "mjpg" ? "MJPG" : "YUYV";
        string exposure = prompt("曝光（100 μs）"), gain = prompt("增益（0.1 dB）");
        if (!exposure.empty()) r.exposure = parseNumber("曝光",exposure,1,2147483647);
        if (!gain.empty()) r.gain = parseNumber("增益",gain,0,2147483647);
    }
    report.run({"v4l2-ctl","-d",node,
        "--set-fmt-video=width="+to_string(r.width)+",height="+to_string(r.height)+",pixelformat="+r.format,
        "--set-parm="+to_string(r.fps)});
    string controls;
    if (r.exposure) controls = "exposure_time_absolute=" + to_string(*r.exposure);
    if (r.gain) controls += (controls.empty() ? "gain=" : ",gain=") + to_string(*r.gain);
    if (!controls.empty()) report.run({"v4l2-ctl","-d",node,"--set-ctrl="+controls});
}
void previewUvc(Report &report, const string &node) {
    const auto &r = report.request;
    const bool raw = r.format == "YUYV";
    if (r.preview || hasTool(report,"ffplay")) {
        report.run({"ffplay","-f","v4l2","-input_format",raw ? "yuyv422" : "mjpeg","-video_size",
                   to_string(r.width)+"x"+to_string(r.height),"-framerate",to_string(r.fps),node},true);
        return;
    }
    if (!hasTool(report,"gst-launch-1.0"))
        throw std::runtime_error("缺少 ffplay 或 gst-launch-1.0，请运行 SimMaster.Engine doctor install-deps");
    string caps = raw ? "video/x-raw,format=YUY2" : "image/jpeg";
    caps += ",width="+to_string(r.width)+",height="+to_string(r.height)+",framerate="+to_string(r.fps)+"/1";
    Strings args{"gst-launch-1.0","v4l2src","device="+node,"!",caps,"!"};
    if (!raw) args.insert(args.end(),{"jpegdec","!"});
    args.insert(args.end(),{"videoconvert","!","autovideosink"});
    report.run(args,true);
}

void uvc(Report &report) {
    const auto &r = report.request;
    auto nodes = deviceNodes(report,"video");
    const string &node = nodes.front();
    report.details["devices"] = nodes;
    if (r.action == "check") {
        Strings ls{"ls","-la","--"};
        ls.insert(ls.end(),nodes.begin(),nodes.end());
        report.run(ls);
        report.run({"find","/dev","-maxdepth","1","-type","l","-lname","*video*","-ls"});
    }
    if (!r.preview && !canAccess(report,node))
        throw std::runtime_error("无法读写 " + node + "，请检查 video 组和设备权限");
    if (r.action == "view") { previewUvc(report,node); return; }
    if (!r.preview && !hasTool(report,"v4l2-ctl"))
        throw std::runtime_error("缺少 v4l2-ctl，请运行 SimMaster.Engine doctor install-deps");
    if (r.action == "config") { configure(report,node); return; }
    report.run({"v4l2-ctl","--list-devices"});
    report.run({"v4l2-ctl","-d",node,"--list-formats-ext"});
}

string aravisTool(Report &report, const string &tool) {
    for (const auto &name : {tool+"-0.8",tool}) if (report.request.preview || hasTool(report,name)) return name;
    return {};
}
bool gstPlugins(Report &report) {
    bool gtk = report.request.preview || bool(report.probe({"gst-inspect-1.0","gtksink"}));
    if (!gtk) report.note("缺少 gtksink，建议安装 gstreamer1.0-gtk3。");
    if (!report.request.preview && !report.probe({"gst-inspect-1.0","bayer2rgb"}))
        report.note("BayerRG8 预览需要 gstreamer1.0-plugins-bad，也可改用 RGB8。");
    return gtk;
}
void aravis(Report &report) {
    auto viewer = aravisTool(report,"arv-viewer");
    if (viewer.empty()) throw std::runtime_error("请先安装 aravis-tools");
    bool gtk = gstPlugins(report);
    string rank = "GST_PLUGIN_FEATURE_RANK=";
    auto env = [&](const string &key) {
        if (report.request.preview) return string{};
        auto value = report.probe({"printenv",key});
        return value ? trim(value.text) : string{};
    };
    auto previous = env("GST_PLUGIN_FEATURE_RANK");
    while (!previous.empty() && previous.back() == ',') previous.pop_back();
    if (!previous.empty()) rank += previous + ",";
    rank += "gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE";
    Strings args{"env",rank};
    if (!gtk && !env("DISPLAY").empty() && env("GDK_BACKEND").empty()) args.push_back("GDK_BACKEND=x11");
    args.push_back(viewer);
    report.run(args,true);
}

void checkHik(Report &report) {
    Strings args{"lsusb","-d","2bdf:0001"};
    report.show(args);
    if (report.request.preview) { report.show({"test","-f",mvsLauncher}); return; }
    auto usb = report.probe(args);
    bool found = false, accessible = false;
    for (const auto &line : split(usb.text,'\n')) {
        string busLabel, devLabel;
        unsigned bus, device;
        std::istringstream row(line);
        if (!(row >> busLabel >> bus >> devLabel >> device) || busLabel != "Bus" || devLabel != "Device") continue;
        std::ostringstream path;
        path << "/dev/bus/usb/" << std::setfill('0') << std::setw(3) << bus << '/' << std::setw(3) << device;
        bool allowed = canAccess(report,path.str());
        report.note(line);
        report.note(path.str() + (allowed ? " 可读写" : " 无读写权限"));
        found = true;
        accessible |= allowed;
    }
    checkMvs(report);
    auto tool = aravisTool(report,"arv-tool");
    if (!tool.empty()) {
        report.show({tool});
        auto enumeration = report.probe({tool});
        if (!trim(enumeration.text).empty()) report.note(trim(enumeration.text));
        if (!enumeration) report.note("Aravis 未能枚举相机，请检查 USB 访问权限。");
    }
    if (!report.details["aravis"].get<string>().empty()) gstPlugins(report);
    if (usb.code == 127) throw std::runtime_error("缺少 lsusb，请安装 usbutils");
    if (!found) throw std::runtime_error("未发现 2bdf:0001，请在「算法外设」中开启海康 USB3 Vision");
    if (!accessible) throw std::runtime_error("请检查 usbfs 设备读写权限");
}
bool guideDisabled(Report &report) {
    const auto &config = report.request.config;
    if (!report.probe({"test","-f",config})) return false;
    return bool(report.probe({"awk",R"awk(
        /^[[:space:]]*\[/ { section=tolower($0); gsub(/[[:space:]]/, "", section) }
        section=="[guidepage]" && tolower($0) ~ /^[[:space:]]*showpage[[:space:]]*=/ {
            matches++; if (tolower($0) ~ /=[[:space:]]*false[[:space:]]*$/) disabled++
        }
        END { exit !(matches == 1 && disabled == 1) }
    )awk",config.starts_with('/') ? config : "./"+config}));
}
} // namespace

void checkMvs(Report &report) {
    bool installed = bool(report.probe({"test","-f",mvsLauncher}));
    report.details["mvs"] = installed;
    report.note(installed ? "已安装海康 MVS" : "未检测到 /opt/MVS/bin/MVS.sh");
    if (installed) {
        auto guide = guideDisabled(report);
        report.details["guideDisabled"] = guide;
        report.note(guide ? "MVS 引导页已关闭" : "可运行 SimMaster.Engine doctor hik fix-mvs 关闭引导页。");
    }
    auto viewer = aravisTool(report,"arv-viewer");
    report.details["aravis"] = viewer;
    report.note(viewer.empty() ? "未安装可选的 aravis-tools" : "Aravis " + viewer);
}
void fixMvs(Report &report) {
    const auto &file = report.request.config;
    if (!report.request.preview && guideDisabled(report)) {
        report.note("MVS 引导页已关闭");
        return;
    }
    report.note("设置 " + file + " 的 [GuidePage] ShowPage=false");
    report.show({"SimMaster.Engine","doctor","hik","fix-mvs","--config",file});
    if (report.request.preview) return;
    Strings command{"/bin/sh","-c",updateGuide,"doctor",file};
    auto result = report.probe(command);
    if (result.code == 73 && file == mvsConfig && report.request.action != "view" && hasTool(report,"sudo")) {
        // Never elevate writes to a caller-provided location.
        report.note("默认 MVS 配置需要管理员权限，将通过 sudo 更新。");
        command.insert(command.begin(),"sudo");
        result = report.execute(command,true);
    }
    if (!result && report.request.action == "view") {
        report.note("未能更新引导页，可运行 SimMaster.Engine doctor hik fix-mvs。");
        return;
    }
    if (!result) throw std::runtime_error("无法写入 " + file + "，请检查文件类型和权限 " + trim(result.text));
}

void camera(Report &report) {
    const auto &r = report.request;
    if (r.scope == "uvc") { uvc(report); return; }
    if (r.action == "check") { checkHik(report); return; }
    if (r.action == "aravis") { aravis(report); return; }
    if (r.action == "view" && !r.preview && !report.probe({"test","-x",mvsLauncher}))
        throw std::runtime_error("请先安装海康 Linux MVS 至 /opt/MVS");
    fixMvs(report);
    if (r.action == "view") report.run({mvsLauncher},true);
}
} // namespace sm::cli::peripheral
