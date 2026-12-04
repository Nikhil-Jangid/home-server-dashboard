"""extras/ with no server: the scripts run in bash against a fake /sys, /proc and /etc in a scratch
directory, with curl, systemctl, mount and the rest replaced by stubs that log what would have happened.
Run: python3 -I -m unittest discover -s scripts -p 'test_*.py'
"""
import os
import shutil
import stat
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXTRAS = os.path.join(ROOT, "extras")
ALERTS = os.path.join(EXTRAS, "alerts", "server-alerts")
ALERTS_INSTALL = os.path.join(EXTRAS, "alerts", "install.sh")
SMARTD_HOOK = os.path.join(EXTRAS, "alerts", "smartd-ntfy")
LAPTOP_INSTALL = os.path.join(EXTRAS, "laptop", "install.sh")
LID_SH = os.path.join(EXTRAS, "laptop", "lid-display.sh")
MOUNT_GUARD = os.path.join(EXTRAS, "mount-guard", "mount-guard")

STUBS = {
    # Sends (with a Title header) go to $LOG/sent unless $LOG/send_fail exists; the internet
    # probe (no Title) fails while $LOG/offline exists.
    "curl": r'''t=""; for a; do case $a in "Title: "*) t=${a#Title: } ;; esac; done
if [ -n "$t" ]; then [ -e "$LOG/send_fail" ] && exit 7; echo "$t" >> "$LOG/sent"; exit 0; fi
[ -e "$LOG/offline" ] && exit 7; exit 0''',
    "systemctl": 'echo "systemctl $*" >> "$LOG/calls"',
    "journalctl": "exit 0",
    "apt-get": 'echo "apt-get $*" >> "$LOG/calls"',
    "update-grub": 'echo "update-grub" >> "$LOG/calls"',
    "setterm": "exit 0",
    "logger": 'echo "logger $*" >> "$LOG/calls"',
    "smartctl": "exit 0",
    "upower": "exit 0",
    "acpid": "exit 0",
    "hostname": "echo testbox",
    # mount-guard: "mount --bind SRC DST" swaps DST for a link to SRC; umount swaps it back.
    "findmnt": 'echo "$FAKE_HOST"',
    "mount": '[ "$1" = --bind ] && rmdir "$3" && ln -s "$2" "$3"',
    "umount": 'd=${@: -1}; [ -L "$d" ] && rm "$d" && mkdir "$d"; exit 0',
    "mountpoint": "exit 1",
    # chattr works on the inode, so the stubs key on the real path, not the bind-mount path.
    "chattr": r'''p=$(cd "$2" && pwd -P); if [ "$1" = +i ]; then echo "$p" >> "$LOG/locked"
else grep -vxF "$p" "$LOG/locked" > "$LOG/locked.new"; mv "$LOG/locked.new" "$LOG/locked"; fi''',
    "lsattr": r'''p=$(cd "$2" && pwd -P); if grep -qxF "$p" "$LOG/locked" 2>/dev/null; then echo "----i--------- $2"
else echo "-------------- $2"; fi''',
}


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, mode)


def read(path):
    with open(path) as f:
        return f.read()


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        self.log = os.path.join(self.d, "log")
        os.makedirs(self.log)
        self.bin = os.path.join(self.d, "bin")
        for name, body in STUBS.items():
            write(os.path.join(self.bin, name), "#!/bin/bash\n" + body + "\n", 0o755)
        self.env = {"PATH": self.bin + ":/usr/bin:/bin:/usr/sbin:/sbin", "LOG": self.log,
                    "HOME": self.d, "LANG": "C", "TZ": "UTC"}

    def p(self, *parts):
        return os.path.join(self.d, *parts)

    def run_sh(self, script, *args, env=None, stdin=subprocess.DEVNULL, timeout=30):
        return subprocess.run(["bash", script, *args], env={**self.env, **(env or {})}, stdin=stdin,
                              capture_output=True, text=True, timeout=timeout)

    def sent(self):
        path = os.path.join(self.log, "sent")
        return read(path).splitlines() if os.path.exists(path) else []

    def calls(self):
        path = os.path.join(self.log, "calls")
        return read(path) if os.path.exists(path) else ""


