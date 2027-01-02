#include "system.hpp"
#include "sha1.hpp"
#include <cerrno>
#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <bcrypt.h>
#include <shellapi.h>
#else
#include <unistd.h>
#include <poll.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <ifaddrs.h>
#include <arpa/inet.h>
#include <net/if.h>
#include <pwd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#else
#include <sys/random.h>
#endif
#endif

namespace sm {
bool stdinClosed() {
#ifdef _WIN32
    auto pipe = GetStdHandle(STD_INPUT_HANDLE);
    DWORD available = 0;
    if (GetFileType(pipe) != FILE_TYPE_PIPE) return false;
    if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return true;
    char buf[256];
    if (available) ReadFile(pipe, buf, std::min<DWORD>(available, sizeof(buf)), &available, nullptr);
    return false;
#else
    if (isatty(STDIN_FILENO)) return false;
    pollfd in{STDIN_FILENO, POLLIN, 0};
    int ready;
    do { ready = poll(&in, 1, 0); } while (ready < 0 && errno == EINTR);
    if (ready <= 0) return false;
    if (in.revents & (POLLERR | POLLNVAL)) return true;
    if (in.revents & POLLIN) {
        char buf[256];
        ssize_t n;
        do { n = read(STDIN_FILENO, buf, sizeof(buf)); } while (n < 0 && errno == EINTR);
        return n <= 0;
    }
    return (in.revents & POLLHUP) != 0;
#endif
}
int processId() {
#ifdef _WIN32
    return static_cast<int>(GetCurrentProcessId());
#else
    return getpid();
#endif
}
string userName() {
#ifdef _WIN32
    wchar_t name[257];
    DWORD size = std::size(name);
    return GetUserNameW(name, &size) ? utf8(name) : "";
#else
    const auto pw = getpwuid(geteuid());
    return pw ? pw->pw_name : "";
#endif
}
Strings arguments(int argc, char **argv) {
#ifdef _WIN32
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    auto args = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!args) throw std::runtime_error("Invalid command line");
    Strings result;
    for (int i = 1; i < argc; ++i) result.push_back(utf8(args[i]));
    LocalFree(args);
    return result;
#else
    return {argv + 1, argv + argc};
#endif
}
fs::path executablePath() {
#ifdef _WIN32
    std::wstring path(32768, L'\0');
    const auto n = GetModuleFileNameW(nullptr, path.data(), DWORD(path.size()));
    if (!n || n == path.size()) throw std::runtime_error("Invalid executable path");
    path.resize(n);
    return fs::path(path);
#elif defined(__APPLE__)
    uint32_t n = 0;
    _NSGetExecutablePath(nullptr, &n);
    string path(n, '\0');
    if (_NSGetExecutablePath(path.data(), &n)) throw std::runtime_error("Invalid executable path");
    return fs::canonical(path.c_str());
#else
    return fs::read_symlink("/proc/self/exe");
#endif
}
fs::path executableDir() { return executablePath().parent_path(); }
string randomToken(size_t length) {
    Bytes bytes(length);
#ifdef _WIN32
    if (BCryptGenRandom(nullptr, bytes.data(), ULONG(length), BCRYPT_USE_SYSTEM_PREFERRED_RNG))
        throw std::runtime_error("System random generator failed");
#elif defined(__APPLE__)
    arc4random_buf(bytes.data(), length);
#else
    for (size_t done = 0; done < length;) {
        const ssize_t n = getrandom(bytes.data() + done, length - done, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            throw std::runtime_error("System random generator failed");
        }
        if (n == 0) throw std::runtime_error("System random generator failed");
        done += size_t(n);
    }
#endif
    string result;
    for (auto b : bytes) {
        result += "0123456789abcdef"[b >> 4];
        result += "0123456789abcdef"[b & 15];
    }
    return result;
}
bool equalSecret(string_view a, string_view b) {
    if (a.size() != b.size() || a.empty()) return false;
    volatile unsigned difference = 0;
    for (size_t i = 0; i < a.size(); ++i) difference = difference | unsigned(a[i] ^ b[i]);
    return difference == 0;
}
std::array<uint8_t, 20> sha1(View bytes) {
    Sha1 hasher;
    hasher.update(bytes.data(), bytes.size());
    return hasher.finalBytes();
}
std::vector<HostInterface> hostInterfaces() {
    std::vector<HostInterface> result;
#ifdef _WIN32
    ULONG size = 16384;
    for (;;) {
        Bytes data(size);
        auto first = reinterpret_cast<IP_ADAPTER_ADDRESSES *>(data.data());
        auto status = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_SKIP_MULTICAST, nullptr, first, &size);
        if (status == ERROR_BUFFER_OVERFLOW) continue;
        if (status != NO_ERROR) break;
        for (auto a = first; a; a = a->Next) {
            const bool up = a->OperStatus == IfOperStatusUp;
            const bool isLoop = a->IfType == IF_TYPE_SOFTWARE_LOOPBACK;
            const bool isP2p = a->IfType == IF_TYPE_PPP || a->IfType == IF_TYPE_TUNNEL;
            for (auto u = a->FirstUnicastAddress; u; u = u->Next) {
                if (!u->Address.lpSockaddr || u->Address.lpSockaddr->sa_family != AF_INET) continue;
                const uint32_t host = ntohl(reinterpret_cast<const sockaddr_in *>(u->Address.lpSockaddr)->sin_addr.s_addr);
                const uint32_t mask = (u->OnLinkPrefixLength > 0 && u->OnLinkPrefixLength <= 32)
                    ? (~uint32_t(0) << (32 - u->OnLinkPrefixLength)) : 0u;
                result.push_back({host, mask, up, isLoop || (host >> 24) == 127, isP2p});
            }
        }
        break;
    }
