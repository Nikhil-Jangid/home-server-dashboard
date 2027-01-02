#!/usr/bin/python3
"""Keeps the dashboard terminal's shell alive between connections.

    session_keeper.py attach          run by term_login.py after a successful login, on ttyd's pty
    session_keeper.py serve ...       the keeper itself, started by attach when there is no session yet

The keeper owns the shell's pty and the last RING_MAX bytes of its output. A client connects over a unix socket in a
0700 directory. Each side checks that the other runs as the same user and in the same systemd service (cgroup): the
dashboard's event service runs as this user too, sandboxed, and must not reach the shell or pose as it. One client at
a time: a new one takes over and the old one is told. The session ends when the shell exits, or after EXPIRE_S with nobody attached.

It never sees a password: term_login.py checks it on every connection, before attach runs, in another process.

If no session can be reached or started, attach becomes a plain shell that ends with its connection. That is always so
on kernels older than 6.5 (Debian 12), which cannot prove who is at the other end of the socket.
Exit status of attach: 0 = the session ended, moved or was left on purpose; 1 = the keeper vanished.

Single file, stdlib only, except that `serve` loads term_login.py beside it for exec_shell.
"""
import errno
import fcntl
import importlib.util
import os
import pty
import pwd
import re
import resource
import select
import signal
import socket
import stat
import struct
import sys
import termios
import time
import tty

RING_MAX = 256 * 1024
OUTBUF_MAX = 1024 * 1024     # unsent output for a slow client before the shell is made to wait
STALL_S = 30                 # a client that takes nothing for this long is dropped
EXPIRE_S = 24 * 3600
START_TIMEOUT_S = 5
FRAME_MAX = 64 * 1024
UNAVAILABLE = 75             # EX_TEMPFAIL

STATE_DIR = os.path.expanduser("~/.local/state/home-server-dashboard")
SOCK_NAME = "terminal-v1.sock"   # the number changes if the protocol does, so an old keeper is never misread

MARK = "\x1b]7337;dash-%s\x07"   # tells the page what happened; www/js/vt.js strips it
# Modes a program may have switched on before the part of the output that is still kept
MODES = ("1", "25", "1000", "1002", "1003", "1006", "1049", "2004")
_MODE_RE = re.compile(rb"\x1b\[\?([0-9;]{1,64})([hl])")


# ---------------------------------------------------------------- framing: type byte, 4-byte length, payload

def frame(kind, payload=b""):
    return kind + struct.pack(">I", len(payload)) + payload


class Frames:
    """Splits a byte stream into frames; raises ValueError on anything oversized."""

    def __init__(self, limit=FRAME_MAX):
        self.buf = bytearray()
        self.limit = limit

    def feed(self, data):
        self.buf += data
        out = []
        while len(self.buf) >= 5:
            n = struct.unpack(">I", self.buf[1:5])[0]
            if n > self.limit:
                raise ValueError("frame too large")
            if len(self.buf) < 5 + n:
                break
            out.append((bytes(self.buf[:1]), bytes(self.buf[5:5 + n])))
            del self.buf[:5 + n]
        return out


# ---------------------------------------------------------------- output history

class Ring:
    """The newest output, plus the terminal modes that were set by output already dropped."""

    def __init__(self, limit=RING_MAX):
        self.limit = limit
        self.data = bytearray()
        self.modes = {}              # mode -> bool, as of the start of self.data

    def add(self, chunk):
        self.data += chunk
        if len(self.data) <= self.limit + self.limit // 4:      # trim in steps, not on every read
            return
        cut = len(self.data) - self.limit
        nl = self.data.find(b"\n", cut, cut + 4096)             # start on a line, so no sequence is cut in half
        if nl >= 0:
            cut = nl + 1
        # A mode sequence that straddles the cut belongs to neither half: count it with the dropped part.
        self._scan(self.data[:cut + 70], cut)
        del self.data[:cut]

    def _scan(self, data, upto):
        for m in _MODE_RE.finditer(data):
            if m.start() < upto:
                self._apply(self.modes, m)

    @staticmethod
    def _apply(modes, m):
        for p in m.group(1).decode().split(";"):
            if p in MODES:
                modes[p] = m.group(2) == b"h"

    def now(self):
        modes = dict(self.modes)
        for m in _MODE_RE.finditer(self.data):
            self._apply(modes, m)
        return modes

    def replay(self):
        head = "".join("\x1b[?%s%s" % (p, "h" if on else "l") for p, on in self.modes.items() if on or p == "25")
        return head.encode() + bytes(self.data)


# ---------------------------------------------------------------- sockets