class ServerAlerts(Sandbox):
    """server-alerts against a fake machine. Defaults: no bond, no battery, no sensors, nothing in
    fstab, Tailscale off, online, and the same boot as last time."""

    def setUp(self):
        super().setUp()
        for d in ("net", "power", "thermal", "state"):
            os.makedirs(self.p(d))
        write(self.p("fstab"), "UUID=1 / ext4 defaults 0 1\nUUID=2 /boot/efi vfat defaults 0 1\n")
        write(self.p("mountinfo"), "22 1 8:2 / / rw - ext4 /dev/sda2 rw\n")
        write(self.p("uptime"), "100.00 50.00\n")
        write(self.p("boot_id"), "boot-a\n")
        write(self.p("state", "boot_id"), "boot-a\n")
        self.alerts_env = {
            "NTFY_TOPIC": "test-topic", "SYS_NET": self.p("net"), "POWER_DIR": self.p("power"),
            "UPOWER_CONF": self.p("UPower.conf"), "FSTAB": self.p("fstab"), "MOUNTINFO": self.p("mountinfo"),
            "UPTIME_FILE": self.p("uptime"), "BOOT_ID_FILE": self.p("boot_id"),
            "TEMP_GLOB": self.p("thermal", "*", "temp"), "STATE_DIRECTORY": self.p("state"),
            "DF_CMD": "cat " + self.p("df"), "TS_STATUS_CMD": "", "POLL": "0",
            "CHECK_EVERY": "0", "MAX_LOOPS": "1",
        }
        write(self.p("df"), "Use% Mounted on\n 40% /\n")

    def alerts(self, *args, **env):
        return self.run_sh(ALERTS, *args, env={**self.alerts_env, **env})

    def bond(self, active="eth0"):
        write(self.p("net", "bond0", "bonding", "slaves"), "eth0 wlan0\n")
        write(self.p("net", "bond0", "bonding", "primary"), "\n")
        write(self.p("net", "bond0", "bonding", "active_slave"), active + "\n")
        os.makedirs(self.p("net", "eth0"))
        os.makedirs(self.p("net", "wlan0", "wireless"))
        write(self.p("net", "wlan0", "bonding_slave", "mii_status"), "up\n")

    def battery(self, ac=1, pct=80):
        write(self.p("power", "AC", "type"), "Mains\n")
        write(self.p("power", "AC", "online"), f"{ac}\n")
        write(self.p("power", "BAT0", "type"), "Battery\n")
        write(self.p("power", "BAT0", "capacity"), f"{pct}\n")
        write(self.p("power", "mouse", "type"), "Battery\n")
        write(self.p("power", "mouse", "scope"), "Device\n")

    def test_test_flag_sends_one_message(self):
        r = self.alerts("--test")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.sent(), ["testbox: alerts are on"])

    def test_test_flag_fails_when_ntfy_is_unreachable(self):
        open(os.path.join(self.log, "send_fail"), "w").close()
        r = self.alerts("--test")
        self.assertEqual(r.returncode, 1)
        self.assertIn("could not reach", r.stderr)

    def test_refuses_to_start_without_a_topic(self):
        r = self.alerts(NTFY_TOPIC="")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("NTFY_TOPIC", r.stderr)

    def test_bare_machine_switches_checks_off_and_stays_quiet(self):
        r = self.alerts()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("bond: none", r.stdout)
        self.assertIn("battery: none", r.stdout)
        self.assertIn("Tailscale: off", r.stdout)
        self.assertIn("drives: 0 watched", r.stdout)
        self.assertEqual(self.sent(), [])

    def test_finds_the_bond_ports_and_the_system_battery(self):
        self.bond()
        self.battery()
        write(self.p("UPower.conf"), "[UPower]\nPercentageAction=15\n")
        r = self.alerts()
        self.assertIn("bond: bond0 (active eth0, Ethernet eth0, Wi-Fi wlan0)", r.stdout)
        self.assertIn("battery: 80%, power off at 15% | Tailscale: off | temperature: off", r.stdout)
        self.assertEqual(self.sent(), [])

    def test_failover_to_wifi_and_back(self):
        self.bond()
        proc = subprocess.Popen(["bash", ALERTS], env={**self.env, **self.alerts_env, "MAX_LOOPS": "0", "POLL": "0.1"},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(proc.kill)
        try:
            time.sleep(0.8)
            write(self.p("net", "bond0", "bonding", "active_slave"), "wlan0\n")
            self.wait_for(lambda: len(self.sent()) >= 1)
            write(self.p("net", "bond0", "bonding", "active_slave"), "eth0\n")
            self.wait_for(lambda: len(self.sent()) >= 2)
        finally:
            proc.kill()
            proc.wait()
        self.assertEqual(self.sent()[:2], ["testbox: Ethernet down, on Wi-Fi", "testbox: back on Ethernet"])

    def wait_for(self, cond, limit=10):
        end = time.time() + limit
        while time.time() < end:
            if cond():
                return
            time.sleep(0.1)
        self.fail(f"timed out; sent so far: {self.sent()}")

    def test_wifi_backup_down_while_on_ethernet(self):
        self.bond()
        write(self.p("net", "wlan0", "bonding_slave", "mii_status"), "down\n")
        self.alerts(WIFI_GRACE="0")
        self.assertEqual(self.sent(), ["testbox: no Wi-Fi backup"])

    def test_missing_drive_from_fstab(self):
        write(self.p("fstab"), read(self.p("fstab")) +
              "UUID=3 /mnt/data ext4 defaults,nofail 0 2\n"
              "UUID=4 /mnt/spare ext4 noauto 0 2\n"
              "UUID=5 none swap sw 0 0\n")
        r = self.alerts(MOUNT_GRACE="0")
        self.assertIn("drives: 1 watched", r.stdout)
        self.assertEqual(self.sent(), ["testbox: drive missing (/mnt/data)"])

    def test_mounted_drive_is_not_reported(self):
        write(self.p("fstab"), "UUID=3 /mnt/my\\040data ext4 defaults 0 2\n")
        write(self.p("mountinfo"), "30 1 8:17 / /mnt/my\\040data rw - ext4 /dev/sdb1 rw\n")
        self.alerts(MOUNT_GRACE="0")
        self.assertEqual(self.sent(), [])

    def test_watch_mounts_can_be_switched_off(self):
        write(self.p("fstab"), "UUID=3 /mnt/data ext4 defaults 0 2\n")
        r = self.alerts(MOUNT_GRACE="0", WATCH_MOUNTS="")
        self.assertIn("drives: 0 watched", r.stdout)
        self.assertEqual(self.sent(), [])

    def test_disk_almost_full(self):
        write(self.p("df"), "Use% Mounted on\n 40% /\n 93% /mnt/data\n")
        self.alerts()
        self.assertEqual(self.sent(), ["testbox: disk almost full"])

    def test_running_hot(self):
        write(self.p("thermal", "zone0", "temp"), "91000\n")
        write(self.p("thermal", "zone1", "temp"), "40000\n")
        self.alerts(TEMP_GRACE="0")
        self.assertEqual(self.sent(), ["testbox: running hot (91C)"])

    def test_started_on_battery(self):
        self.battery(ac=0, pct=64)
        self.alerts(SHUTDOWN_PCT="15")
        self.assertEqual(self.sent(), ["testbox: running on battery"])

    def test_reboot_is_reported_with_the_last_online_time(self):
        write(self.p("state", "boot_id"), "boot-old\n")
        write(self.p("state", "last_seen"), str(int(time.time()) - 600) + "\n")
        self.alerts()
        self.assertEqual(self.sent(), ["testbox: rebooted"])

    def test_tailscale_problem(self):
        write(self.p("ts.json"), '{"BackendState": "NeedsLogin", "Health": []}')
        self.alerts(TS_STATUS_CMD="cat " + self.p("ts.json"), TS_GRACE="0")
        self.assertEqual(self.sent(), ["testbox: Tailscale down"])

    def test_alerts_wait_in_the_outbox_while_offline(self):
        write(self.p("df"), "Use% Mounted on\n 95% /\n")
        open(os.path.join(self.log, "offline"), "w").close()
        self.alerts()
        self.assertEqual(self.sent(), [])
        self.assertEqual(len(os.listdir(self.p("state", "outbox"))), 1)
        os.remove(os.path.join(self.log, "offline"))
        write(self.p("df"), "Use% Mounted on\n 40% /\n")
        self.alerts()
        self.assertEqual(self.sent(), ["testbox: disk almost full"])
        self.assertEqual(os.listdir(self.p("state", "outbox")), [])


class SmartdHook(Sandbox):
    def hook(self, conf="NTFY_TOPIC=t\n", **env):
        write(self.p("alerts.conf"), conf)
        return self.run_sh(SMARTD_HOOK, env={"SERVER_ALERTS_CONF": self.p("alerts.conf"),
                                             "SMARTD_NTFY_FOREGROUND": "1", **env})

    def test_test_message(self):
        self.hook(SMARTD_FAILTYPE="EmailTest", SMARTD_DEVICE="all drives")
        self.assertEqual(self.sent(), ["testbox: drive health alerts are on"])

    def test_drive_problem(self):
        self.hook(SMARTD_FAILTYPE="CurrentPendingSector", SMARTD_DEVICE="/dev/sdb")
        self.assertEqual(self.sent(), ["testbox: drive problem on /dev/sdb"])

    def test_hot_drive(self):
        self.hook(SMARTD_FAILTYPE="Temperature", SMARTD_DEVICE="/dev/sdb")
        self.assertEqual(self.sent(), ["testbox: drive too hot (/dev/sdb)"])

    def test_silent_without_a_topic(self):
        r = self.hook(conf="NTFY_TOPIC=\n", SMARTD_FAILTYPE="EmailTest")
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.sent(), [])


