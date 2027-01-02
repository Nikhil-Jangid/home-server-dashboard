"""session_keeper.py with real sockets, ptys and processes (in temp directories, never the owner's session)."""
import importlib.util
import os
import pty
import select
import shutil
import signal
import socket
import stat
import struct
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("session_keeper", os.path.join(HERE, "session_keeper.py"))
sk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sk)

SH = ["/bin/sh", "-c", 'PS1="$ "; stty -echo; echo READY; while read -r l; do eval "$l"; done']


def until(cond, timeout=8):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


def setUpModule():
    if not sk.supported():
        raise unittest.SkipTest("this kernel cannot keep sessions (needs Linux 6.5)")


class Peer:
    """A bare client."""

    def __init__(self, d, rows=24, cols=80, hello=True):
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.s.settimeout(8)
        self.s.connect(os.path.join(d, sk.SOCK_NAME))
        self.frames = sk.Frames()
        self.text = b""
        self.kinds = []
        self.eof = False
        if hello:
            self.s.sendall(sk.frame(b"H", struct.pack(">HH", rows, cols)))

    def send(self, line):
        self.s.sendall(sk.frame(b"I", line.encode() + b"\n"))

    def pump(self, t=0.05):
        if self.eof or not select.select([self.s], [], [], t)[0]:
            return
        try:
            data = self.s.recv(65536)
        except OSError:
            data = b""
        if not data:
            self.eof = True
            return
        for k, p in self.frames.feed(data):
            self.kinds.append(k)
            if k == b"O":
                self.text += p

    def wait(self, want, timeout=8):
        def got():
            self.pump()
            return want in self.text if isinstance(want, bytes) else want()
        return until(got, timeout)

    def close(self):
        self.s.close()


class Base(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="sk", dir="/tmp")      # short: unix socket paths are limited to ~104 bytes
        self.addCleanup(shutil.rmtree, self.d, True)
        self.pids = []
        self.addCleanup(self.stop)

    def stop(self):
        for p in self.pids:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(p, 0)
            except ChildProcessError:
                pass

    def serve(self, argv=SH, **kw):
        r, w = os.pipe()
        pid = os.fork()
        if pid == 0:
            try:
                os.setsid()
                os.close(r)
                sk.serve(w, 24, 80, 0, shell=lambda: os.execv(argv[0], argv), state_dir=self.d, **kw)
                os._exit(0)
            except BaseException:
                os._exit(1)
        self.pids.append(pid)
        os.close(w)
        ok = select.select([r], [], [], 8)[0] and os.read(r, 1) == b"1"
        os.close(r)
        self.assertTrue(ok, "keeper did not start")
        return pid

    def ended(self, pid, timeout=8):
        def gone():
            try:
                return os.waitpid(pid, os.WNOHANG)[0] == pid
            except ChildProcessError:
                return True
        return until(gone, timeout)

    def peer(self, **kw):
        p = Peer(self.d, **kw)
        self.addCleanup(p.close)
        return p


