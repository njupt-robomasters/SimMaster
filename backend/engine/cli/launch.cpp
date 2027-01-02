#include "launch.hpp"
#include <cerrno>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include <system_error>
#ifdef _WIN32
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#else
#include <fcntl.h>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#ifdef __APPLE__
#include <crt_externs.h>
#else
extern char **environ;
#endif
#endif

namespace sm::cli {
#ifdef _WIN32
bool desktopLaunch() {
    if (const char *ci = std::getenv("CI"); ci && *ci) return false;
    for (DWORD id : {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE}) {
        HANDLE h = GetStdHandle(id);
        if (!h || h == INVALID_HANDLE_VALUE) continue;
        DWORD type = GetFileType(h);
        if (type == FILE_TYPE_PIPE || type == FILE_TYPE_DISK) return false;
    }
    // Explorer creates a new console for a console-subsystem executable. A
    // command processor in the same console, however, owns an interactive CLI.
    DWORD ids[2]{};
    const auto count = GetConsoleProcessList(ids, 2);
    return count ? count == 1 && ids[0] == GetCurrentProcessId() : !GetConsoleWindow();
}

void backgroundLaunch() {
    // Never hide a terminal shared with another process.
    if (desktopLaunch()) {
        if (const auto console = GetConsoleWindow()) ShowWindow(console, SW_HIDE);
    }
    FreeConsole();
}

void openWebPage() {
    const std::wstring page(webPage, webPage + sizeof(webPage) - 1);
    SHELLEXECUTEINFOW request{};
    request.cbSize = sizeof(request);
    request.fMask = SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC;
    request.lpVerb = L"open";
    request.lpFile = page.c_str();
    request.nShow = SW_SHOWNORMAL;
    const auto apartment = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (FAILED(apartment) && apartment != RPC_E_CHANGED_MODE)
        throw std::system_error(apartment, std::system_category(), "无法初始化浏览器启动服务");
    const bool launched = ShellExecuteExW(&request) != FALSE;
    const auto error = GetLastError();
    if (SUCCEEDED(apartment)) CoUninitialize();
    if (!launched) throw std::system_error(error, std::system_category(), "无法打开 SimMaster 网页");
}
#else
bool desktopLaunch() {
    if (isatty(STDIN_FILENO) || isatty(STDOUT_FILENO) || isatty(STDERR_FILENO)) return false;
    if (const char *ci = std::getenv("CI"); ci && *ci) return false;
#ifndef __APPLE__
    const char *display = std::getenv("DISPLAY");
    const char *wayland = std::getenv("WAYLAND_DISPLAY");
    if ((!display || !*display) && (!wayland || !*wayland)) return false;
#endif
    for (int fd : {STDIN_FILENO, STDOUT_FILENO, STDERR_FILENO}) {
        struct stat st{};
        if (fstat(fd, &st) == 0 && (S_ISFIFO(st.st_mode) || S_ISREG(st.st_mode))) return false;
    }
    return true;
}

void backgroundLaunch() {
    if (getpgrp() != getpid() && setsid() == -1) throw std::system_error(errno, std::generic_category(), "setsid");
    const int nullDevice = open("/dev/null", O_RDWR);
    if (nullDevice == -1) throw std::system_error(errno, std::generic_category(), "/dev/null");
    for (int stream = STDIN_FILENO; stream <= STDERR_FILENO; ++stream) {
        if (dup2(nullDevice, stream) != -1) continue;
        const int error = errno;
        if (nullDevice > STDERR_FILENO) close(nullDevice);
        throw std::system_error(error, std::generic_category(), "无法重定向后台输出");
    }
    if (nullDevice > STDERR_FILENO) close(nullDevice);
}

void openWebPage() {
#ifdef __APPLE__
    char opener[] = "/usr/bin/open";
    auto environment = *_NSGetEnviron();
#else
    char opener[] = "/usr/bin/xdg-open";
    auto environment = environ;
#endif
    std::string page(webPage);
    char *args[]{opener, page.data(), nullptr};
    // xdg-open may live for the lifetime of the browser. It must not block
    // the engine loop or be killed by the engine's regular child supervisor.
    pid_t pid{};
    posix_spawn_file_actions_t actions;
    int error = posix_spawn_file_actions_init(&actions);
    if (error) throw std::system_error(error, std::generic_category(), opener);
#ifdef __APPLE__
    posix_spawnattr_t attributes;
    error = posix_spawnattr_init(&attributes);
    if (!error) {
        error = posix_spawnattr_setflags(&attributes, POSIX_SPAWN_CLOEXEC_DEFAULT);
        for (int fd = STDIN_FILENO; fd <= STDERR_FILENO && !error; ++fd)
            error = posix_spawn_file_actions_addinherit_np(&actions, fd);
        if (!error) error = posix_spawn(&pid, opener, &actions, &attributes, args, environment);
        posix_spawnattr_destroy(&attributes);
    }
#else
#if defined(__GLIBC__) && defined(_GNU_SOURCE)
#if __GLIBC_PREREQ(2, 34)
    error = posix_spawn_file_actions_addclosefrom_np(&actions, STDERR_FILENO + 1);
#endif
#endif
    if (!error) error = posix_spawn(&pid, opener, &actions, nullptr, args, environment);
#endif
    posix_spawn_file_actions_destroy(&actions);
    if (error) throw std::system_error(error, std::generic_category(), opener);
    std::thread([pid] {
        while (waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {}
    }).detach();
}
#endif
} // namespace sm::cli