STOCK = "DEVICESCAN -d removable -n standby -m root -M exec /usr/share/smartmontools/smartd-runner\n"


class AlertsInstall(Sandbox):
    def setUp(self):
        super().setUp()
        self.root = self.p("root")
        for d in ("etc/systemd/system", "usr/local/bin"):
            os.makedirs(os.path.join(self.root, d))
        self.smartd = os.path.join(self.root, "etc", "smartd.conf")
        write(self.smartd, "# stock\n" + STOCK)

    def install(self, *args):
        return self.run_sh(ALERTS_INSTALL, *args, env={"ROOT": self.root, "SMARTD_NTFY_FOREGROUND": "1"})

    def test_first_run_creates_a_private_config_and_stops(self):
        r = self.install()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("set NTFY_TOPIC", r.stderr)
        conf = os.path.join(self.root, "etc", "server-alerts.conf")
        self.assertEqual(stat.S_IMODE(os.stat(conf).st_mode), 0o600)
        self.assertFalse(os.path.exists(os.path.join(self.root, "usr/local/bin/server-alerts")))

    def test_install_and_uninstall(self):
        conf = os.path.join(self.root, "etc", "server-alerts.conf")
        write(conf, "NTFY_TOPIC=abc\n")
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.access(os.path.join(self.root, "usr/local/bin/server-alerts"), os.X_OK))
        self.assertTrue(os.path.exists(os.path.join(self.root, "etc/smartmontools/run.d/20ntfy")))
        self.assertIn("-s S/../../7/03 -W 0,0,55", read(self.smartd))
        self.assertEqual(self.sent(), ["testbox: alerts are on", "testbox: drive health alerts are on"])
        self.assertIn("systemctl enable -q server-alerts.service", self.calls())

        r = self.install("--uninstall")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(read(self.smartd), "# stock\n" + STOCK)
        self.assertFalse(os.path.exists(os.path.join(self.root, "usr/local/bin/server-alerts")))
        self.assertTrue(os.path.exists(conf), "the user's settings are kept")

    def test_a_customised_smartd_conf_is_left_alone(self):
        write(os.path.join(self.root, "etc", "server-alerts.conf"), "NTFY_TOPIC=abc\n")
        mine = "/dev/sda -a -m root -M exec /usr/share/smartmontools/smartd-runner\n"
        write(self.smartd, mine)
        self.install()
        self.assertEqual(read(self.smartd), mine)

    def test_nothing_starts_when_the_test_message_fails(self):
        write(os.path.join(self.root, "etc", "server-alerts.conf"), "NTFY_TOPIC=abc\n")
        open(os.path.join(self.log, "send_fail"), "w").close()
        r = self.install()
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("enable", self.calls())