class KeeperTest(Base):
    def test_output_missed_while_away_is_replayed_and_the_shell_is_the_same_one(self):
        self.serve()
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        a.send("X=kept; (sleep 0.4; echo while-away) & echo sent")
        self.assertTrue(a.wait(b"sent"))
        a.close()
        time.sleep(0.8)
        b = self.peer()
        self.assertTrue(b.wait(b"while-away"))
        self.assertIn(b"READY", b.text)
        b.send("echo $X-$X")
        self.assertTrue(b.wait(b"kept-kept"))

    def test_a_second_device_takes_over_and_the_first_is_told(self):
        self.serve()
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        b = self.peer()
        self.assertTrue(a.wait(lambda: a.eof))
        self.assertEqual(a.kinds[-1], b"T")
        b.send("echo mine")
        self.assertTrue(b.wait(b"mine"))

    def test_shell_exit_ends_the_session_and_removes_the_socket(self):
        pid = self.serve()
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        a.send("echo bye; exit 3")
        self.assertTrue(a.wait(lambda: a.eof))
        self.assertIn(b"bye", a.text)
        self.assertEqual(a.kinds[-1], b"X")
        self.assertTrue(self.ended(pid))
        self.assertFalse(os.path.exists(os.path.join(self.d, sk.SOCK_NAME)))

    def test_shell_exit_ends_the_session_even_with_a_job_holding_the_terminal(self):
        pid = self.serve(["/bin/sh", "-c", "echo READY; read x; trap '' HUP; sleep 20 & exit 0"])
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        a.send("")
        self.assertTrue(a.wait(lambda: a.eof, 5))
        self.assertEqual(a.kinds[-1], b"X")
        self.assertTrue(self.ended(pid))

    def test_expires_when_nobody_is_attached_and_hangs_up_the_shell(self):
        flag = os.path.join(self.d, "hup")
        pid = self.serve(["/bin/sh", "-c", "trap 'echo x > %s; exit' HUP; echo READY; while :; do sleep 0.1; done" % flag], expire_s=1)
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        time.sleep(1.6)
        self.assertFalse(self.ended(pid, 0.1), "an attached session never expires")
        a.close()
        self.assertTrue(self.ended(pid, 6))
        self.assertTrue(until(lambda: os.path.exists(flag)))

    def test_size_follows_the_attached_client(self):
        self.serve()
        a = self.peer(rows=30, cols=100)
        self.assertTrue(a.wait(b"READY"))
        a.send("stty size")
        self.assertTrue(a.wait(b"30 100"), (a.text, a.kinds))
        a.s.sendall(sk.frame(b"W", struct.pack(">HH", 12, 44)))
        a.send("stty size")
        self.assertTrue(a.wait(b"12 44"))

    def test_socket_is_private_and_other_users_are_refused(self):
        self.serve()
        st = os.stat(os.path.join(self.d, sk.SOCK_NAME))
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o600)
        left, right = socket.socketpair(socket.AF_UNIX)
        self.addCleanup(left.close)
        lst = mock.Mock()
        lst.accept.return_value = (right, None)
        k = sk.Keeper(lst, -1)
        with mock.patch.object(sk, "peer", return_value=(None, os.getuid() + 1)):
            k.accept()
        self.assertEqual(k.clients, [])
        self.assertEqual(right.fileno(), -1)

    def test_the_same_user_in_another_service_is_refused(self):
        me = os.getuid()
        groups = {"self": b"0::/system.slice/ttyd-dash.service\n", 10: b"0::/system.slice/ttyd-dash.service\n",
                  11: b"0::/system.slice/glances-web.service\n"}

        def cgroup(pid):
            if pid not in groups:
                raise FileNotFoundError(pid)                    # already gone
            return groups[pid]

        fds = lambda _: os.open(os.devnull, os.O_RDONLY)
        with mock.patch.object(sk, "cgroup", cgroup), mock.patch.object(sk, "peer_handle", fds), \
                mock.patch.object(sk, "running", return_value=True):
            for who, ok in (((10, me), True), ((11, me), False), ((12, me), False), ((0, me), False), ((10, me + 1), False)):
                with mock.patch.object(sk, "peer", return_value=who):
                    self.assertEqual(sk.trusted(None), ok, who)

    def test_a_peer_that_has_exited_is_refused_even_if_its_pid_now_looks_right(self):
        with mock.patch.object(sk, "peer", return_value=(10, os.getuid())), \
                mock.patch.object(sk, "cgroup", return_value=b"0::/same\n"):
            with mock.patch.object(sk, "peer_handle", lambda _: os.open(os.devnull, os.O_RDONLY)), \
                    mock.patch.object(sk, "running", return_value=False):
                self.assertFalse(sk.trusted(None))
            with mock.patch.object(sk, "peer_handle", side_effect=OSError("no such option")):
                self.assertFalse(sk.trusted(None), "no handle, no trust")

    def test_an_older_kernel_gets_a_plain_shell_and_never_starts_a_keeper(self):
        with mock.patch.object(sk.sys, "platform", "linux"), mock.patch.object(sk, "start") as start, \
                mock.patch.object(sk, "peer_handle", side_effect=OSError(92, "Protocol not available")):
            self.assertFalse(sk.supported())
            self.assertEqual(sk.attach(0, self.d), sk.UNAVAILABLE)
            start.assert_not_called()
            with mock.patch.object(sk, "plain_shell") as shell, mock.patch.object(sk, "write_all") as out:
                sk.main(["attach", "0"])
            shell.assert_called_once_with(0)
            out.assert_called_once_with(1, b"\x1b]7337;dash-plain\x07")

    @unittest.skipUnless(sys.platform == "linux", "needs SO_PEERPIDFD")
    def test_a_connection_handed_on_by_a_process_that_exited_is_refused(self):
        path = os.path.join(self.d, "s")
        lst = socket.socket(socket.AF_UNIX)
        self.addCleanup(lst.close)
        lst.bind(path)
        lst.listen(2)
        for exits in (False, True):
            c = socket.socket(socket.AF_UNIX)
            self.addCleanup(c.close)
            r, w = os.pipe()
            pid = os.fork()                                     # shares c: the connection outlives the child
            if pid == 0:
                c.connect(path)
                os.close(w)
                if not exits:
                    os.read(r, 1)
                os._exit(0)
            if exits:
                os.waitpid(pid, 0)
            s, _ = lst.accept()
            self.assertEqual(sk.trusted(s), not exits)
            s.close()
            os.close(w)
            os.close(r)
            if not exits:
                os.waitpid(pid, 0)

    def test_input_before_hello_and_garbage_are_refused(self):
        self.serve()
        bad = self.peer(hello=False)
        bad.send("echo sneaky")
        junk = self.peer(hello=False)
        junk.s.sendall(b"I\xff\xff\xff\xff")
        self.assertTrue(junk.wait(lambda: junk.eof))
        good = self.peer()
        good.send("echo fine")
        self.assertTrue(good.wait(b"fine"))
        self.assertNotIn(b"sneaky", good.text)

    def test_a_slow_client_does_not_lose_output(self):
        self.serve()
        a = self.peer()
        self.assertTrue(a.wait(b"READY"))
        a.send("i=0; while [ $i -lt 30000 ]; do echo row-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; i=$((i+1)); done; echo DONE")
        time.sleep(1)
        self.assertTrue(a.wait(b"DONE", 20))
        self.assertEqual(a.text.count(b"row-"), 30000)

    def test_a_second_keeper_refuses_to_start(self):
        self.serve()
        r, w = os.pipe()
        self.addCleanup(os.close, r)
        pid = os.fork()
        if pid == 0:
            try:
                sk.serve(w, 24, 80, 0, shell=lambda: None, state_dir=self.d)
            except BlockingIOError:
                os._exit(42)
            os._exit(0)
        os.close(w)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), 42)
        a = self.peer()
        self.assertTrue(a.wait(b"READY"), "the first one is untouched")

    def test_the_shell_keeps_the_normal_umask(self):
        old = os.umask(0o022)
        self.addCleanup(os.umask, old)
        self.serve()
        a = self.peer()
        a.send("umask")
        self.assertTrue(a.wait(b"022"))