def peer(sock):
    """(pid, uid) of the other end, from the kernel. pid is None on macOS (tests only)."""
    if hasattr(socket, "SO_PEERCRED"):                          # Linux
        raw = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        return struct.unpack("3i", raw)[:2]
    raw = sock.getsockopt(0, 1, 76)                             # macOS: SOL_LOCAL, LOCAL_PEERCRED
    return None, struct.unpack("II", raw[:8])[1]


SO_PEERPIDFD = 77            # Linux 6.5+; not in the socket module


def peer_handle(sock):
    """A pidfd for the process at the other end. Unlike its pid, it can never come to mean another process."""
    return struct.unpack("i", sock.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD, 4))[0]


def supported():
    """Whether this kernel can identify a peer safely. Asked before a keeper is started, or it would never be joined."""
    if sys.platform != "linux":
        return True                                             # macOS: tests only
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    with a, b:
        try:
            os.close(peer_handle(a))
            return True
        except (OSError, struct.error):
            return False


def running(pidfd):
    return not select.select([pidfd], [], [], 0)[0]             # a pidfd becomes readable when its process exits


def cgroup(pid):
    with open("/proc/%s/cgroup" % pid, "rb") as f:
        return f.read()


def trusted(sock):
    """The same user and the same service as this process; anything unreadable is refused."""
    try:
        pid, uid = peer(sock)
        if uid != os.getuid():
            return False
        if pid is None:
            return True
        handle = peer_handle(sock)
        try:
            same = pid > 0 and cgroup(pid) == cgroup("self") != b""
            # Still running after the read, so the pid was its own all along and not reused by a login of ours.
            return same and running(handle)
        finally:
            os.close(handle)
    except (OSError, struct.error):
        return False


def private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise PermissionError("state directory is not ours")
    if stat.S_IMODE(st.st_mode) & 0o077:
        os.chmod(path, 0o700)


def set_size(fd, rows, cols):
    clamp = lambda n: max(1, min(1000, n))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", clamp(rows), clamp(cols), 0, 0))


def get_size(fd):
    try:
        rows, cols = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\0" * 8))[:2]
    except OSError:
        rows = cols = 0
    return (rows or 24, cols or 80)


# ---------------------------------------------------------------- the keeper

class Client:
    def __init__(self, sock, now):
        self.sock = sock
        self.frames = Frames()
        self.out = bytearray()
        self.progress = now          # when it last took output (or had none waiting)
        self.attached = False
        self.closing = False         # close once the rest of `out` is sent


