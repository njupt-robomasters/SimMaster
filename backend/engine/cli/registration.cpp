#include "cli.hpp"
#include "launch.hpp"
#include "core/process.hpp"
#include "core/system.hpp"
#include <cstdlib>
#include <system_error>
#ifdef _WIN32
#include "registration_windows.hpp"
#include <windows.h>
#include <shlobj.h>
#include <shlwapi.h>
#elif defined(__APPLE__)
#include <CoreServices/CoreServices.h>
#include <limits.h>
#include <unistd.h>
#else
#include "registration_xdg.hpp"
#endif

namespace sm::cli {
#ifdef _WIN32
namespace {
class UserKeys {
    static void check(LSTATUS result) {
        if (result != ERROR_SUCCESS) throw std::system_error(result, std::system_category(), "引擎协议注册表");
    }

    static std::wstring key(const wchar_t *subkey) {
        if (!*subkey) return registry::root;
        return std::wstring(registry::root) + L"\\" + subkey;
    }

public:
    bool exists() const {
        HKEY handle{};
        LSTATUS result = RegOpenKeyExW(HKEY_CURRENT_USER, registry::root, 0, KEY_QUERY_VALUE, &handle);
        if (result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND) return false;
        check(result);
        RegCloseKey(handle);
        return true;
    }

    std::optional<std::wstring> read(const wchar_t *subkey, const wchar_t *name) const {
        const auto path = key(subkey);
        DWORD bytes = 0;
        auto result = RegGetValueW(HKEY_CURRENT_USER, path.c_str(), name, RRF_RT_REG_SZ, nullptr, nullptr, &bytes);
        if (result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND) return {};
        check(result);
        std::wstring value(bytes / sizeof(wchar_t) + 1, L'\0');
        bytes = static_cast<DWORD>(value.size() * sizeof(wchar_t));
        check(RegGetValueW(HKEY_CURRENT_USER, path.c_str(), name, RRF_RT_REG_SZ, nullptr, value.data(), &bytes));
        value.resize(bytes / sizeof(wchar_t));
        if (!value.empty() && value.back() == L'\0') value.pop_back();
        return value;
    }

    void write(const wchar_t *subkey, const wchar_t *name, const std::wstring &value) {
        HKEY handle{};
        check(RegCreateKeyExW(HKEY_CURRENT_USER, key(subkey).c_str(), 0, nullptr, REG_OPTION_NON_VOLATILE,
                              KEY_SET_VALUE, nullptr, &handle, nullptr));
        auto result = RegSetValueExW(handle, name, 0, REG_SZ, reinterpret_cast<const BYTE *>(value.c_str()),
                                    static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t)));
        RegCloseKey(handle);
        check(result);
    }

    void erase() { check(RegDeleteTreeW(HKEY_CURRENT_USER, registry::root)); }
    void notify() { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, nullptr, nullptr); }
};

// Compare paths as Windows strings. A lookup must not try to open another
// program's executable (it might even be a remote share).
bool samePath(const std::wstring &path, const std::wstring &other) {
    if (path.size() != other.size()) return false;
    const auto size = static_cast<int>(path.size());
    return CompareStringOrdinal(path.data(), size, other.data(), size, TRUE) == CSTR_EQUAL;
}

std::wstring thisInstallation(const UserKeys &keys) {
    const auto binary = executablePath().wstring();
    const auto stored = keys.read(L"", registry::owner);
    return stored && samePath(binary, *stored) ? *stored : binary;
}
} // namespace

static void installHandler() {
    UserKeys keys;
    registry::install(keys, executablePath().wstring());
}

void unregisterEngine() {
    UserKeys keys;
    registry::uninstall(keys, thisInstallation(keys));
}

