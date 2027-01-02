#pragma once

// wsl.exe --exec receives fixed programs and separate arguments. No command
// interpolation, environment forwarding, guest-side executable or daemon.
namespace sm::usbip::script {
// systemd-socket-activate runs independently of PID 1. Inetd mode hands the
// accepted Linux TCP fd to this shell as fd 0/1. The short-lived process must
// do the import and sysfs write itself so vhci takes a reference to that fd.
inline constexpr auto importSocket = R"SH(
set -efu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
dir=$1
mkdir "$dir/client" || exit 1
trap 'touch "$dir/failed"' EXIT
bus=$2 hs=$3 ss=$4
case $bus in [1-8]) id=$((48+bus));; *) exit 1;; esac
printf '\001\021\200\003\000\000\000\0001-%s' "$bus"
printf '\000%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29
set -- $(od -An -v -tu1 -N320)
test "$#" -eq 320
test "$1 $2 $3 $4 $5 $6 $7 $8" = '1 17 0 3 0 0 0 0'
shift 264
test "$1 $2 $3 $4" = "49 45 $id 0"
shift 32
test "$1 $2 $5 $6 $9 ${10} ${11}" = '0 0 0 0 0 0 0'
num=$(($3*256+$4)) dev=$(($7*256+$8)) speed=${12}
test "$num" -gt 0 && test "$dev" -gt 0 || exit 1
case $speed in 1|2|3) port=$hs;; 5|6) port=$ss;; *) exit 1;; esac
test "$port" -ge 0
printf '%s 0 %s %s\n' "$port" "$((num*65536+dev))" "$speed" > /sys/devices/platform/vhci_hcd.0/attach
trap - EXIT
printf '%s\n' "$port" > "$dir/result"
)SH";

// Keep the control pipe separate from the binary wire. Only announce readiness
// once the listener owns the selected loopback endpoint. Bound both timeouts.
inline constexpr auto listen = R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
command -v systemd-socket-activate >/dev/null || { echo 'Missing systemd-socket-activate' >&2; exit 1; }
dir=$(mktemp -d /run/simmaster-usbip.XXXXXXXX)
pid=
cleanup() {
    if test -n "$pid"; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
    rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
systemd-socket-activate --listen="127.0.0.1:$1" --accept --inetd -- \
    /usr/bin/timeout -k 1 6 /bin/sh -c "$2" sm-usbip "$dir" "$3" "$4" "$5" &
pid=$!
ready=0
i=0
while test "$i" -lt 300; do
    if test -s "$dir/result"; then printf 'USB_PORT %s\n' "$(cat "$dir/result")"; exit 0; fi
    if test -f "$dir/failed"; then echo 'USB/IP import failed' >&2; exit 1; fi
    if ! kill -0 "$pid" 2>/dev/null; then
        if test "$ready" = 0; then echo USB_BIND_FAILED; exit 0; fi
        echo 'USB/IP listener stopped' >&2
        exit 1
    fi
    if test "$ready" = 0; then
        for fd in /proc/"$pid"/fd/*; do
            test -S "$fd" || continue
            inode=$(readlink "$fd") || continue
            if awk -v port="$(printf '%04X' "$1")" -v inode="$inode" \
                '$2=="0100007F:" port && $4=="0A" && "socket:[" $10 "]"==inode {ok=1} END {exit !ok}' /proc/net/tcp
            then echo USB_READY; ready=1; break; fi
        done
    fi
    i=$((i+1))
    sleep 0.05
done
echo 'USB/IP reverse connection timeout' >&2
exit 1
)SH";

inline constexpr auto discover = R"SH(
PATH=/usr/sbin:/usr/bin:/sbin:/bin
d=/sys/bus/usb/devices/$1
test -d "$d" || exit 0
printf 'id %s:%s\n' "$(cat "$d/idVendor")" "$(cat "$d/idProduct")"
case $2 in
    u3v) printf 'usb %s %s\n' "$(cat "$d/busnum")" "$(cat "$d/devnum")";;
    serial) for i in "$d/$1":*; do
        for n in "$i"/tty/ttyACM*; do test -d "$n" && printf 'node %s %s\n' "${n##*/}" "${i##*.}"; done
    done;;
    uvc) for n in "$d/$1":*/video4linux/video*; do
        test -d "$n" && printf 'node %s %s\n' "${n##*/}" "$(cat "$n/index" 2>/dev/null || echo 999)"
    done;;
esac
exit 0
)SH";
inline constexpr auto modules = R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
for m do
    name=$(printf '%s' "$m" | tr - _)
    test -d "/sys/module/$name" || modprobe "$m"
done
)SH";
inline constexpr auto permissions = R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
if test -S /run/udev/control && command -v udevadm >/dev/null; then udevadm settle --timeout=2; fi
for n do
    i=0
    while ! test -c "$n" && test "$i" -lt 25; do i=$((i+1)); sleep 0.02; done
    test -c "$n"
    test ! -L "$n"
    chmod 0666 "$n"
done
)SH";
// Target prefixes (/dev/video*, /dev/ttyACM*) must stay synchronized with usbip_nodes.cpp:validTarget().
inline constexpr auto linkNode = R"SH(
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
)SH";
inline constexpr auto unlinkNode = R"SH(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
test -L "$1" || exit 0
actual=$(readlink "$1")
test -z "$2" || test "$2" = "$actual" || exit 0
case "$actual" in /dev/video*) id=${actual#/dev/video};; /dev/ttyACM*) id=${actual#/dev/ttyACM};; *) exit 0;; esac
case "$id" in ''|*[!0-9]*) exit 0;; esac
rm -- "$1"
echo removed
)SH";
} // namespace sm::usbip::script
