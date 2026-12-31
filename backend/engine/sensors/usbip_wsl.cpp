#include "usbip_wsl.hpp"
#include "usbip_wsl_scripts.hpp"
#include "core/system.hpp"
#include <sstream>
#ifdef _WIN32
#include <windows.h>
#endif

namespace sm::usbip {
Strings parseDistros(string text) {
    if (text.find('\0') != text.npos) {
        std::u16string wide(text.size()/2,u'\0');
        std::memcpy(wide.data(),text.data(),wide.size()*2);
        text = utf8(fs::path(wide));
    }
    if (text.starts_with("\xEF\xBB\xBF")) text.erase(0,3);
    Strings items;
    for (auto &row : split(text,'\n')) {
        auto line = trim(row);
        if (line.starts_with('*')) line = trim(line.substr(1));
        auto version = line.find_last_of(" \t");
        if (version == line.npos || line.substr(version+1) != "2") continue;
        auto entry = trim(line.substr(0,version));
        auto state = entry.find_last_of(" \t");
        if (state == entry.npos) continue;
        auto name = trim(entry.substr(0,state));
        if (!name.empty() && !name.starts_with('-') && !lower(name).starts_with("docker-desktop"))
            items.push_back(name);
    }
    return items;
}

namespace {
class Wsl final : public Guest {
    WslCommand run;
    string sh(const string &program, const Strings &values = {}, std::chrono::milliseconds timeout = 3s) {
        Strings args{"/bin/sh","-c",program,"sm-usbip"};
        args.insert(args.end(),values.begin(),values.end());
        return trim(run(args,timeout,{}));
    }

    int reverse(const Options &opts, const Ports &before, const std::set<int> &avoid, const Ready &ready) {
        require(opts.host == "127.0.0.1","WSL2 反向连接仅支持本机回环地址");
        const int high = freePort(before,3,avoid), super = freePort(before,5,avoid);
        require(high >= 0 || super >= 0,"vhci-hcd 没有空闲端口");
        // The standalone socket activator requires a non-zero port. The guest
        // verifies its own listening inode before the host opens a connection.
        const auto seed = randomToken(2);
        unsigned bits = 0;
        std::from_chars(seed.data(),seed.data()+seed.size(),bits,16);
        string output;
        for (unsigned attempt = 0; attempt < 3; ++attempt) {
            const int port = 49152 + int((bits+attempt) % 16384);
            Strings args{"/usr/bin/timeout","-k","1","18","/bin/sh","-c",script::listen,"sm-usbip",
                         to_string(port),script::importSocket,opts.bus.substr(2),to_string(high),to_string(super)};
            int assigned = -1;
            bool announced = false, failedBind = false;
            output = run(args,20s,[&](const string &line) {
                const auto event = trim(line);
                if (event == "USB_READY" && !announced) {
                    announced = true;
                    if (ready) ready(port);
                } else if (event == "USB_BIND_FAILED") failedBind = true;
                else if (event.starts_with("USB_PORT ")) assigned = decimal(event.substr(9));
            });
            if (failedBind && !announced) continue;
            require(announced && assigned >= 0 && (assigned == high || assigned == super),
                    "WSL2 未返回有效 USB/IP 端口。" + output);
            return assigned;
        }
        throw std::runtime_error("WSL2 反向监听失败。" + output);
    }

public:
    explicit Wsl(WslCommand command) : run(std::move(command)) {}
    Ports ports() override {
        const auto status = sh(R"SH(if test -f "$1/status"; then /bin/cat "$1/status"; fi)SH",{vhci});
        auto result = parsePorts(status);
        require(status.empty() || !result.empty(),"无法读取 WSL2 的 vhci 端口状态");
        return result;
    }
    bool present(const string &local) override {
        require(validLocalId(local),"USB 本地总线 ID 无效");
        return sh(R"SH(if test -e "$1/$2"; then echo present; fi)SH",{sysDevices,local}) == "present";
    }
    void loadModules(const Strings &modules) override { sh(script::modules,modules,6s); }

