#!/usr/bin/env bash
# Phone alerts for the server: sudo ./extras/alerts/install.sh
#   --no-smartd   skip the drive-health (smartd) part
#   --uninstall   remove everything this script added
# Safe to run again: it keeps your /etc/server-alerts.conf and updates the rest.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=${ROOT:-}   # tests install into a scratch directory
CONF=$ROOT/etc/server-alerts.conf
BIN=$ROOT/usr/local/bin/server-alerts
UNIT=$ROOT/etc/systemd/system/server-alerts.service
HOOK=$ROOT/etc/smartmontools/run.d/20ntfy
SMARTD_CONF=$ROOT/etc/smartd.conf
SMARTD_BAK=$ROOT/etc/smartd.conf.before-server-alerts
STOCK='DEVICESCAN -d removable -n standby -m root -M exec /usr/share/smartmontools/smartd-runner'
TUNED='DEVICESCAN -d removable -n standby -s S/../../7/03 -W 0,0,55 -m root -M exec /usr/share/smartmontools/smartd-runner'

step() { echo; echo "== $*"; }
die() { echo "$*" >&2; exit 1; }
# Edit a file in place, keeping its owner and mode (works with GNU and BSD sed).
edit() { local f=$1; shift; sed "$@" "$f" > "$f.tmp" && cat "$f.tmp" > "$f" && rm -f "$f.tmp"; }

SMARTD=1 MODE=install
for a in "$@"; do
    case "$a" in
        --no-smartd) SMARTD=0 ;;
        --uninstall) MODE=uninstall ;;
        *) die "unknown option: $a (use --no-smartd or --uninstall)" ;;
    esac
done
[ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || die "run with sudo"

uninstall() {
    step "removing server-alerts"
    systemctl disable --now server-alerts.service 2>/dev/null || true
    rm -f "$UNIT" "$BIN" "$HOOK"
    systemctl daemon-reload
    if [ -f "$SMARTD_BAK" ]; then
        mv "$SMARTD_BAK" "$SMARTD_CONF"
        systemctl restart smartmontools.service 2>/dev/null || true
        echo "restored your original $SMARTD_CONF"
    fi
    rm -rf "$ROOT/var/lib/private/server-alerts" "$ROOT/var/lib/server-alerts"
    echo "removed. Your settings are still in $CONF; delete it with: sudo rm $CONF"
}

need_topic() {
    if [ ! -f "$CONF" ]; then
        install -m 600 alerts.conf.example "$CONF"
        echo "created $CONF"
    fi
    chmod 600 "$CONF"
    # shellcheck disable=SC1090
    topic=$(. "$CONF" 2>/dev/null; echo "${NTFY_TOPIC:-}")
    if [ -z "$topic" ] && [ -t 0 ]; then
        suggestion="alerts-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
        echo "Pick a ntfy topic: a long random name works like a password."
        read -r -p "Topic [$suggestion]: " topic
        topic=${topic:-$suggestion}
        case "$topic" in *[!A-Za-z0-9_-]*) die "use only letters, digits, - and _ in the topic" ;; esac
        edit "$CONF" "s/^NTFY_TOPIC=.*/NTFY_TOPIC=$topic/"
    fi
    [ -n "$topic" ] || die "set NTFY_TOPIC in $CONF (sudo nano $CONF), then run this again"
    echo "topic: $topic (subscribe to it in the ntfy app)"
}

install_alerts() {
    step "server-alerts service"
    command -v curl >/dev/null || apt-get install -y -qq curl >/dev/null
    need_topic
    install -m 755 server-alerts "$BIN"
    install -m 644 server-alerts.service "$UNIT"
    set -a
    # shellcheck disable=SC1090
    . "$CONF"
    set +a
    "$BIN" --test || die "the test message was not delivered; nothing started"
    systemctl daemon-reload
    systemctl enable -q server-alerts.service
    systemctl restart server-alerts.service
    sleep 2
    journalctl -u server-alerts.service --no-pager -q -o cat -n 3 || true
}

install_smartd() {
    step "drive health (smartd)"
    command -v smartctl >/dev/null || apt-get install -y -qq smartmontools >/dev/null
    install -d "$(dirname "$HOOK")"
    install -m 755 smartd-ntfy "$HOOK"
    # Stock Debian/Ubuntu line: add a short self-test every Sunday at 03:00 and an alert at 55C.
    # Any other line was written by you, so it is left alone.
    if grep -qxF "$STOCK" "$SMARTD_CONF" 2>/dev/null; then
        [ -f "$SMARTD_BAK" ] || cp "$SMARTD_CONF" "$SMARTD_BAK"
        edit "$SMARTD_CONF" "s#^$STOCK\$#$TUNED#"
        echo "weekly self-test and 55C alert added to $SMARTD_CONF (original saved)"
    elif ! grep -q 'smartd-runner' "$SMARTD_CONF" 2>/dev/null; then
        echo "note: no line in $SMARTD_CONF runs smartd-runner, so the hook won't be called."
        echo "      Add '-M exec /usr/share/smartmontools/smartd-runner' to your DEVICESCAN line."
    fi
    systemctl restart smartmontools.service
    SERVER_ALERTS_CONF="$CONF" SMARTD_FAILTYPE=EmailTest SMARTD_DEVICE="all drives" "$HOOK" || true
    echo "a 'drive health alerts are on' message is on its way"
}

if [ "$MODE" = uninstall ]; then uninstall; exit 0; fi
install_alerts
[ "$SMARTD" = 1 ] && install_smartd
step "done"
echo "Logs: journalctl -u server-alerts -f    Settings: $CONF    Remove: sudo $0 --uninstall"
