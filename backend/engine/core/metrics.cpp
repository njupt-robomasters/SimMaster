#include "metrics.hpp"
#include <sstream>
#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <psapi.h>
#elif defined(__APPLE__)
#include <libproc.h>
#include <mach/mach.h>
#include <arpa/inet.h>
#include <sys/proc_info.h>
#else
#include <unistd.h>
#endif
namespace sm {
namespace {
std::pair<uint64_t,uint64_t> systemTimes() {
#ifdef _WIN32
    FILETIME idle{}, kernel{}, user{};
    if (!GetSystemTimes(&idle,&kernel,&user)) return {};
    return {std::bit_cast<uint64_t>(idle),std::bit_cast<uint64_t>(kernel)+std::bit_cast<uint64_t>(user)};
#elif defined(__APPLE__)
    host_cpu_load_info_data_t info{};
    mach_msg_type_number_t count = HOST_CPU_LOAD_INFO_COUNT;
    if (host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, reinterpret_cast<host_info_t>(&info), &count) != KERN_SUCCESS) return {};
    uint64_t total = 0;
    for (auto tick : info.cpu_ticks) total += tick;
    return {info.cpu_ticks[CPU_STATE_IDLE],total};
#else
    std::ifstream input("/proc/stat");
    string key;
    input >> key;
    uint64_t idle = 0, total = 0;
    for (int i = 0; i < 8; ++i) {
        uint64_t ticks;
        if (!(input >> ticks)) return {};
        if (i == 3 || i == 4) idle += ticks;
        total += ticks;
    }
    return {idle,total};
#endif
}
uint64_t workingSet(int pid) {
#ifdef _WIN32
    auto process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|PROCESS_VM_READ,FALSE,pid);
    if (!process) return 0;
    PROCESS_MEMORY_COUNTERS stats{};
    GetProcessMemoryInfo(process,&stats,sizeof(stats));
    CloseHandle(process);
    return stats.WorkingSetSize;
#elif defined(__APPLE__)
    struct proc_taskinfo info{};
    proc_pidinfo(pid,PROC_PIDTASKINFO,0,&info,sizeof(info));
    return info.pti_resident_size;
#else
    std::ifstream file("/proc/" + to_string(pid) + "/statm");
    uint64_t total = 0, resident = 0;
    file >> total >> resident;
    return resident*sysconf(_SC_PAGESIZE);
#endif
}
}
void Metrics::sample(const std::vector<int> &children) {
    if (Clock::now() < next) return;
    auto [free, total] = systemTimes();
    if (elapsed && total > elapsed && free >= idle) cpu = std::clamp(100.-100.*(free-idle)/(total-elapsed),0.,100.);
    idle = free; elapsed = total;
    uint64_t bytes = 0;
    for (auto id : children) bytes += workingSet(id);
    memory = bytes ? bytes/1048576. : -1;
    next = Clock::now()+750ms;
}
void Metrics::append(Json &data) const {
    if (cpu >= 0) data["systemCpuPct"] = cpu;
    data["memoryMb"] = memory;
}
bool debugConnected(const std::set<int> &ports, [[maybe_unused]] const std::vector<int> &processes) {
    if (ports.empty()) return false;
#ifdef _WIN32
    ULONG size = 0;
    GetTcpTable(nullptr, &size, FALSE);
    for (int attempt = 0; attempt < 4; ++attempt) {
        Bytes data(size + 4096);
        ULONG capacity = static_cast<ULONG>(data.size());
        auto table = reinterpret_cast<MIB_TCPTABLE *>(data.data());
        const DWORD status = GetTcpTable(table, &capacity, FALSE);
        if (status == ERROR_INSUFFICIENT_BUFFER) {
            size = capacity;
            continue;
        }
        if (status != NO_ERROR) return false;
        for (DWORD i = 0; i < table->dwNumEntries; ++i) {
            const auto &row = table->table[i];
            if (row.dwState == MIB_TCP_STATE_ESTAB && ports.contains(ntohs(u_short(row.dwLocalPort)))) return true;
        }
        return false;
    }
    return false;
#elif defined(__linux__)
    auto scan = [&](const char *path) {
        std::ifstream file(path);
        if (!file) return false;
        string line;
        while (std::getline(file, line)) {
            std::istringstream row(line);
            string index, local, peer, state;
            if (!(row >> index >> local >> peer >> state) || state != "01") continue;
            int port = 0;
            const auto pos = local.rfind(':');
            if (pos != local.npos) std::from_chars(local.data() + pos + 1, local.data() + local.size(), port, 16);
            if (ports.contains(port)) return true;
        }
        return false;
    };
    return scan("/proc/net/tcp") || scan("/proc/net/tcp6");
#else
    // GDB belongs to the proxy and FastTcl belongs to the selected QEMU.
    for (auto pid : processes) {
        int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nullptr, 0);
        if (size <= 0) continue;
        std::vector<proc_fdinfo> files(size / sizeof(proc_fdinfo) + 8);
        size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files.data(), int(files.size() * sizeof(proc_fdinfo)));
        if (size <= 0) continue;
        files.resize(size / sizeof(proc_fdinfo));
        for (const auto &file : files) {
            if (file.proc_fdtype != PROX_FDTYPE_SOCKET) continue;
            socket_fdinfo info{};
            if (proc_pidfdinfo(pid, file.proc_fd, PROC_PIDFDSOCKETINFO, &info, sizeof(info)) != sizeof(info)) continue;
            if (info.psi.soi_kind != SOCKINFO_TCP) continue;
            if (info.psi.soi_proto.pri_tcp.tcpsi_state != TSI_S_ESTABLISHED) continue;
            const auto &tcp = info.psi.soi_proto.pri_tcp.tcpsi_ini;
            if (tcp.insi_fport && ports.contains(ntohs(uint16_t(tcp.insi_lport)))) return true;
        }
    }
#endif
    return false;
}
} // namespace sm
