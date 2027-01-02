#include "process.hpp"
#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
#ifdef __APPLE__
#include <crt_externs.h>
#else
extern char **environ;
#endif
#endif

namespace sm {
#ifdef _WIN32
namespace {
struct Handle {
    HANDLE h = nullptr;
    Handle() = default;
    Handle(const Handle &) = delete;
    void close() { if (h) CloseHandle(std::exchange(h, nullptr)); }
    ~Handle() { close(); }
};
} // namespace
std::wstring quoteWindowsArg(const std::wstring &word) {
    // wsl.exe parses the raw command line, including quotes around switches.
    if (!word.empty() && word.find_first_of(L" \t\n\v\"") == word.npos) return word;
    std::wstring result = L"\"";
    size_t backslashes = 0;
    for (auto ch : word) {
        if (ch == '\\') { ++backslashes; continue; }
        result.append(ch == '"' ? backslashes * 2 + 1 : backslashes, '\\');
        result += ch;
        backslashes = 0;
    }
    return result.append(backslashes * 2, '\\') + L'"';
}
namespace {
struct CaseInsensitiveLess {
    bool operator()(const std::wstring &a, const std::wstring &b) const {
        return CompareStringOrdinal(a.data(), int(a.size()), b.data(), int(b.size()), TRUE) == CSTR_LESS_THAN;
    }
};
std::wstring environment(const Child::Env &extra) {
    std::map<std::wstring, std::wstring, CaseInsensitiveLess> values;
    LPWCH env = GetEnvironmentStringsW();
    for (auto p = env; p && *p; p += wcslen(p) + 1) {
        std::wstring entry(p);
        auto pos = entry.find(L'=', 1);
        if (pos != entry.npos) values[entry.substr(0, pos)] = entry.substr(pos + 1);
    }
    if (env) FreeEnvironmentStringsW(env);
    for (auto &[key, value] : extra) values[pathOf(key).wstring()] = pathOf(value).wstring();
    std::wstring result;
    for (auto &[key, value] : values) result += key + L'=' + value + L'\0';
    // CREATE_UNICODE_ENVIRONMENT requires a double-NUL terminator even when empty.
    if (result.empty()) result.push_back(L'\0');
    result.push_back(L'\0');
    return result;
}
struct AttributeList {
    std::vector<uint8_t> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
    explicit AttributeList(DWORD count) {
        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, count, 0, &bytes);
        storage.resize(bytes);
        list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        if (!InitializeProcThreadAttributeList(list, count, 0, &bytes)) {
            list = nullptr;
            throw std::runtime_error("Cannot initialize child attribute list");
        }
    }
    AttributeList(const AttributeList &) = delete;
    ~AttributeList() { if (list) DeleteProcThreadAttributeList(list); }
};
}
struct Child::Native {
    Handle process, job, input, output;
    std::atomic<bool> stopReader{false};
    size_t read(char *ptr, int size) {
        if (stopReader.load(std::memory_order_acquire)) return 0;
        DWORD count = 0;
        return ReadFile(output.h, ptr, size, &count, nullptr) ? count : 0;
    }
    void cancelRead() {
        stopReader.store(true, std::memory_order_release);
        if (output.h) CancelIoEx(output.h, nullptr);
    }
};
#else
namespace {
struct Descriptor {
    int fd = -1;
    Descriptor() = default;
    Descriptor(const Descriptor &) = delete;
    void close() { if (fd >= 0) ::close(std::exchange(fd, -1)); }
    ~Descriptor() { close(); }
};
void makePipe(Descriptor &in, Descriptor &out) {
    int pair[2];
    if (pipe(pair)) throw std::runtime_error("pipe failed");
    in.fd = pair[0]; out.fd = pair[1];
    for (int fd : pair) fcntl(fd, F_SETFD, FD_CLOEXEC);
}
}
struct Child::Native {
    Descriptor input, output;
    std::atomic<bool> stopReader{false};
    size_t read(char *ptr, int size) {
        for (;;) {
            pollfd fd{output.fd, POLLIN, 0};
            int ready = ::poll(&fd, 1, 50);
            if (ready < 0) {
                if (errno == EINTR) continue;
                return 0;
            }
            if (ready == 0) {
                if (stopReader.load(std::memory_order_relaxed)) return 0;
                continue;
            }
            ssize_t count;
            do { count = ::read(output.fd, ptr, size); } while (count < 0 && errno == EINTR);
            return count > 0 ? size_t(count) : 0;
        }
    }
};
#endif

