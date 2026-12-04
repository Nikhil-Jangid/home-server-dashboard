#!/usr/bin/env bash
# A laptop as a server: sudo ./extras/laptop/install.sh [options]
#   (no option)             never sleep (lid ignored, sleep/suspend/hibernate off) and, with a
#                           battery, power off cleanly at 15% instead of draining flat
#   --check-lid             watch the lid sensor for 20 seconds, to see whether it reports at all
#   --lid-display           also turn the screen off while the lid is closed (needs a working sensor)
#   --screen-timeout[=SEC]  also turn the screen off after SEC seconds without a key press (default
#                           60); for laptops whose lid sensor never reports a close
#   --uninstall             undo everything this script did
set -euo pipefail
cd "$(dirname "$0")"
ROOT=${ROOT:-}   # tests install into a scratch directory
LOGIND=$ROOT/etc/systemd/logind.conf.d/50-server-lid.conf
UPOWER=$ROOT/etc/UPower/UPower.conf
UPOWER_BAK=$ROOT/etc/UPower/UPower.conf.before-laptop-server
LID_SH=$ROOT/usr/local/bin/lid-display.sh
LID_ACPI=$ROOT/etc/acpi/events/lid-display
LID_UNIT=$ROOT/etc/systemd/system/lid-display.service
GRUB_D=$ROOT/etc/default/grub.d/90-screen-timeout.cfg
LID_GLOB=${LID_GLOB:-/proc/acpi/button/lid/*/state}
POWER_DIR=${POWER_DIR:-/sys/class/power_supply}
SLEEP_UNITS="sleep.target suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target"

step() { echo; echo "== $*"; }
die() { echo "$*" >&2; exit 1; }
# Edit a file in place, keeping its owner and mode (works with GNU and BSD sed).
edit() { local f=$1; shift; sed "$@" "$f" > "$f.tmp" && cat "$f.tmp" > "$f" && rm -f "$f.tmp"; }

MODE=install LID=0 BLANK=""
for a in "$@"; do
    case "$a" in
        --check-lid) MODE=check ;;
        --lid-display) LID=1 ;;
        --screen-timeout) BLANK=60 ;;
        --screen-timeout=*) BLANK=${a#*=} ;;
        --uninstall) MODE=uninstall ;;
        *) die "unknown option: $a" ;;
    esac
done
case "$BLANK" in ''|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]|[1-9][0-9][0-9][0-9]) ;; *) die "--screen-timeout takes seconds, e.g. --screen-timeout=60" ;; esac
[ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || die "run with sudo"

lid_state() { { cat $LID_GLOB 2>/dev/null || true; } | awk '{print $2; exit}'; }

check_lid() {
    step "lid sensor"
    if [ -z "$(lid_state)" ]; then
        echo "This machine has no lid sensor that Linux can see."
        echo "Use --screen-timeout to turn the screen off when idle."
        return
    fi
    echo "Now: $(lid_state). Close the lid for a few seconds, then open it (watching for 20 s) ..."
    seen=""
    for _ in $(seq 1 40); do
        s=$(lid_state); case " $seen " in *" $s "*) ;; *) seen="$seen $s"; echo "  lid: $s" ;; esac
        sleep 0.5
    done
    case "$seen" in
        *closed*) echo "The sensor works: --lid-display will turn the screen off with the lid." ;;
        *) echo "The sensor never reported 'closed'. Some laptops (and some BIOS versions) don't tell"
           echo "Linux about the lid, so no lid script can react to it. Use --screen-timeout instead." ;;
    esac
}

has_battery() {
    local p
    for p in "$POWER_DIR"/*; do
        [ "$(cat "$p/type" 2>/dev/null)" = Battery ] && [ "$(cat "$p/scope" 2>/dev/null)" != Device ] && return 0
    done
    return 1
}

never_sleep() {
    step "never sleep"
    install -d "$(dirname "$LOGIND")"
    printf '%s\n' '# A server: closing the lid must not suspend it.' '[Login]' \
        'HandleLidSwitch=ignore' 'HandleLidSwitchExternalPower=ignore' 'HandleLidSwitchDocked=ignore' > "$LOGIND"
    # shellcheck disable=SC2086
    systemctl mask -q $SLEEP_UNITS
    echo "lid ignored; $SLEEP_UNITS masked"
    echo "(logind reads the lid setting at its next start; sleep is already blocked now)"
}

battery_shutdown() {
    step "battery: power off cleanly at 15%"
    if ! has_battery; then echo "no battery: skipped"; return; fi
    command -v upower >/dev/null || apt-get install -y -qq upower >/dev/null
    [ -f "$UPOWER" ] || die "$UPOWER not found"
    [ -f "$UPOWER_BAK" ] || cp "$UPOWER" "$UPOWER_BAK"
    edit "$UPOWER" -E 's/^#?UsePercentageForPolicy=.*/UsePercentageForPolicy=true/;
               s/^#?PercentageLow=.*/PercentageLow=30/; s/^#?PercentageCritical=.*/PercentageCritical=20/;
               s/^#?PercentageAction=.*/PercentageAction=15/; s/^#?CriticalPowerAction=.*/CriticalPowerAction=PowerOff/'
    grep -E '^(UsePercentageForPolicy|PercentageAction|CriticalPowerAction)=' "$UPOWER"
    systemctl restart upower.service
}

