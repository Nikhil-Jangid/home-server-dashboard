# home-server-dashboard

One page that shows your home server at a glance: CPU, memory, temperatures, every drive, network
traffic, a GPU if there is one, every Docker container, the errors your server has logged, Quick Launch
tiles that open the web apps you run, and a web terminal into your own account that works well on a phone. Install it with a single
`sudo ./setup.sh`. It finds your drives, network adapters and containers by itself. Nothing to edit unless you want to.

> **Read this first**
>
> - **It needs port 80.** The dashboard is served on port 80. If anything already uses port 80 (another web
>   server, a NAS or home-server panel, Pi-hole ...), move that service to another port, **reboot**, and then
>   run setup. Setup checks this first and stops without changing anything if port 80 is taken.
> - **Plain http on your home network.** On the local addresses (`http://your-server/`) the page, and the
>   web terminal's password and everything you type into it, cross your Wi-Fi **unencrypted**. Anyone on the
>   same network who listens could read them. If your server is on [Tailscale](https://tailscale.com), its
>   tailnet address is encrypted end to end; use that one when you can. Never forward port 80 to the internet.
> - **The page itself has no login.** Anyone who can reach it on your home network or tailnet sees what it
>   shows (stats, container names, journal warnings, your Quick Launch tiles). Only the web terminal has a
>   password. Requests from public internet addresses are refused.

## Requirements

- Ubuntu 24.04 or newer, or Debian 12 or newer, with systemd (a normal server install).
- A normal user account with sudo. The web terminal logs into this account.
- Port 80 free (see above).
- Optional: Docker (containers and Quick Launch tiles), Tailscale (encrypted access from anywhere).

Setup installs what it needs from your distribution (Caddy, ttyd, pipx, and dmidecode for the Memory card's
slot details), plus Glances 4.5.8 with pipx.
Nothing is downloaded at runtime and nothing phones home.

## Install

As your normal user (not root):

```sh
git clone https://github.com/Nikhil-Jangid/home-server-dashboard.git
cd home-server-dashboard
sudo ./setup.sh
```

No git? Download the ZIP from GitHub (Code > Download ZIP), unpack it in your home folder, `cd` into it and
run `sudo bash setup.sh`.

Setup asks once for a **terminal password** (12+ characters). It is stored only as a scrypt hash, and later
runs never ask again. To change it: `sudo ./setup.sh --rotate-terminal-password`.

When it finishes, it prints every address that works, for example:

```
The dashboard opens at:
  http://my-server/
  http://my-server.local/
  http://192.168.1.20/
  http://my-server.tailnet-name.ts.net/   (your tailnet)
SETUP COMPLETE
```

## Addresses

- **On your home network:** `http://<server name>/`, `http://<server name>.local/` (when avahi is running),
  or `http://<server IP>/`.
- **On Tailscale:** if the server is on a tailnet, `http://<tailnet name>/` works with no extra setup, and the
  connection is encrypted by Tailscale. If Tailscale Serve is not in use on the server yet, setup offers to
  also serve the dashboard at `https://<tailnet name>/`. If Serve already serves something else, setup leaves
  it alone. Tailscale problems never stop setup; if the tailnet address does not answer, setup prints what it
  found (Tailscale status, the address, the error, firewall hints) and finishes the local install.
- The page answers only to this server's own names and addresses, and only to devices on private networks
  (home LAN ranges, link-local, Tailscale). Anything else is refused. This also blocks DNS-rebinding attacks
  from websites you visit.

## Make it yours

Setup creates three plain-text files in `~/.config/home-server-dashboard/` from commented templates. Edit them
with any editor, no sudo needed. The dashboard picks up changes within a minute. Setup and updates never
overwrite them. If a file has a mistake, the dashboard names it above the Quick Launch tiles.

### `~/.config/home-server-dashboard/quicklaunch`: extra tiles

Every running container that publishes a port already gets a tile with an **Open** button. Use this file to
rename one, change its port, or add tiles for things that are not containers:

```ini
# a service on this server, by port
[Router admin]
port = 8443
desc = the box under the desk

# a container (by name or the first 4+ characters of its ID), with a custom name and port
[Photos]
container = immich_server
port = 2283
desc = family photos
```

**Open** goes to `http://<the address you opened the dashboard on>:<port>`. A port-only tile shows whether
the port answers; a container tile shows the container's status.

### `~/.config/home-server-dashboard/ignore`: hide containers

One container per line: its name, its compose service name (`web` in `myapp-web-1`), or the first 4+
characters of its ID. Hidden containers leave the Containers table and get no Quick Launch tile.

```
watchtower
a1b2c3d4
```

### `~/.config/home-server-dashboard/mutes`: quiet journal noise

The Errors panel shows warnings and errors from your server's journal. Each `[section]` here hides matching
lines by `source` (the program) and/or `pattern` (a regular expression). Real errors are never hidden. It
ships with a few common Ubuntu noise rules; delete them to see those lines again.

```ini
[my-noisy-app]
source = my-app
pattern = retrying in \d+s
```

Theme, error filters, the Quick Launch order (drag the tiles) and the drive the Storage card shows are set in
the page itself. The order and the drive are remembered per browser.

## Optional: Ethernet with Wi-Fi as a backup

If your server has both an Ethernet port and Wi-Fi, Linux can pair them into one connection (a **bond**):
traffic uses the cable, and if the cable or switch fails it moves to Wi-Fi within a second and back once
the cable returns. The server keeps one IP address throughout, so nothing that connects to it notices.

The dashboard needs no setup for this. When a bond exists, the Network card highlights the link carrying
traffic (accent colour and a dot), dims the standby link, and strikes through a link with no connection.
Hover a name to see its role.

Bonding is built into the Linux kernel. These steps use NetworkManager (`nmcli`), which Ubuntu Desktop and
many server installs already use: if `nmcli general` prints a status, you have it. Do this **at the server's
own keyboard and screen, not over SSH**, because the network restarts during step 4.

1. Find your adapter names and your current connection:

   ```sh
   ip -br link          # e.g. enp3s0 (Ethernet) and wlp2s0 (Wi-Fi)
   nmcli -t -f NAME,DEVICE connection show --active
   ```

2. Create the bond and add both adapters to it. `fail_over_mac=active` is required, because Wi-Fi cards can't
   take on another adapter's hardware address:

   ```sh
   sudo nmcli con add type bond ifname bond0 con-name bond0 \
     bond.options "mode=active-backup,fail_over_mac=active,miimon=100"
   sudo nmcli con add type ethernet ifname enp3s0 con-name bond0-eth master bond0
   sudo nmcli con add type wifi ifname wlp2s0 con-name bond0-wifi master bond0 \
     ssid "Your Wi-Fi name" wifi-sec.key-mgmt wpa-psk wifi-sec.psk "your Wi-Fi password"
   ```

3. Give the bond a fixed address (use your own network's values). With `fail_over_mac=active`, the bond's
   hardware address changes with the active link, so a router handing out addresses by DHCP could give the
   server a different IP after a failover:

   ```sh
   sudo nmcli con modify bond0 ipv4.method manual ipv4.addresses 192.168.1.20/24 \
     ipv4.gateway 192.168.1.1 ipv4.dns "1.1.1.1 8.8.8.8"
   ```

4. Switch over. Turn off the old connections from step 1 so they don't fight the bond, then start it:

   ```sh
   sudo nmcli con modify "Wired connection 1" connection.autoconnect no   # your names from step 1
   sudo nmcli con up bond0
   ```

5. Prefer Ethernet. Without this, whichever link comes up first at boot (often Wi-Fi) keeps the job. A small
   NetworkManager hook sets the preference every time the bond comes up:

   ```sh
   sudo tee /etc/NetworkManager/dispatcher.d/50-bond0-primary >/dev/null <<'EOF'
   #!/bin/sh
   # Prefer the Ethernet port as the active bond0 link; Wi-Fi stays as the backup.
   case "$1" in bond0|enp3s0) ;; *) exit 0 ;; esac
   case "$2" in up|pre-up) ;; *) exit 0 ;; esac
   P=/sys/class/net/bond0/bonding/primary
   [ -w "$P" ] && echo enp3s0 > "$P"
   exit 0
   EOF
   sudo chmod 755 /etc/NetworkManager/dispatcher.d/50-bond0-primary
   sudo /etc/NetworkManager/dispatcher.d/50-bond0-primary bond0 up
   ```

   Replace `enp3s0` (twice) with your Ethernet name. Don't put `primary=` in `bond.options` instead: on
   Ubuntu, NetworkManager saves its settings through netplan, which rejects that value and can leave the
   server **without a network after the next reboot**. After any network change, `sudo netplan generate`
   printing nothing means the saved settings are valid.

6. Check it: `cat /proc/net/bonding/bond0` should show `Currently Active Slave: enp3s0` with both links
   `MII Status: up`. Unplug the cable to watch it move to Wi-Fi, and plug it back in to watch it return.

To undo: `sudo nmcli con delete bond0 bond0-eth bond0-wifi`,
`sudo rm /etc/NetworkManager/dispatcher.d/50-bond0-primary`, then turn your old connection back on with
`sudo nmcli con modify "Wired connection 1" connection.autoconnect yes` and
`sudo nmcli con up "Wired connection 1"`.

## Optional extras

The [`extras/`](extras/README.md) folder has add-ons that `setup.sh` never installs; each one is a single
command to turn on and `--uninstall` to remove:

- **Phone alerts** through ntfy when the bond fails over, the internet or Tailscale drops, the power is cut,
  a drive goes missing or fills up, or the CPU runs hot, plus smartd's warnings about a failing drive.
- **A laptop as a server**: never sleeps, turns the screen off (even when the lid sensor doesn't work) and
  powers off cleanly on low battery.
- **Mount guard**: stops a missing USB drive from filling up your system drive.
- **Recommended settings** for SSH, the firewall (including Docker's ports, which skip it), logs and drives.

## The terminal

Works with a keyboard and mouse, and is made to be usable on a phone or tablet too:

- **Move the cursor:** tap where you want it, or hold the space bar and slide.
- **Paste:** hold a finger on the line you are typing. Several lines wait for Enter instead of running at once.
- **Keys your phone lacks:** Esc, Tab, Ctrl, arrows, `^C | / - ~`, Home and End sit under the terminal. Hold an
  arrow or backspace to repeat it.
- **Full-screen programs** such as `nano`, `vim`, `htop` and `less` work, including taps and swipes.
- **Copy** takes the output of the last command; **Latest** jumps back down after you scrolled up.
- **Your session stays alive** when the phone locks or the connection drops. The page reconnects by itself, asks for
  the terminal password again and shows what you missed. It ends when you type `exit`, after 24 hours with nobody
  connected, or when the terminal service or the server restarts. One device at a time: opening it on another moves
  it there. This needs Linux 6.5 or newer; on Debian 12's standard kernel each connection gets a new shell.

On a phone, use the browser's **Add to Home Screen** to open the dashboard like an app.

## Updating

```sh
cd home-server-dashboard && git pull && sudo ./setup.sh
```

ZIP users: unpack the new ZIP over the old folder and run `sudo ./setup.sh` again. Your files in
`~/.config/home-server-dashboard/` and your terminal password are kept. The version is shown at the bottom
of the page.

Installed Docker or Tailscale after the dashboard? Run `sudo ./setup.sh` again.

## Custom domain or your own reverse proxy

Not automated. The dashboard is plain http on port 80 of this server. To put it behind your own domain:

1. Point your proxy (or a site block in `deploy/Caddyfile`) at `http://127.0.0.1:7682` for the page and
   `http://127.0.0.1:7681` for `/term/ws` and `/term/token`. Keep the `forward_auth` check from `deploy/Caddyfile`
   in front of the terminal paths.
2. Allow the new name: in `deploy/units/dash-events.service`, add `--allowed-host your.domain` to the end of the
   `ExecStart` line.
3. Run `sudo ./setup.sh` again. These are local edits to the project folder, so `git pull` will ask you to
   commit or stash them.

Only do this behind HTTPS and some form of access control. The page includes a shell into your account.

## Uninstall

```sh
sudo systemctl disable --now ttyd-dash.service dash-events.service glances-web.service
sudo rm /etc/systemd/system/ttyd-dash.service /etc/systemd/system/dash-events.service /etc/systemd/system/glances-web.service
sudo systemctl daemon-reload
sudo cp /etc/caddy/Caddyfile.orig /etc/caddy/Caddyfile && sudo systemctl restart caddy   # or: sudo apt remove caddy
sudo rm -rf /opt/home-server-dashboard /etc/home-server-dashboard
sudo userdel hsd-glances
rm -rf ~/.config/home-server-dashboard ~/.local/state/home-server-dashboard
```

If you enabled HTTPS on Tailscale through setup, turn it off with `sudo tailscale serve reset` (this clears all
Serve settings on the server). Setup masks the ttyd package's own `ttyd.service` (it runs a root login);
`sudo systemctl unmask ttyd.service` undoes that.

## How it works

- **Caddy** on port 80 serves everything and checks the Host name before it lets anything reach the terminal.
- **dash-events** (Python, standard library only, 127.0.0.1:7682) serves the page, reads your three files,
  streams the journal's warnings and errors, and passes system stats through from Glances, plus which link
  of a network bond is active (from `/proc/net/bonding`, which Glances doesn't report). It keeps the last few
  minutes of samples so the graphs open already filled, and reads the memory slots once per start with
  `dmidecode` (as root, before it drops to your account; serial numbers are never read). Boards without that
  data, such as most ARM boards, just show no slot details.
- **Glances** (127.0.0.1:61208) collects CPU, memory, drives, network, sensors, GPU and Docker stats. It runs
  as its own system user (`hsd-glances`) from a root-owned install in `/opt/home-server-dashboard`, because it is
  the only part that may read Docker.
- **ttyd** (127.0.0.1:7681) runs the web terminal behind its own scrypt login with a retry throttle. After the
  login, `term/session_keeper.py` keeps the shell running between connections; only the terminal service can reach it.

The backends listen only on 127.0.0.1. dash-events and Glances run under systemd sandboxing; the terminal is
deliberately not sandboxed, because after its login it is your normal shell. Developers: run all tests
with `bash scripts/check.sh` (needs Node 20+ and Python 3.11+).

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE): free for personal and other non-commercial use; not for
commercial use. The software is provided as-is, without warranty of any kind, and the author is not liable
for anything that happens from using it. Back up what matters and read what a script does before you run it
with sudo.
