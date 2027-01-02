#pragma once
#include <stdexcept>
#include <string>

namespace sm::cli::registry {
inline constexpr auto root = L"Software\\Classes\\simmaster-engine";
inline constexpr auto commandKey = L"shell\\open\\command";
inline constexpr auto owner = L"SimMaster.Engine";
inline constexpr auto description = L"URL:SimMaster Engine";

inline std::wstring command(const std::wstring &binary) {
    if (binary.empty() || binary.find_first_of(L"\"\r\n") != binary.npos)
        throw std::invalid_argument("引擎路径无效");
    // REG_SZ, not REG_EXPAND_SZ. ShellExecute inserts the one URL into %1.
    return L"\"" + binary + L"\" --protocol \"%1\"";
}

template<class Keys>
bool active(const Keys &keys, const std::wstring &binary) {
    return keys.read(L"", owner) == binary && keys.read(L"", L"URL Protocol") == L"" &&
           keys.read(L"shell", L"") == L"open" && keys.read(commandKey, L"") == command(binary);
}

template<class Keys>
void install(Keys &keys, const std::wstring &binary) {
    const auto invoke = command(binary);
    const auto previous = keys.read(L"", owner);
    if (keys.exists() && (!previous || keys.read(commandKey, L"") != command(*previous)))
        throw std::runtime_error("其他应用已注册此引擎协议");
    try {
        keys.write(L"", owner, binary);
        keys.write(L"", L"", description);
        keys.write(L"", L"URL Protocol", L"");
        keys.write(L"DefaultIcon", L"", L"\"" + binary + L"\",0");
        keys.write(L"shell", L"", L"open");
        keys.write(commandKey, L"", invoke);
    } catch (...) {
        try {
            if (!previous) {
                if (keys.exists()) keys.erase();
            } else {
                keys.write(L"", owner, *previous);
                keys.write(L"", L"", description);
                keys.write(L"", L"URL Protocol", L"");
                keys.write(L"DefaultIcon", L"", L"\"" + *previous + L"\",0");
                keys.write(L"shell", L"", L"open");
                keys.write(commandKey, L"", command(*previous));
            }
        } catch (...) {}
        throw;
    }
    keys.notify();
}

template<class Keys>
void uninstall(Keys &keys, const std::wstring &binary) {
    if (!keys.exists()) return;
    if (keys.read(L"", owner) != binary || keys.read(commandKey, L"") != command(binary))
        throw std::runtime_error("当前协议指向其他应用或引擎目录");
    keys.erase();
    keys.notify();
}
} // namespace sm::cli::registry
