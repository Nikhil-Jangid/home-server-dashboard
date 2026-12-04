#!/bin/bash
# Lid closed: blank the console and switch the screen's backlight off. Lid open: turn both back on.
# acpid runs this on every lid event (/etc/acpi/events/lid-display) and lid-display.service once at
# boot. The server keeps running either way: logind ignores the lid and sleep is switched off.
# Only works on laptops whose lid sensor reports to Linux; check with: cat /proc/acpi/button/lid/*/state
LID_GLOB=${LID_GLOB:-/proc/acpi/button/lid/*/state}
BACKLIGHT_GLOB=${BACKLIGHT_GLOB:-/sys/class/backlight/*/bl_power}
TTY=${TTY:-/dev/tty1}
STATE=$(cat $LID_GLOB 2>/dev/null)
if [[ "$STATE" == *closed* ]]; then
    env TERM=linux setterm --blank force < "$TTY" > "$TTY" 2>/dev/null
    for b in $BACKLIGHT_GLOB; do [ -w "$b" ] && echo 4 > "$b"; done   # 4 = powered down
    logger -t lid-display "lid closed: screen off"
else
    for b in $BACKLIGHT_GLOB; do [ -w "$b" ] && echo 0 > "$b"; done   # 0 = on
    env TERM=linux setterm --blank poke < "$TTY" > "$TTY" 2>/dev/null
    logger -t lid-display "lid open: screen on"
fi
exit 0
