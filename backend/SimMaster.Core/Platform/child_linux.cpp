#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <sys/prctl.h>
#include <unistd.h>

// Preserve PID, inherited pipes, cwd and argv when replacing this launcher.
int main(int argc, char **argv) {
    if (argc < 3) return 2;
    const auto expectedParent = std::strtol(argv[1], nullptr, 10);
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) {
        std::perror("PR_SET_PDEATHSIG");
        return 125;
    }
    // The parent may have exited between fork and prctl.
    if (getppid() != expectedParent) return 125;
    execvp(argv[2], argv + 2);
    std::perror(argv[2]);
    return 126;
}