lid_display() {
    step "screen off with the lid"
    [ -n "$(lid_state)" ] || die "no lid sensor found; use --screen-timeout instead"
    command -v acpid >/dev/null || apt-get install -y -qq acpid >/dev/null
    install -m 755 lid-display.sh "$LID_SH"
    install -d "$(dirname "$LID_ACPI")"
    install -m 644 lid-display.acpi "$LID_ACPI"
    install -m 644 lid-display.service "$LID_UNIT"
    systemctl daemon-reload
    systemctl enable -q lid-display.service
    systemctl restart acpid.service
    "$LID_SH"
    echo "installed. If closing the lid does nothing, run --check-lid."
}

screen_timeout() {
    step "screen off after $BLANK s without a key press"
    install -d "$(dirname "$GRUB_D")"
    printf '%s\n' "# Server: turn the built-in screen off after $BLANK s without keyboard input; any key wakes it." \
        "GRUB_CMDLINE_LINUX_DEFAULT=\"\$GRUB_CMDLINE_LINUX_DEFAULT consoleblank=$BLANK\"" > "$GRUB_D"
    update-grub 2>&1 | tail -1
    # Right away too (setterm counts minutes); the boot setting takes over from the next start.
    env TERM=linux setterm --blank $(( (BLANK + 59) / 60 )) < /dev/tty1 > /dev/tty1 2>/dev/null || true
    echo "on now and after every reboot"
}

uninstall() {
    step "undoing the laptop settings"
    rm -f "$LOGIND"
    # shellcheck disable=SC2086
    systemctl unmask -q $SLEEP_UNITS
    if [ -f "$UPOWER_BAK" ]; then mv "$UPOWER_BAK" "$UPOWER"; systemctl restart upower.service 2>/dev/null || true; fi
    systemctl disable -q lid-display.service 2>/dev/null || true
    rm -f "$LID_SH" "$LID_ACPI" "$LID_UNIT"
    systemctl daemon-reload
    systemctl restart acpid.service 2>/dev/null || true
    if [ -f "$GRUB_D" ]; then rm -f "$GRUB_D"; update-grub 2>&1 | tail -1; fi
    echo "done (the lid setting returns to normal at logind's next start, or reboot)"
}

case "$MODE" in
    check) check_lid; exit 0 ;;
    uninstall) uninstall; exit 0 ;;
esac
never_sleep
battery_shutdown
[ "$LID" = 1 ] && lid_display
[ -n "$BLANK" ] && screen_timeout
if [ "$LID" = 0 ] && [ -z "$BLANK" ]; then
    echo
    echo "The screen stays on. Run --check-lid to see which screen-off option fits this laptop."
fi
