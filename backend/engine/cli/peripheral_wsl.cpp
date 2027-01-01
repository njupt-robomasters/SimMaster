#include "peripheral.hpp"
#ifdef _WIN32
#include "core/process.hpp"
#include "sensors/usbip_cli.hpp"
#include <windows.h>

namespace sm::cli::peripheral {
namespace {
struct Handle {
    HANDLE value = nullptr;
    Handle() = default;
    Handle(const Handle &) = delete;
    void reset() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(std::exchange(value,nullptr)); }
    ~Handle() { reset(); }
};
Strings wslArgs(const string &distro, const Strings &args) {
    if (distro.empty()) throw std::logic_error("尚未指定 WSL2 发行版");
    Strings result{"-d",distro,"--exec"};
    result.insert(result.end(),args.begin(),args.end());
    return result;
}
void start(Handle &process, const Strings &args, STARTUPINFOW &settings) {
    auto exe = wsl();
    std::wstring line = quoteWindowsArg(exe.wstring());
    for (auto &arg : args) line += L' ' + quoteWindowsArg(pathOf(arg).wstring());
    PROCESS_INFORMATION child{};
    settings.cb = sizeof(settings);
    if (!CreateProcessW(exe.c_str(),line.data(),nullptr,nullptr,TRUE,0,nullptr,nullptr,&settings,&child))
        throw std::runtime_error("无法启动 WSL2，错误码 " + to_string(GetLastError()));
    CloseHandle(child.hThread);
    process.value = child.hProcess;
}
void pipePair(Handle &read, Handle &write, bool childReads) {
    SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES),nullptr,TRUE};
    if (!CreatePipe(&read.value,&write.value,&security,0) ||
        !SetHandleInformation(childReads ? write.value : read.value,HANDLE_FLAG_INHERIT,0))
        throw std::runtime_error("无法创建 WSL2 数据管道");
}
} // namespace

Output invokeWsl(const string &distro, const Strings &command, bool live) {
    auto args = wslArgs(distro,command);
    if (!live) {
        Child child(wsl(),args,{{"WSL_UTF8","1"}});
        child.closeInput();
        if (!child.wait(15s)) throw std::runtime_error(command.front() + " 在 WSL2 内超时");
        return {child.exitCode(),child.tail()};
    }
    STARTUPINFOW settings{};
    Handle process;
    start(process,args,settings);
    DWORD code = 1;
    if (WaitForSingleObject(process.value,INFINITE) == WAIT_OBJECT_0) GetExitCodeProcess(process.value,&code);
    return {int(code),{}};
}

struct WslPipe::Native {
    Handle process, input, output, errors;
    std::runtime_error failure(const string &message) {
        DWORD size = 0, read = 0;
        std::array<char,4096> error{};
        if (PeekNamedPipe(errors.value,nullptr,0,nullptr,&size,nullptr) && size &&
            ReadFile(errors.value,error.data(),std::min(size,DWORD(error.size())),&read,nullptr) && read)
            return std::runtime_error(message + " " + trim(string_view(error.data(),read)));
        return std::runtime_error(message);
    }
    ~Native() {
        input.reset();
        output.reset();
        if (process.value && WaitForSingleObject(process.value,500) == WAIT_TIMEOUT) {
            TerminateProcess(process.value,1);
            WaitForSingleObject(process.value,1000);
        }
    }
};
WslPipe::WslPipe(const string &distro, const Strings &command) : native(std::make_unique<Native>()) {
    Handle in,out,err;
    pipePair(in,native->input,true);
    pipePair(native->output,out,false);
    pipePair(native->errors,err,false);
    STARTUPINFOW settings{};
    settings.dwFlags = STARTF_USESTDHANDLES;
    settings.hStdInput = in.value;
    settings.hStdOutput = out.value;
    // Diagnostics must never be mixed into CDC bytes or a Livox packet.
    settings.hStdError = err.value;
    start(native->process,wslArgs(distro,command),settings);
}
WslPipe::~WslPipe() = default;
void WslPipe::write(View bytes) {
    if (bytes.empty()) return;
    DWORD written = 0;
    std::thread writer([&] {
        WriteFile(native->input.value,bytes.data(),DWORD(bytes.size()),&written,nullptr);
    });
    if (WaitForSingleObject(writer.native_handle(),2000) == WAIT_TIMEOUT) {
        CancelSynchronousIo(writer.native_handle());
        TerminateProcess(native->process.value,1);
    }
    writer.join();
    if (written != bytes.size()) throw native->failure("WSL2 数据写入失败");
}
size_t WslPipe::read(std::span<uint8_t> buffer) {
    DWORD available = 0;
    if (!PeekNamedPipe(native->output.value,nullptr,0,nullptr,&available,nullptr))
        throw native->failure("WSL2 数据通道已断开");
    if (!available) return 0;
    DWORD received = 0;
    if (!ReadFile(native->output.value,buffer.data(),std::min(available,DWORD(buffer.size())),&received,nullptr))
        throw native->failure("WSL2 数据读取失败");
    return size_t(received);
}
void requireSocat(Report &report) {
    if (report.request.scope == "lidar" && !hasTool(report,"timeout"))
        throw std::runtime_error("WSL2 内缺少 timeout，请安装 coreutils");
    if (!hasTool(report,"socat")) {
        report.show({"sudo","apt-get","install","socat"});
        throw std::runtime_error("Windows 侧的串口收发和雷达采样需要 WSL2 的 socat。也可在 WSL2 内直接运行 Linux 版引擎。");
    }
}
} // namespace sm::cli::peripheral
#endif