#else
    ifaddrs *list = nullptr;
    if (!getifaddrs(&list)) {
        for (auto a = list; a; a = a->ifa_next) {
            if (!a->ifa_addr || a->ifa_addr->sa_family != AF_INET) continue;
            const uint32_t host = ntohl(reinterpret_cast<const sockaddr_in *>(a->ifa_addr)->sin_addr.s_addr);
            const uint32_t mask = (a->ifa_netmask && a->ifa_netmask->sa_family == AF_INET)
                ? ntohl(reinterpret_cast<const sockaddr_in *>(a->ifa_netmask)->sin_addr.s_addr) : 0u;
            result.push_back({host, mask, (a->ifa_flags & IFF_UP) != 0,
                              (a->ifa_flags & IFF_LOOPBACK) != 0 || (host >> 24) == 127,
                              (a->ifa_flags & IFF_POINTOPOINT) != 0});
        }
        freeifaddrs(list);
    }
#endif
    return result;
}
Strings lanAddresses(const LanScope &scope) {
    std::set<string> addresses;
    for (const auto &iface : hostInterfaces()) {
        const auto host = iface.address;
        if (!iface.up || !host || iface.loopback || (host >> 24) == 127 || !scope.contains(host)) continue;
        addresses.insert(to_string(host >> 24) + "." + to_string((host >> 16) & 255) + "." +
                         to_string((host >> 8) & 255) + "." + to_string(host & 255));
    }
    return {addresses.begin(), addresses.end()};
}
void atomicWrite(const fs::path &target, string_view bytes, std::optional<fs::perms> perms) {
    auto tmp = target.parent_path() / (randomToken(16) + ".part");
    try {
#ifdef _WIN32
        (void)perms;
        writeFile(tmp, bytes);
        if (!MoveFileExW(tmp.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
            throw std::runtime_error("Cannot publish " + utf8(target));
#else
        if (!target.parent_path().empty()) fs::create_directories(target.parent_path());
        const mode_t mode = perms ? static_cast<mode_t>(*perms) : mode_t(0644);
        int fd = ::open(tmp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
        if (fd < 0) throw std::system_error(errno, std::generic_category(), "Cannot create " + utf8(tmp));
        size_t offset = 0;
        while (offset < bytes.size()) {
            const ssize_t n = ::write(fd, bytes.data() + offset, bytes.size() - offset);
            if (n < 0) {
                if (errno == EINTR) continue;
                const int err = errno;
                ::close(fd);
                throw std::system_error(err, std::generic_category(), "Cannot write " + utf8(tmp));
            }
            offset += size_t(n);
        }
        if (::close(fd) != 0) throw std::system_error(errno, std::generic_category(), "Cannot close " + utf8(tmp));
        if (perms) fs::permissions(tmp, *perms);
        fs::rename(tmp, target);
#endif
    } catch (...) {
        std::error_code ec;
        fs::remove(tmp, ec);
        throw;
    }
}
FileLock::FileLock(const fs::path &file) {
    fs::create_directories(file.parent_path());
#ifdef _WIN32
    // Avoid FILE_FLAG_DELETE_ON_CLOSE: NTFS DELETE_PENDING races with immediate restarts
    // and returns ERROR_ACCESS_DENIED instead of ERROR_SHARING_VIOLATION.
    handle = reinterpret_cast<intptr_t>(CreateFileW(file.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                                                   FILE_ATTRIBUTE_NORMAL, nullptr));
    const bool busy = handle == -1 && GetLastError() == ERROR_SHARING_VIOLATION;
#else
    bool busy = false;
    handle = open(file.c_str(), O_CLOEXEC | O_CREAT | O_WRONLY | O_NOFOLLOW, 0600);
    if (handle != -1 && flock(int(handle), LOCK_EX | LOCK_NB) != 0) {
        busy = errno == EWOULDBLOCK || errno == EAGAIN;
        close(int(handle));
        handle = -1;
    }
#endif
    if (busy) throw FileBusy("Already running: " + utf8(file.parent_path()));
    if (handle == -1) throw std::runtime_error("Directory is not writable: " + utf8(file.parent_path()));
}
FileLock::~FileLock() {
#ifdef _WIN32
    CloseHandle(reinterpret_cast<HANDLE>(handle));
#else
    close(int(handle));
#endif
}
} // namespace sm