static bool currentHandler() {
    const UserKeys keys;
    const auto binary = thisInstallation(keys);
    if (!registry::active(keys, binary)) return false;
    // A user override in Windows' default apps can supersede the Classes entry.
    std::wstring path(32768, L'\0');
    auto count = static_cast<DWORD>(path.size());
    if (AssocQueryStringW(ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE, L"simmaster-engine", L"open", path.data(), &count)
        != S_OK || !count) return false;
    path.resize(std::char_traits<wchar_t>::length(path.c_str()));
    return samePath(binary, path);
}
#elif defined(__APPLE__)
namespace {
struct Release {
    void operator()(CFTypeRef ref) const { CFRelease(ref); }
};

template<class T>
auto scopedCF(T value) {
    return std::unique_ptr<std::remove_pointer_t<T>, Release>(value);
}

struct Application {
    fs::path path;
    std::unique_ptr<std::remove_pointer_t<CFURLRef>, Release> url;
};

Application application() {
    const auto engine = executablePath();
    const auto path = engine.parent_path() / "SimMaster Engine.app";
    const auto launcher = path / "Contents/MacOS/SimMaster Engine";
    if (engine.filename() != "SimMaster.Engine" || !fs::is_regular_file(launcher) ||
        fs::canonical(launcher) != launcher || access(launcher.c_str(), X_OK))
        throw std::runtime_error("请将 SimMaster Engine.app 和 SimMaster.Engine 放在同一目录");
    auto url = scopedCF(CFURLCreateFromFileSystemRepresentation(
        nullptr, reinterpret_cast<const UInt8 *>(path.c_str()), path.native().size(), true));
    auto bundle = scopedCF(url ? CFBundleCreate(nullptr, url.get()) : nullptr);
    const auto id = bundle ? CFBundleGetIdentifier(bundle.get()) : nullptr;
    if (!id || !CFEqual(id, CFSTR("org.simmaster.engine.launcher")))
        throw std::runtime_error("SimMaster Engine.app 无效");
    return {path, std::move(url)};
}
} // namespace

static void installHandler() {
    const auto app = application();
    const auto result = LSRegisterURL(app.url.get(), true);
    if (result != noErr) throw std::runtime_error("Launch Services 注册失败，错误码 " + to_string(result));
}

void unregisterEngine() {
    // Launch Services has no public LSUnregisterURL. Remove only this bundle,
    // leaving other installed copies and the user's global preferences intact.
    run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
        {"-u", utf8(application().path)}, 5s);
}

static bool currentHandler() {
    auto uri = scopedCF(CFURLCreateWithBytes(nullptr, reinterpret_cast<const UInt8 *>(launchUri),
                                            sizeof(launchUri) - 1, kCFStringEncodingUTF8, nullptr));
    if (!uri) return false;
    auto handler = scopedCF(LSCopyDefaultApplicationURLForURL(uri.get(), kLSRolesAll, nullptr));
    UInt8 path[PATH_MAX]{};
    return handler && CFURLGetFileSystemRepresentation(handler.get(), true, path, sizeof(path)) &&
           fs::equivalent(application().path, reinterpret_cast<const char *>(path));
}
#else
static xdg::Registration desktopHandler() {
    const auto home = std::getenv("HOME");
    return {
        xdg::userDirectory(std::getenv("XDG_DATA_HOME"), home, ".local/share"),
        xdg::userDirectory(std::getenv("XDG_CONFIG_HOME"), home, ".config"),
        utf8(executablePath()),
        [](const Strings &args) { return run("/usr/bin/xdg-mime", args, 5s); },
        [](const fs::path &path, string_view data) {
            // Keep existing user preferences private when replacing a MIME list.
            std::error_code ec;
            const auto before = fs::symlink_status(path, ec);
            const auto perms = !ec && fs::is_regular_file(before)
                ? std::optional<fs::perms>(before.permissions())
                : std::nullopt;
            atomicWrite(path, data, perms);
        },
    };
}

static void installHandler() { desktopHandler().install(); }
void unregisterEngine() { desktopHandler().uninstall(); }
static bool currentHandler() { return desktopHandler().active(); }
#endif

void registerEngine() {
    installHandler();
    if (!currentHandler()) throw std::runtime_error("请在系统中将此引擎设为 simmaster-engine 的默认应用");
}

bool engineRegistered() {
    // A failed read must never advertise an unverified browser wake target.
    try { return currentHandler(); }
    catch (const std::exception &) { return false; }
}
} // namespace sm::cli