    int attach(const Options &opts, const std::set<int> &avoid, const Ready &ready) override {
        auto before = ports();
        if (opts.reverse) return reverse(opts,before,avoid,ready);
        sh(R"SH(PATH=/usr/sbin:/usr/bin:/sbin:/bin; exec usbip --tcp-port "$1" attach -r "$2" -b "$3")SH",
           {to_string(opts.port),opts.host,opts.bus},7s);
        // usbip reports status in the kernel table rather than emitting a
        // stable machine-readable port. Match both transition and remote ID.
        const auto device = opts.bus == serial ? "00010002" : "00010001";
        const auto deadline = now()+2s;
        do {
            for (auto &[index,item] : ports()) {
                auto prior = before.find(index);
                if (prior != before.end() && prior->second.idle() && !item.idle() && item.device == device)
                    return index;
            }
            pause(50ms);
        } while (now() < deadline);
        throw std::runtime_error("WSL2 未找到刚挂载的 USB/IP 端口");
    }
    void detach(int port) override {
        sh(R"SH(
PATH=/usr/sbin:/usr/bin:/sbin:/bin
if test -e "$1/detach"; then printf '%s\n' "$2" > "$1/detach"; else exec usbip detach -p "$2"; fi
)SH",{vhci,to_string(port)});
    }
    Discovery discover(const string &local, const string &protocol) override {
        require(validLocalId(local),"USB 本地总线 ID 无效");
        auto result = sh(script::discover,{local,protocol});
        Discovery found;
        std::vector<Node> entries;
        for (auto &line : split(result,'\n')) {
            std::istringstream input(line);
            string kind, first, second;
            if (!(input >> kind >> first)) continue;
            if (kind == "id") found.vidPid = lower(first);
            if (!(input >> second)) continue;
            if (kind == "usb" && protocol == "u3v") {
                auto device = usbfsPath(first,second);
                if (!device.empty()) found.nodes.push_back(device);
            }
            if (kind == "node") entries.push_back({first,decimal(second,999)});
        }
        if (protocol != "u3v") found.nodes = sortedNodes(std::move(entries),protocol);
        return found;
    }
    string access(const Strings &nodes, const string &) override {
        sh(script::permissions,nodes,5s);
        return {};
    }
    void link(const string &path, const string &target) override {
        validateLink(path);
        require(validTarget(target),"USB/IP 软链目标无效");
        sh(R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
if test -L "$1"; then
    old=$(readlink "$1")
    test "$old" != "$2" || exit 0
    case "$old" in /dev/video*) id=${old#/dev/video};; /dev/ttyACM*) id=${old#/dev/ttyACM};; *) exit 1;; esac
    case "$id" in ''|*[!0-9]*) exit 1;; esac
    test ! -e "$1"
    rm -- "$1"
fi
ln -sT -- "$2" "$1"
)SH",{path,target});
    }
    bool unlink(const string &path, const string &target) override {
        validateLink(path);
        return sh(R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
test -L "$1" || exit 0
actual=$(readlink "$1")
test -z "$2" || test "$2" = "$actual" || exit 0
case "$actual" in /dev/video*) id=${actual#/dev/video};; /dev/ttyACM*) id=${actual#/dev/ttyACM};; *) exit 0;; esac
case "$id" in ''|*[!0-9]*) exit 0;; esac
rm -- "$1"
echo removed
)SH",{path,target}) == "removed";
    }
};
}

std::unique_ptr<Guest> makeWslGuest(WslCommand command) { return std::make_unique<Wsl>(std::move(command)); }
} // namespace sm::usbip

#ifdef _WIN32
namespace sm {
fs::path wsl() {
    wchar_t path[MAX_PATH];
    auto size = GetSystemDirectoryW(path,MAX_PATH);
    require(size && size < MAX_PATH,"Windows system directory missing");
    return fs::path(path)/"wsl.exe";
}
Strings sensors::wslDistros() {
    if (!fs::is_regular_file(wsl())) return {};
    return usbip::parseDistros(run(wsl(),{"--list","--verbose"},5s,{{"WSL_UTF8","1"}}));
}

std::unique_ptr<usbip::Guest> usbip::wslGuest(const string &distro) {
    return makeWslGuest([distro](const Strings &args, std::chrono::milliseconds timeout, const Child::Output &output) {
        Strings command{"-d",distro,"-u","root","--exec"};
        command.insert(command.end(),args.begin(),args.end());
        std::exception_ptr callbackError;
        Child child(wsl(),command,{{"WSL_UTF8","1"}},[&](const string &line) {
            try { if (output) output(line); }
            catch (...) { callbackError = std::current_exception(); }
        });
        child.closeInput();
        require(child.wait(timeout),"WSL2 外设命令超时");
        if (callbackError) std::rethrow_exception(callbackError);
        auto result = trim(child.tail());
        if (child.exitCode()) throw std::runtime_error(result.empty() ? "WSL2 外设命令失败" : result);
        return result;
    });
}
} // namespace sm
#endif