Child::Child(const fs::path &executable, const Strings &args, const Env &extra, Output output)
    : native(std::make_unique<Native>()) {
    require(fs::is_regular_file(executable), "Missing executable: " + utf8(executable));
#ifdef _WIN32
    static std::mutex spawnGuard;
    std::lock_guard lock(spawnGuard);
    SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    Handle in, out, thread;
    if (!CreatePipe(&in.h, &native->input.h, &security, 0) || !CreatePipe(&native->output.h, &out.h, &security, 0) ||
        !SetHandleInformation(native->input.h, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(native->output.h, HANDLE_FLAG_INHERIT, 0)) throw std::runtime_error("Cannot open child pipes");
    native->job.h = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(native->job.h, JobObjectExtendedLimitInformation, &info, sizeof(info)))
        throw std::runtime_error("Cannot initialize child job");
    std::wstring command = quoteWindowsArg(executable.wstring());
    for (auto &arg : args) command += L' ' + quoteWindowsArg(pathOf(arg).wstring());
    auto env = environment(extra);
    HANDLE inherited[2]{in.h, out.h};
    AttributeList attributes(1);
    if (!UpdateProcThreadAttribute(attributes.list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   inherited, sizeof(inherited), nullptr, nullptr))
        throw std::runtime_error("Cannot constrain child handles");
    STARTUPINFOEXW start{};
    start.StartupInfo.cb = sizeof(start);
    start.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    start.StartupInfo.hStdInput = in.h;
    start.StartupInfo.hStdOutput = start.StartupInfo.hStdError = out.h;
    start.lpAttributeList = attributes.list;
    PROCESS_INFORMATION proc{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                        env.data(), nullptr, &start.StartupInfo, &proc))
        throw std::runtime_error("Cannot start " + utf8(executable) + " (" + to_string(GetLastError()) + ")");
    native->process.h = proc.hProcess;
    thread.h = proc.hThread;
    if (!AssignProcessToJobObject(native->job.h, proc.hProcess) || ResumeThread(thread.h) == DWORD(-1)) {
        TerminateProcess(proc.hProcess, 1);
        throw std::runtime_error("Cannot supervise child");
    }
    id = int(proc.dwProcessId);
#else
    Descriptor in, out;
    makePipe(in, native->input);
    makePipe(native->output, out);
    Strings variables;
#ifdef __APPLE__
    auto environment = *_NSGetEnviron();
#else
    auto environment = environ;
#endif
    for (char **entry = environment; *entry; ++entry) {
        string value = *entry;
        if (!extra.contains(value.substr(0, value.find('=')))) variables.push_back(value);
    }
    for (auto &[k, v] : extra) variables.push_back(k + "=" + v);
    Strings command{utf8(executable)};
    command.insert(command.end(), args.begin(), args.end());
    auto pointers = [](Strings &strings) {
        std::vector<char *> ptrs;
        for (auto &s : strings) ptrs.push_back(s.data());
        ptrs.push_back(nullptr);
        return ptrs;
    };
    auto argv = pointers(command), env = pointers(variables);
    const auto parent = getpid();
    id = fork();
    if (id < 0) throw std::runtime_error("fork failed");
    if (id == 0) {
#ifdef __linux__
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent) _exit(127);
#endif
        setpgid(0, 0);
        auto dupTo = [](int src, int dst) {
            if (src == dst) {
                int flags = fcntl(dst, F_GETFD);
                if (flags >= 0) fcntl(dst, F_SETFD, flags & ~FD_CLOEXEC);
            } else {
                while (dup2(src, dst) < 0 && errno == EINTR) {}
            }
        };
        dupTo(in.fd, STDIN_FILENO);
        dupTo(out.fd, STDOUT_FILENO);
        dupTo(out.fd, STDERR_FILENO);
        execve(argv[0], argv.data(), env.data());
        _exit(127);
    }
#endif
    reader = std::thread([this, output = std::move(output)] {
        std::array<char, 4096> buffer;
        string partial;
        while (auto n = native->read(buffer.data(), int(buffer.size()))) {
            {
                std::lock_guard lock(mutex);
                text.append(buffer.data(), n);
                if (text.size() > 65536) text.erase(0, text.size() - 65536);
            }
            if (!output) continue;
            partial.append(buffer.data(), n);
            size_t pos;
            while ((pos = partial.find('\n')) != string::npos) {
                output(trim(partial.substr(0, pos)));
                partial.erase(0, pos + 1);
            }
            if (partial.size() > 65536) partial.clear();
        }
        if (output && !partial.empty()) output(trim(partial));
    });
}
bool Child::running() {
    if (code != -1) return false;
#ifdef _WIN32
    if (WaitForSingleObject(native->process.h, 0) == WAIT_TIMEOUT) return true;
    DWORD status = 1;
    GetExitCodeProcess(native->process.h, &status);
    code = int(status);
#else
    int status = 0;
    pid_t result;
    do { result = waitpid(id, &status, WNOHANG); } while (result < 0 && errno == EINTR);
    if (result == 0) return true;
    if (result < 0) { code = 1; return false; }
    code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
#endif
    return false;
}
void Child::closeInput() { native->input.close(); }
void Child::terminate() {
    closeInput();
#ifdef _WIN32
    if (native->job.h) TerminateJobObject(native->job.h, 1);
#else
    if (id > 0) kill(-id, SIGKILL);
#endif
}
bool Child::wait(std::chrono::milliseconds timeout) {
    const auto deadline = Clock::now() + timeout;
    while (running()) {
        if (Clock::now() >= deadline) return false;
        std::this_thread::sleep_for(5ms);
    }
    if (reader.joinable()) reader.join();
    return true;
}
string Child::tail() {
    std::lock_guard lock(mutex);
    return text;
}
Child::~Child() {
    closeInput();
    if (!wait(500ms)) {
        terminate();
        if (!wait(2s)) {
#ifdef _WIN32
            native->cancelRead();
#else
            native->stopReader.store(true, std::memory_order_relaxed);
#endif
        }
    }
    if (reader.joinable()) reader.join();
}
string run(const fs::path &executable, const Strings &args, std::chrono::milliseconds timeout, const Child::Env &env) {
    Child child(executable, args, env);
    child.closeInput();
    if (!child.wait(timeout)) throw std::runtime_error("Timed out: " + utf8(executable.filename()));
    if (child.exitCode()) throw std::runtime_error(utf8(executable.filename()) + ": " + child.tail());
    return child.tail();
}
} // namespace sm