class RingTest(unittest.TestCase):
    def test_keeps_the_newest_output_from_a_line_start(self):
        r = sk.Ring(1000)
        for i in range(500):
            r.add(b"line %d\n" % i)
        self.assertLessEqual(len(r.data), 1250)
        self.assertTrue(r.replay().startswith(b"line "))
        self.assertTrue(r.replay().endswith(b"line 499\n"))

    def test_modes_set_before_the_kept_part_are_restored(self):
        r = sk.Ring(1000)
        r.add(b"\x1b[?1049h\x1b[?1006;1000h\x1b[?25l\x1b[?2004h\x1b[?2004l")
        r.add(b"x" * 99 + b"\n")
        for _ in range(40):
            r.add(b"y" * 99 + b"\n")
        head = r.replay()[:80]
        for want in (b"\x1b[?1049h", b"\x1b[?1000h", b"\x1b[?1006h", b"\x1b[?25l"):
            self.assertIn(want, head)
        self.assertNotIn(b"2004h", head)
        self.assertTrue(r.now()["1049"])
        r.add(b"\x1b[?1049l")
        self.assertFalse(r.now()["1049"])

    def test_a_mode_cut_by_the_trim_is_counted_once(self):
        for pad in range(0, 24):
            r = sk.Ring(400)
            r.add(b"a" * (100 + pad) + b"\x1b[?1049h" + b"b" * 412)
            self.assertTrue(r.now().get("1049") or b"1049h" in r.data, pad)


