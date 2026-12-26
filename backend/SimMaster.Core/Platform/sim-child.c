#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <unistd.h>

// ChildProcessGuard starts us from a persistent thread. Keep the same PID when
// entering the child and close the race where its parent exits before prctl.
int main(int argc, char **argv) {
    if (argc < 3) return 2;
    char *end;
    const long parent = strtol(argv[1], &end, 10);
    if (*end || parent < 1) return 2;
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) {
        perror("sim-child: prctl");
        return 1;
    }
    if (getppid() != parent) return 1;
    execvp(argv[2], argv + 2);
    perror("sim-child: exec");
    return 1;
}
