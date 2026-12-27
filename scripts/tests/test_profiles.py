import hashlib
import json
import os
from pathlib import Path
import runpy
import socket
import tempfile
import unittest


runner = runpy.run_path(str(Path(__file__).resolve().parents[1] / "profile-preamble.py"))


@unittest.skipUnless(os.name == "posix", "Ubuntu runner")
class ProfileTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        self.active = self.home / "auth.json"

    def login(self, name):
        self.active.write_text(json.dumps({"auth_mode": "chatgpt", "tokens": {
            "account_id": name, "refresh_token": "dummy", "access_token": "dummy"}}))
        self.active.chmod(0o600)
        return hashlib.sha256(name.encode()).hexdigest()

    def command(self, action, source, target):
        with self.subTest(action=action):
            a, b = socket.socketpair()
            with a, b:
                a.settimeout(2)
                frame = {"id": 17, "method": "web/profile",
                         "params": dict(action=action, source=source, target=target)}
                a.sendall(b"!" + json.dumps(frame).encode() + b"\n")
                runner["preamble"](b, self.home)
                self.assertEqual(a.recv(1), b"?")
                response = json.loads(a.recv(512))
                self.assertEqual(set(response), {"id", "result"})
                self.assertEqual(response["id"], 17)
                return response["result"]

    def test_private_swap_and_delete(self):
        first = self.login("one")
        self.assertTrue(self.command("save", first, first))
        second = self.login("two")
        self.assertTrue(self.command("select", second, first))
        self.assertEqual(json.loads(self.active.read_text())["tokens"]["account_id"], "one")
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.command("remove", first, first))
        self.assertTrue(self.command("remove", first, second))
        self.assertFalse((self.home / ".web-profiles" / second).exists())

    def test_invalid_target_cannot_replace_current(self):
        first = self.login("one")
        self.assertTrue(self.command("save", first, first))
        second = self.login("two")
        before = self.active.read_bytes()
        self.assertFalse(self.command("select", first, second))
        self.assertFalse(self.command("select", second, "../invalid"))
        stored = self.home / ".web-profiles" / first
        stored.unlink()
        stored.symlink_to(self.active)
        self.assertFalse(self.command("select", second, first))
        self.assertEqual(before, self.active.read_bytes())
        self.active.chmod(0o644)
        self.assertFalse(self.command("save", second, second))

    def test_normal_initialize_is_untouched(self):
        a, b = socket.socketpair()
        with a, b:
            a.sendall(b'{"method":"initialize"}\n')
            runner["preamble"](b, self.home)
            self.assertEqual(b.recv(128), b'{"method":"initialize"}\n')