class AttachTest(Base):
    """attach() on a real pty, starting its own keeper with a stand-in shell."""

    def spawn(self, rows=24, cols=80):
        # the keeper as attach starts it, but with our shell and directory
        code = ("import importlib.util,os,sys\n"
                "s=importlib.util.spec_from_file_location('sk',%r);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n"
                "a=[int(x) for x in sys.argv[1:]]\n"
                "m.serve(*a,shell=lambda:os.execv(%r,%r),state_dir=%r)\n") % (sk.__file__, SH[0], SH, self.d)
        argv = [sys.executable, "-I", "-B", "-c", code]
        pid, fd = pty.fork()
        if pid == 0:
            try:
                sk.set_size(0, rows, cols)
                os._exit(sk.attach(0, self.d, argv))
            except BaseException:
                os._exit(99)
        self.pids.append(pid)
        self.addCleanup(lambda: os.close(fd))
        return pid, fd

    def read_until(self, fd, want, timeout=10):
        buf = b""
        end = time.monotonic() + timeout
        while want not in buf and time.monotonic() < end:
            if select.select([fd], [], [], 0.1)[0]:
                try:
                    buf += os.read(fd, 65536)
                except OSError:
                    break
        self.assertIn(want, buf)
        return buf

    def test_attach_starts_reconnects_moves_and_ends(self):
        p1, f1 = self.spawn()
        out = self.read_until(f1, b"READY")
        self.assertLess(out.index(b"dash-replay"), out.index(b"READY"))
        os.write(f1, b"V=alive; echo one\n")
        self.read_until(f1, b"one")

        p2, f2 = self.spawn()                                   # another device
        self.read_until(f1, b"dash-taken")
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(p1, 0)[1]), 0)
        self.read_until(f2, b"one")
        os.write(f2, b"echo $V-too\n")
        self.read_until(f2, b"alive-too")

        os.kill(p2, signal.SIGHUP)                              # the phone went to sleep: ttyd hangs up
        os.waitpid(p2, 0)
        p3, f3 = self.spawn()
        self.read_until(f3, b"alive-too")
        os.write(f3, b"exit\n")
        self.read_until(f3, b"dash-exit")
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(p3, 0)[1]), 0)
        self.assertFalse(until(lambda: os.path.exists(os.path.join(self.d, sk.SOCK_NAME)), 0.3))

    def test_no_keeper_means_unavailable_not_a_hang(self):
        pid, fd = pty.fork()
        if pid == 0:
            try:
                os._exit(sk.attach(0, self.d, ["/bin/sh", "-c", "exit 1"]))
            except BaseException:
                os._exit(99)
        self.addCleanup(lambda: os.close(fd))
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), sk.UNAVAILABLE)


if __name__ == "__main__":
    unittest.main()
