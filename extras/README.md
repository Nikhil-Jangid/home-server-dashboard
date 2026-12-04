# Optional extras

Small add-ons for a home server, separate from the dashboard: `setup.sh` never installs them, and each one
is turned on with its own command and removed with `--uninstall`. Run the commands from the project
folder. They are written for Ubuntu and Debian, like the dashboard.

- [Phone alerts](#phone-alerts): a notification when the network, power, a drive or the temperature needs you
- [Drive health alerts](#drive-health-alerts): smartd's early warnings about a failing drive, on your phone
- [A laptop as a server](#a-laptop-as-a-server): never sleep, screen off, clean shutdown on low battery
- [Mount guard](#mount-guard): stop a missing USB drive from filling up your system drive
- [Recommended settings](#recommended-settings): SSH, firewall, Docker ports, logs and drives

## Phone alerts

`server-alerts` is a small background service that sends notifications to your phone through
[ntfy](https://ntfy.sh), a free push-notification app (use the public server or host your own).

| You get a message when | and again when |
|---|---|
| a network bond moves from Ethernet to Wi-Fi | it is back on Ethernet |
| the bond's Wi-Fi backup has been down for 5 minutes while Ethernet works | the backup is back |
| the internet was down for a minute or more | (one message once it is back, with how long it was out) |
| the server restarted | (one message, with when it was last online) |
| Tailscale has been broken for 3 minutes while the internet works | it is connected again |
| the power is cut (laptop battery) | power is back; plus every 10% of battery, a warning before the low-battery shutdown, and the shutdown itself |
| a drive that should be mounted has been missing for 2 minutes | it is mounted again |
| a drive is over 90% full | it is back under 85% |
| the CPU has been at 85 °C or more for 2 minutes | it is back under 75 °C |

It finds the bond, the battery, Tailscale, the temperature sensors and your drives (every drive in
`/etc/fstab` that mounts at boot) by itself, and switches off the checks for anything the machine doesn't
have. Messages that can't be sent while the internet is down wait on disk and arrive, in order, once it is
back. It runs as an unprivileged, sandboxed systemd service.

1. Install the ntfy app on your phone.
2. Run:

   ```sh
   sudo ./extras/alerts/install.sh
   ```

   It asks for a topic name and suggests a random one. **Anyone who knows the topic can read your alerts
   and send you fake ones**, so treat it like a password. Subscribe to the same topic in the app. Setup
   sends a test message and only starts the service if it arrived.

Settings are in `/etc/server-alerts.conf` (readable only by root). Restart after a change:
`sudo systemctl restart server-alerts`. Watch what it does with `journalctl -u server-alerts -f`.

**Know when the server is dead, too.** A server that has lost power or crashed can't send anything. Set
`HC_URL` in the settings to a free check from [healthchecks.io](https://healthchecks.io) (or similar): the
server pings it every minute, and that service alerts you when the pings stop.

Remove: `sudo ./extras/alerts/install.sh --uninstall`.

## Drive health alerts

`smartd` (from smartmontools) reads the health data that drives keep about themselves and can warn you
before a drive fails. By default it writes to a local mailbox nobody reads; the alerts installer adds a
hook that sends its warnings to the same ntfy topic instead:

- **Drive problem on /dev/sdX** (urgent): sectors that failed or can't be read, a failed self-test and so
  on, with "copy anything important off this drive soon".
- **Drive too hot**: the drive reached 55 °C.

It is installed together with the phone alerts (skip it with `--no-smartd`). On a stock
`/etc/smartd.conf` it also adds a short self-test every Sunday at 03:00 and the 55 °C limit; a
`smartd.conf` you have changed is left as it is.

**Drives behind USB adapters.** smartd often can't talk to them until you tell it how, and a USB drive
that appears a few seconds into boot can stop smartd from starting. For each one, add a line above the
`DEVICESCAN` line in `/etc/smartd.conf`, using the drive's name from `ls /dev/disk/by-id/`:

```
/dev/disk/by-id/usb-Example_Drive_0123456789-0:0 -d removable -d sat -a -n standby -s S/../../7/03 -W 0,0,55 -m root -M exec /usr/share/smartmontools/smartd-runner
```

`-d sat` is how most USB adapters pass the health data through, and `-d removable` lets smartd start
without the drive. Check a drive by hand with `sudo smartctl -d sat -H /dev/sdX`, then
`sudo systemctl restart smartmontools`.

## A laptop as a server

An old laptop makes a quiet, low-power server with a built-in battery as a UPS. Out of the box, though, it
goes to sleep when you close the lid and drains the battery flat in a power cut.

```sh
sudo ./extras/laptop/install.sh
```

- **Never sleeps.** Closing the lid does nothing, and sleep, suspend and hibernate are switched off, so
  nothing can put the server to sleep by accident.
- **Powers off cleanly at 15% battery** (with a battery), instead of dying mid-write at 0%. The phone
  alerts tell you as the battery runs down. If the BIOS has an option like "power on when AC is
  connected", turn it on, and the server starts by itself when the power comes back.

**Turning the screen off.** First find out whether Linux can see the lid at all:

```sh
sudo ./extras/laptop/install.sh --check-lid
```

and close and open the lid while it watches.

- **The sensor works:** `sudo ./extras/laptop/install.sh --lid-display` turns the screen and its backlight
  off while the lid is closed (`lid-display.sh`, run by acpid on every lid event).
- **The lid sensor never reports "closed":** this happens on some laptops and BIOS versions, and then no
  lid script can help. Use `sudo ./extras/laptop/install.sh --screen-timeout` instead: the screen turns
  off after 60 seconds without a key press (`--screen-timeout=300` for 5 minutes), lid open or closed, and
  any key wakes it.

Remove: `sudo ./extras/laptop/install.sh --uninstall`.

## Mount guard

When a USB drive is unplugged or fails, its mount folder (say `/mnt/media`) becomes an ordinary empty folder
on your system drive. Downloaders, media servers and backups keep writing there, and quietly fill the
system drive until the server stops working.

The guard locks that empty folder (`chattr +i`), so those writes fail instead. When the drive is mounted,
it sits on top of the folder and works normally: the lock is on the folder underneath, not on the drive.
The drives can stay mounted while you do this.

```sh
sudo install -m 755 extras/mount-guard/mount-guard /usr/local/sbin/mount-guard
sudo mount-guard status          # every drive in /etc/fstab, or name folders: mount-guard status /mnt/media
sudo mount-guard lock
sudo mount-guard unlock /mnt/media
```

It refuses to lock a folder that has files in it (they were written while the drive was away: move them
onto the drive first). Lock a new mount folder after you add it to `/etc/fstab`.

## Recommended settings

Not scripts, because the right values depend on your network. Each one is a few commands.

### Try risky changes with an automatic undo

A wrong firewall or SSH setting can lock you out of a server that has no screen. Before such a change,
schedule its undo; once you've checked you can still log in, from a **new** terminal, cancel it:

```sh
sudo systemd-run --on-active=300 --unit=undo-firewall ufw --force disable   # undo in 5 minutes
# ... make the change, check from a new terminal ...
sudo systemctl stop undo-firewall.timer                                     # keep it
```

### SSH: keys only, no root login

Only once **every** device you log in from has its key in `~/.ssh/authorized_keys`:

```sh
printf '%s\n' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin no' \
  | sudo tee /etc/ssh/sshd_config.d/01-keys-only.conf
sudo sshd -t && sudo systemctl reload ssh
```

The file name starts with `01` because sshd uses the first value it reads, and some installs ship a
`50-cloud-init.conf` that turns passwords back on. The dashboard's web terminal doesn't use SSH, so it keeps
working either way. Use the automatic undo above, with
`sudo systemd-run --on-active=300 --unit=undo-ssh sh -c 'rm /etc/ssh/sshd_config.d/01-keys-only.conf; systemctl reload ssh'`.

### fail2ban: slow down password guessing

```sh
sudo apt install fail2ban
printf '%s\n' '[DEFAULT]' 'ignoreip = 127.0.0.1/8 ::1 192.168.1.0/24 100.64.0.0/10' 'bantime = 1h' \
  'findtime = 10m' 'maxretry = 5' 'backend = systemd' '[sshd]' 'enabled = true' \
  | sudo tee /etc/fail2ban/jail.d/local.conf
sudo systemctl restart fail2ban
```

Put your own home network in `ignoreip` (`ip -4 route` shows it), so a typo at home never bans you;
`100.64.0.0/10` is Tailscale.

### Firewall, and Docker's ports

Allow your home network and Tailscale, refuse everything else:

```sh
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from 192.168.1.0/24          # your home network
sudo ufw allow in on tailscale0
sudo ufw allow 41641/udp                     # lets Tailscale connect directly instead of through a relay
sudo ufw enable                              # with the automatic undo above
```

**Docker ignores this.** Ports that containers publish (`-p 8080:80`) are forwarded before UFW looks at
them, so a firewall that says "deny" still lets everyone reach them. Docker checks one chain of its own
first, `DOCKER-USER`. Add this to the end of `/etc/ufw/after.rules` (with your network and the adapter
your traffic arrives on, from `ip -br link`), then `sudo ufw reload`:

```
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A DOCKER-USER -i tailscale0 -j RETURN
-A DOCKER-USER -s 192.168.1.0/24 -j RETURN
-A DOCKER-USER -s 172.16.0.0/12 -j RETURN
-A DOCKER-USER -i enp3s0 -m conntrack --ctstate NEW -j DROP
-A DOCKER-USER -j RETURN
COMMIT
```

`172.16.0.0/12` lets containers reach each other. If your internet provider gives you IPv6, also allow your
home IPv6 prefix (`ip -6 route`); it can change, so check it again if devices at home lose access.

### Keep the logs from filling the drive

```sh
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=500M\n' | sudo tee /etc/systemd/journald.conf.d/size.conf
sudo systemctl restart systemd-journald
```

### Data drives

- **`noatime`**: add it to each data drive's options in `/etc/fstab` (`defaults,noatime,nofail`). Without
  it, every file read also writes the time it was read. `nofail` lets the server boot without the drive.
- **Head parking on laptop hard drives**: many park their heads after a few seconds idle, and a server wakes
  them all day, wearing them out (watch `Load_Cycle_Count` in `sudo smartctl -A /dev/sdX`). Stop it with
  `sudo hdparm -B 254 /dev/sdX`, and make it last across reboots in `/etc/hdparm.conf`:

  ```
  /dev/disk/by-id/ata-Example_Drive_0123456789 {
      apm = 254
  }
  ```

  Not every USB adapter passes this through; `hdparm` says so when it doesn't.

### Wi-Fi backup of a bond: power saving off

A Wi-Fi card that dozes off to save power is slow to take over when the cable fails:

```sh
sudo nmcli con modify bond0-wifi 802-11-wireless.powersave 2
```

(`bond0-wifi` is the connection name from the [bond setup](../README.md#optional-ethernet-with-wi-fi-as-a-backup).)