UPOWER = """[UPower]
UsePercentageForPolicy=false
PercentageLow=20
PercentageCritical=5
PercentageAction=2
CriticalPowerAction=HybridSleep
"""


class LaptopInstall(Sandbox):
    def setUp(self):
        super().setUp()
        self.root = self.p("root")
        os.makedirs(os.path.join(self.root, "etc/systemd/system"))
        os.makedirs(os.path.join(self.root, "usr/local/bin"))
        self.upower = os.path.join(self.root, "etc/UPower/UPower.conf")
        write(self.upower, UPOWER)
        write(self.p("power", "BAT0", "type"), "Battery\n")
        write(self.p("lid", "LID0", "state"), "state:      open\n")
        self.laptop_env = {"ROOT": self.root, "POWER_DIR": self.p("power"),
                           "LID_GLOB": self.p("lid", "*", "state")}

    def laptop(self, *args, **env):
        return self.run_sh(LAPTOP_INSTALL, *args, env={**self.laptop_env, **env})

    def test_never_sleep_and_power_off_at_15(self):
        r = self.laptop()
        self.assertEqual(r.returncode, 0, r.stderr)
        logind = read(os.path.join(self.root, "etc/systemd/logind.conf.d/50-server-lid.conf"))
        self.assertIn("HandleLidSwitch=ignore", logind)
        self.assertIn("HandleLidSwitchExternalPower=ignore", logind)
        self.assertIn("systemctl mask -q sleep.target suspend.target hibernate.target", self.calls())
        up = read(self.upower)
        for line in ("UsePercentageForPolicy=true", "PercentageAction=15", "CriticalPowerAction=PowerOff"):
            self.assertIn(line, up)
        self.assertIn("--check-lid", r.stdout)

    def test_no_battery_leaves_upower_alone(self):
        shutil.rmtree(self.p("power"))
        os.makedirs(self.p("power"))
        self.laptop()
        self.assertEqual(read(self.upower), UPOWER)

    def test_screen_timeout_writes_the_boot_setting(self):
        self.laptop("--screen-timeout=90")
        cfg = read(os.path.join(self.root, "etc/default/grub.d/90-screen-timeout.cfg"))
        self.assertIn("consoleblank=90", cfg)
        self.assertIn("update-grub", self.calls())

    def test_bad_timeout_is_refused(self):
        r = self.laptop("--screen-timeout=soon")
        self.assertNotEqual(r.returncode, 0)

    def test_lid_display_needs_a_lid_sensor(self):
        shutil.rmtree(self.p("lid"))
        r = self.laptop("--lid-display")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--screen-timeout", r.stderr)

    def test_lid_display_installs_the_acpi_hook(self):
        os.makedirs(os.path.join(self.root, "etc/acpi/events"))
        r = self.laptop("--lid-display", LID_GLOB=self.p("lid", "*", "state"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("action=/usr/local/bin/lid-display.sh",
                      read(os.path.join(self.root, "etc/acpi/events/lid-display")))
        self.assertIn("systemctl enable -q lid-display.service", self.calls())

    def test_uninstall_restores_everything(self):
        self.laptop("--screen-timeout")
        self.laptop("--uninstall")
        self.assertEqual(read(self.upower), UPOWER)
        self.assertFalse(os.path.exists(os.path.join(self.root, "etc/systemd/logind.conf.d/50-server-lid.conf")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "etc/default/grub.d/90-screen-timeout.cfg")))
        self.assertIn("systemctl unmask -q sleep.target", self.calls())


class LidDisplay(Sandbox):
    def lid(self, state):
        write(self.p("lid", "LID0", "state"), f"state:      {state}\n")
        write(self.p("bl", "intel_backlight", "bl_power"), "0\n")
        write(self.p("tty"), "")
        self.run_sh(LID_SH, env={"LID_GLOB": self.p("lid", "*", "state"),
                                 "BACKLIGHT_GLOB": self.p("bl", "*", "bl_power"), "TTY": self.p("tty")})
        return read(self.p("bl", "intel_backlight", "bl_power")).strip()

    def test_closed_turns_the_backlight_off(self):
        self.assertEqual(self.lid("closed"), "4")

    def test_open_turns_it_on(self):
        self.assertEqual(self.lid("open"), "0")


class MountGuard(Sandbox):
    def setUp(self):
        super().setUp()
        self.host = self.p("host")
        os.makedirs(os.path.join(self.host, "mnt", "data"))
        os.makedirs(os.path.join(self.host, "mnt", "full"))
        write(os.path.join(self.host, "mnt", "full", "stray.mkv"), "x")
        write(self.p("fstab"), f"UUID=1 / ext4 defaults 0 1\nUUID=2 {self.host}/mnt/data ext4 nofail 0 2\n")

    def guard(self, *args):
        return self.run_sh(MOUNT_GUARD, *args, env={"MOUNT_GUARD_TEST": "1", "FAKE_HOST": self.host,
                                                    "FSTAB": self.p("fstab"), "TMPDIR": self.d})

    def test_lock_status_unlock(self):
        data = os.path.join(self.host, "mnt", "data")
        self.assertIn("NOT locked", self.guard("status", data).stdout)
        r = self.guard("lock", data)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"{data}: locked", r.stdout)
        self.assertIn(f"{data}: locked", self.guard("status", data).stdout)
        self.assertIn("already locked", self.guard("lock", data).stdout)
        self.assertIn(f"{data}: unlocked", self.guard("unlock", data).stdout)
        self.assertIn("NOT locked", self.guard("status", data).stdout)

    def test_refuses_a_folder_with_files_in_it(self):
        r = self.guard("lock", os.path.join(self.host, "mnt", "full"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("has files in it", r.stdout)
        self.assertFalse(os.path.exists(os.path.join(self.log, "locked")))

    def test_defaults_to_the_fstab_drives(self):
        r = self.guard("lock")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), f"{self.host}/mnt/data: locked")

    def test_relative_paths_and_unknown_commands_are_refused(self):
        self.assertIn("full path", self.guard("lock", "mnt/data").stdout)
        self.assertEqual(self.guard("wipe").returncode, 2)


if __name__ == "__main__":
    unittest.main()