class Keeper:
    def __init__(self, listener, master, *, expire_s=EXPIRE_S, clock=time.monotonic, ring=None, wake=None):
        self.listener = listener
        self.master = master
        self.ring = ring or Ring()
        self.clients = []
        self.current = None
        self.expire_s = expire_s
        self.clock = clock
        self.idle_since = clock()
        self.input = bytearray()
        self.over = False
        self.wake = wake             # readable when a child has exited

    def drop(self, c):
        if c in self.clients:
            self.clients.remove(c)
        if self.current is c:
            self.current = None
            self.idle_since = self.clock()
        c.sock.close()

    def finish(self, c, kind):
        """Tell a client why it is being let go, then close it."""
        c.out += frame(kind)
        c.closing = True
        if self.current is c:
            self.current = None
            self.idle_since = self.clock()

    def attach(self, c, rows, cols):
        if self.current is not None and self.current is not c:
            self.finish(self.current, b"T")
        self.current = c
        c.attached = True
        full = self.ring.now().get("1049", False)
        if full:
            # A full-screen program redraws everything when the size changes; make sure it does.
            set_size(self.master, max(1, rows - 1), cols)
        set_size(self.master, rows, cols)
        data = self.ring.replay()
        for i in range(0, len(data), FRAME_MAX):
            c.out += frame(b"O", data[i:i + FRAME_MAX])
        if full:
            try:
                os.killpg(os.tcgetpgrp(self.master), signal.SIGWINCH)
            except OSError:
                pass

    def on_frame(self, c, kind, payload):
        if kind in (b"H", b"W") and len(payload) == 4:
            rows, cols = struct.unpack(">HH", payload)
            if kind == b"H" and not c.attached:
                self.attach(c, rows, cols)
            elif kind == b"W" and c is self.current:
                set_size(self.master, rows, cols)
        elif kind == b"I" and c is self.current:
            self.input += payload
        elif kind not in (b"H", b"W", b"I"):
            raise ValueError("unknown frame")

    def step(self, timeout=None):
        """One round of I/O. Returns False when the session is over and every client has been told."""
        now = self.clock()
        if self.over and not any(c.out for c in self.clients):
            return False
        cur = self.current
        full = cur is not None and len(cur.out) > OUTBUF_MAX
        for c in list(self.clients):
            if c.out and now - c.progress > STALL_S:
                self.drop(c)
        if not self.over and self.current is None and now - self.idle_since >= self.expire_s:
            return False
        r = [self.listener] + [c.sock for c in self.clients if len(self.input) < FRAME_MAX]
        w = [c.sock for c in self.clients if c.out]
        if self.wake is not None:
            r.append(self.wake)
        if not self.over:
            if not full:
                r.append(self.master)
            if self.input:
                w.append(self.master)
        if timeout is None:
            timeout = 5 if w or self.over else max(1, min(60, self.expire_s))
        r, w, _ = select.select(r, w, [], timeout)
        if self.wake in r:
            os.read(self.wake, 512)
        if self.master in r:
            self.read_shell()
        if self.master in w:
            try:
                del self.input[:os.write(self.master, self.input[:4096])]
            except BlockingIOError:
                pass
            except OSError:
                self.input.clear()
        if self.listener in r:
            self.accept()
        for c in list(self.clients):
            try:
                if c.sock in w:
                    n = c.sock.send(c.out[:FRAME_MAX])
                    del c.out[:n]
                    c.progress = self.clock()
                    if c.closing and not c.out:
                        self.drop(c)
                        continue
                if c.sock in r:
                    data = c.sock.recv(FRAME_MAX)
                    if not data:
                        self.drop(c)
                        continue
                    for kind, payload in c.frames.feed(data):
                        self.on_frame(c, kind, payload)
            except BlockingIOError:
                pass
            except (OSError, ValueError):
                self.drop(c)
        return True

    def accept(self):
        try:
            sock, _ = self.listener.accept()
        except OSError:
            return
        if len(self.clients) >= 8 or not trusted(sock):
            sock.close()
            return
        sock.setblocking(False)
        self.clients.append(Client(sock, self.clock()))

    def read_shell(self):
        try:
            data = os.read(self.master, FRAME_MAX)
        except BlockingIOError:
            return
        except OSError as e:                                    # EIO: every process on the pty is gone
            if e.errno == errno.EINTR:
                return
            data = b""
        if not data:
            self.end()
            return
        self.ring.add(data)
        c = self.current
        if c is not None:
            if not c.out:
                c.progress = self.clock()
            c.out += frame(b"O", data)

    def end(self):
        """The shell is gone."""
        if not self.over:
            self.over = True
            for c in list(self.clients):
                self.finish(c, b"X")


def load_login():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "term_login.py")
    spec = importlib.util.spec_from_file_location("term_login", path)
    mod = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    spec.loader.exec_module(mod)
    return mod


def plain_shell(core_soft):
    """Become a normal login shell, with the core limit the login process started with."""
    login = load_login()
    login._saved_core = (core_soft, resource.getrlimit(resource.RLIMIT_CORE)[1])
    login.exec_shell(pwd.getpwuid(os.getuid()).pw_dir)


def serve(ready_fd, rows, cols, core_soft, *, shell=None, expire_s=EXPIRE_S, state_dir=STATE_DIR):
    """Runs detached. Holds the session lock for its whole life; writes one byte to ready_fd once it listens."""
    umask = os.umask(0o077)
    path = os.path.join(state_dir, SOCK_NAME)
    lock = os.open(path + ".lock", os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)            # another keeper is alive: fail, attach connects to it
    try:
        os.unlink(path)                                         # left by a keeper that was killed
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(path)
    os.chmod(path, 0o600)
    listener.listen(8)
    listener.setblocking(False)
    if shell is None:
        def shell():
            plain_shell(core_soft)

    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_w, False)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)
    master, slave = pty.openpty()
    set_size(master, rows, cols)                                # before the fork: a client may resize it at any time after
    pid = os.fork()
    if pid == 0:
        try:
            os.close(master)
            os.login_tty(slave)
            signal.set_wakeup_fd(-1)
            for s in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM, signal.SIGCHLD):
                signal.signal(s, signal.SIG_DFL)
            os.umask(umask)
            shell()
        except BaseException:
            pass
        os._exit(127)
    os.close(slave)
    os.set_blocking(master, False)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    k = Keeper(listener, master, expire_s=expire_s, wake=wake_r)
    os.write(ready_fd, b"1")
    os.close(ready_fd)
    reaped = False
    try:
        while k.step():
            if not reaped:
                # A background job can hold the pty open after the shell itself has exited: the session is over then.
                try:
                    reaped = os.waitpid(pid, os.WNOHANG)[0] == pid
                except ChildProcessError:
                    reaped = True
                if reaped:
                    while not k.over and select.select([master], [], [], 0)[0]:
                        k.read_shell()                          # its last words
                    k.end()
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
        listener.close()
        os.close(master)                                        # hangs up whatever is still on the pty
        if not reaped:
            try:
                os.killpg(pid, signal.SIGHUP)
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass


# ---------------------------------------------------------------- the client, on ttyd's pty

def start(rows, cols, core_soft, state_dir=STATE_DIR, argv=None):
    """Start a keeper in its own session, detached from ttyd's pty. Returns once it listens (or has failed)."""
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            if os.fork():
                os._exit(0)
            os.close(r)
            null = os.open(os.devnull, os.O_RDWR)
            for fd in (0, 1, 2):
                os.dup2(null, fd)
            os.set_inheritable(w, True)
            os.chdir("/")
            # a fresh interpreter: nothing the login process held in memory is carried over
            args = argv or [sys.executable or "/usr/bin/python3", "-I", os.path.abspath(__file__), "serve"]
            os.execv(args[0], args + [str(w), str(rows), str(cols), str(core_soft)])
        except BaseException:
            pass
        os._exit(127)
    os.close(w)
    os.waitpid(pid, 0)
    try:
        return bool(select.select([r], [], [], START_TIMEOUT_S)[0]) and os.read(r, 1) == b"1"
    finally:
        os.close(r)


def connect(state_dir=STATE_DIR):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(3)
        s.connect(os.path.join(state_dir, SOCK_NAME))
        if not trusted(s):                                      # never type into something posing as the keeper
            raise PermissionError("not our keeper")
        return s
    except OSError:
        s.close()
        return None


def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            view = view[os.write(fd, view):]
        except BlockingIOError:
            select.select([], [fd], [], 5)


def attach(core_soft=0, state_dir=STATE_DIR, argv=None, fd_in=0, fd_out=1):
    if not supported():
        return UNAVAILABLE
    rows, cols = get_size(fd_in)
    private_dir(state_dir)
    sock = None
    for _ in range(2):                                          # two logins at once: the loser connects to the winner's
        sock = connect(state_dir)
        if sock:
            break
        start(rows, cols, core_soft, state_dir, argv)
    sock = sock or connect(state_dir)
    if sock is None:
        return UNAVAILABLE
    sock.settimeout(None)
    hello = struct.pack(">HH", rows, cols)
    try:
        sock.sendall(frame(b"H", hello))
    except OSError:
        return UNAVAILABLE

    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_w, False)
    signal.signal(signal.SIGWINCH, lambda *_: None)
    old_wake = signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)
    saved = termios.tcgetattr(fd_in)
    frames = Frames()
    reason = None
    try:
        tty.setraw(fd_in)
        write_all(fd_out, (MARK % "replay" + MARK % "ready").encode())
        while reason is None:
            ready = select.select([fd_in, sock, wake_r], [], [])[0]
            if wake_r in ready:
                os.read(wake_r, 512)
                sock.sendall(frame(b"W", struct.pack(">HH", *get_size(fd_in))))
            if sock in ready:
                data = sock.recv(FRAME_MAX)
                if not data:
                    reason = "lost"
                for kind, payload in frames.feed(data):
                    if kind == b"O":
                        write_all(fd_out, payload)
                    elif kind in (b"X", b"T"):
                        reason = "exit" if kind == b"X" else "taken"
                        break
            if reason is None and fd_in in ready:
                data = os.read(fd_in, 4096)
                if not data:
                    break                                       # the page went away; the session stays
                sock.sendall(frame(b"I", data))
    except (OSError, ValueError):
        reason = reason or "lost"                               # ttyd hung up, or the keeper died
    finally:
        signal.set_wakeup_fd(old_wake)
        sock.close()
        try:
            termios.tcsetattr(fd_in, termios.TCSANOW, saved)
            if reason in ("exit", "taken"):
                write_all(fd_out, (MARK % reason).encode())
                time.sleep(0.3)                                 # ttyd can drop output that arrives as the process exits
        except (OSError, termios.error):
            pass
    return 0 if reason != "lost" else 1


def main(argv):
    if argv[:1] == ["attach"] and len(argv) <= 2:
        core = int(argv[1]) if len(argv) == 2 else 0
        try:
            rc = attach(core)
        except Exception:
            rc = UNAVAILABLE
        if rc == UNAVAILABLE:
            write_all(1, (MARK % "plain").encode())
            plain_shell(core)
        return rc
    if argv[:1] == ["serve"] and len(argv) == 5:
        try:
            serve(*(int(a) for a in argv[1:]))
            return 0
        except Exception:
            return 1
    sys.stderr.write("usage: session_keeper.py attach\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
