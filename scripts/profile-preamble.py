"""Private Ubuntu runner preamble. No paths, tokens or commands from HTTP."""
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import tempfile


def read_profile(path, expected):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > 131072):
            raise ValueError()
        data = stream.read(131073)
    auth = json.loads(data)
    tokens = auth["tokens"]
    if (auth.get("auth_mode", "chatgpt") != "chatgpt" or auth.get("OPENAI_API_KEY")
            or not tokens.get("refresh_token") or not tokens.get("access_token")
            or hashlib.sha256(tokens["account_id"].encode()).hexdigest() != expected):
        raise ValueError()
    return data


def replace(path, data):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(name).unlink(missing_ok=True)


def apply(home, params):
    action = params["action"]
    source, target = params["source"], params["target"]
    if action not in ("save", "select", "remove") or not all(
            re.fullmatch("[0-9a-f]{64}", key) for key in (source, target)):
        raise ValueError()
    vault = home / ".web-profiles"
    vault.mkdir(mode=0o700, exist_ok=True)
    info = vault.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_mode & 0o077):
        raise ValueError()
    active = home / "auth.json"
    current = read_profile(active, source)
    if action == "remove":
        if source == target:
            raise ValueError()
        (vault / target).unlink(missing_ok=True)
        return
    if action == "save":
        if source != target:
            raise ValueError()
        replace(vault / source, current)
        return
    if source == target:
        raise ValueError()
    destination = read_profile(vault / target, target)
    replace(vault / source, current)
    replace(active, destination)


def preamble(conn, home):
    if conn.recv(1, socket.MSG_PEEK) != b"!":
        return
    conn.recv(1)
    conn.sendall(b"?")
    with conn.makefile("rb", buffering=0) as stream:
        message = json.loads(stream.readline(512))
    if message["method"] != "web/profile" or type(message["id"]) is not int:
        raise ValueError()
    try:
        apply(home, message["params"])
        result = True
    except Exception:
        result = False
    conn.sendall((json.dumps({"id": message["id"], "result": result}) + "\n").encode())


if __name__ == "__main__":
    try:
        with socket.socket(fileno=os.dup(0)) as connection:
            preamble(connection, Path(os.environ["CODEX_HOME"]))
    except Exception:
        raise SystemExit(1) from None
