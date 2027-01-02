#!/usr/bin/env python3
# The lambda-microvm runner (ADR-0008, ADR-0009): the ENTRYPOINT, and PID 1, of every lambda-microvm Sandbox. Python 3
# standard library only. The parent only reaps orphans and forwards signals; a forked child serves HTTP:
#
# - the API (PI_SBX_RUNNER_PORT, 8080), reached only through the MicroVM's endpoint, which lets through only requests
#   carrying a CreateMicrovmAuthToken token (spec #35):
#   GET /health; POST /exec {command, env, cwd} answering frames (one type byte, a 4-byte big-endian length, the
#   payload): first `p` {id, pid} as JSON as soon as the command starts (a proxy that holds the headers until the first
#   body byte, like Lizard's, gets them at once; ADR-0014), then `o` output, then `x` the exit code as JSON (null when
#   killed by a signal); closing the request kills the command's process group; POST /kill?id=<exec id> kills it too,
#   for a proxy that does not forward the close (404 when no open exec has that id); POST /send?path=<dir> extracts the
#   tar body there; GET /receive?path=<path> answers a tar holding the path under its basename; GET /usage answers what
#   the hooks counted, `{seconds, starts, suspends}`.
# - the MicroVM lifecycle hooks (PI_SBX_RUNNER_HOOKS_PORT, 9000): the run, suspend and resume hooks count the seconds
#   the MicroVM runs (the Cost estimate; no AWS API gives it), its starts and its suspends. The image build's ready hook,
#   which the service requires with them, gets 200 as soon as the hooks port listens and counts nothing: it comes before
#   the snapshot every MicroVM resumes from.
#
# With PI_SBX_RUNNER_USER (the image's USER, set by the lizard adapter only; ADR-0014) the runner stays root, commands
# run as that user and what /send creates belongs to it. `--own <dir>` only checks the user and gives it `<dir>`.
import grp
import json
import os
import pwd
import secrets
import select
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.pop("PI_SBX_RUNNER_PORT", "8080"))
HOOKS_PORT = int(os.environ.pop("PI_SBX_RUNNER_HOOKS_PORT", "9000"))
HOOKS = "/aws/lambda-microvms/runtime/v1/"


def image_user(spec):
    """Docker's USER (a name or uid, with an optional group name or gid) in the image's passwd and group: the Popen
    arguments that switch to it and its HOME. Root, Docker's default, switches nothing."""
    if not spec:
        return {}, None
    name, _, group = spec.partition(":")
    name = name or "0"

    def missing(what, value):
        sys.exit(f"pi-sbx: USER {spec}: no {what} {value} in the image's /etc/{'passwd' if what == 'user' else 'group'}")

    try:
        entry = pwd.getpwnam(name)
    except KeyError:
        if not name.isdigit():
            missing("user", name)
        try:
            entry = pwd.getpwuid(int(name))
        except KeyError:
            entry = None
    uid = entry.pw_uid if entry else int(name)
    if group:
        try:
            gid = grp.getgrnam(group).gr_gid
        except KeyError:
            if not group.isdigit():
                missing("group", group)
            gid = int(group)
        groups = []
    else:
        gid = entry.pw_gid if entry else 0
        groups = os.getgrouplist(entry.pw_name, gid) if entry else []
    if uid == 0 and gid == 0:
        return {}, None
    if sys.version_info < (3, 9):
        sys.exit(f"pi-sbx: USER {spec}: switching users needs python3 3.9 or newer in the image")
    return {"user": uid, "group": gid, "extra_groups": groups}, (entry and entry.pw_dir) or "/"


USER, HOME = image_user(os.environ.pop("PI_SBX_RUNNER_USER", ""))
# Commands get the image's environment plus their own env, never the runner's settings above.
BASE_ENV = dict(os.environ)
if HOME:
    BASE_ENV.setdefault("HOME", HOME)
CHUNK = 65536
# Open execs by id: what POST /kill can kill.
EXECS = {}


class Usage:
    """Seconds on, from each run or resume hook to the next suspend hook, by the monotonic clock."""

    def __init__(self):
        self.lock = threading.Lock()
        self.seconds = 0.0
        self.since = None  # set while running
        self.starts = 0
        self.suspends = 0

    def hook(self, name):
        with self.lock:
            if name in ("run", "resume") and self.since is None:
                self.since = time.monotonic()
                self.starts += 1
            elif name == "suspend" and self.since is not None:
                self.seconds += time.monotonic() - self.since
                self.since = None
                self.suspends += 1

    def report(self):
        with self.lock:
            running = 0 if self.since is None else time.monotonic() - self.since
            return {"seconds": self.seconds + running, "starts": self.starts, "suspends": self.suspends}


USAGE = Usage()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def body(self):
        """The request body, chunk by chunk, sent with a Content-Length or chunked."""
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            while True:
                size = int(self.rfile.readline().split(b";")[0], 16)
                if size == 0:
                    while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                        pass
                    return
                yield self.rfile.read(size)
                self.rfile.readline()
        left = int(self.headers.get("Content-Length") or 0)
        while left:
            chunk = self.rfile.read(min(left, CHUNK))
            if not chunk:
                return
            left -= len(chunk)
            yield chunk

    def reply(self, status, text=""):
        data = text.encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def start_stream(self, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

    def chunk(self, data):
        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))


class Api(Handler):
    def route(self, routes):
        url = urlsplit(self.path)
        handler = routes.get(url.path)
        if not handler:
            self.close_connection = True
            return self.reply(404, f"no route {url.path}\n")
        handler({key: values[0] for key, values in parse_qs(url.query).items()})

    def do_GET(self):
        self.route({
            "/health": lambda _: self.reply(200, "ok\n"),
            "/receive": lambda query: self.receive(query.get("path", "")),
            "/usage": lambda _: self.reply(200, json.dumps(USAGE.report())),
        })

    def do_POST(self):
        self.route({
            "/exec": lambda _: self.exec(),
            "/kill": lambda query: self.kill(query.get("id")),
            "/send": lambda query: self.send(query.get("path", "")),
        })

    def frame(self, kind, payload):
        self.chunk(kind + struct.pack(">I", len(payload)) + payload)

    def exec(self):
        request = json.loads(b"".join(self.body()))
        out, write = os.pipe()
        try:
            if USER:
                os.fchown(write, USER["user"], USER["group"])  # so a command may reopen /dev/stdout
            proc = subprocess.Popen(
                ["bash", "-c", request["command"]],
                cwd=request["cwd"],
                env={**BASE_ENV, **request.get("env", {})},
                stdin=subprocess.DEVNULL,
                stdout=write,
                stderr=subprocess.STDOUT,
                start_new_session=True,  # its own process group, killed whole on abort
                **USER,
            )
        except OSError as error:
            os.close(out)
            return self.reply(500, f"cannot run the command: {error}\n")
        finally:
            os.close(write)
        watched = [out, self.connection]
        self.start_stream("application/octet-stream")
        exec_id = secrets.token_hex(16)
        EXECS[exec_id] = proc
        try:
            self.frame(b"p", json.dumps({"id": exec_id, "pid": proc.pid}).encode())
            while True:
                readable, _, _ = select.select(watched, [], [], 0.5)
                if self.connection in readable:
                    if not self.connection.recv(1, socket.MSG_PEEK):
                        raise ConnectionAbortedError("the client closed the request")
                    watched.remove(self.connection)  # unexpected bytes: stop watching rather than spin
                if out in readable:
                    data = os.read(out, CHUNK)
                    if not data:
                        break
                    self.frame(b"o", data)
                elif proc.poll() is not None:
                    break  # bash is done; a background job still holds its output
            code = proc.wait()
            self.frame(b"x", json.dumps(code if code >= 0 else None).encode())
            self.chunk(b"")
        except OSError:
            self.close_connection = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        finally:
            del EXECS[exec_id]
            os.close(out)

    def kill(self, exec_id):
        for _ in self.body():
            pass
        proc = EXECS.get(exec_id)
        if not proc:
            return self.reply(404, f"no open exec {exec_id}\n")
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.reply(204)

    def send(self, destination):
        with tempfile.TemporaryFile() as errors, tempfile.TemporaryFile() as spool:
            created = set()
            try:
                if USER:
                    # shortcut: the archive is kept on disk first, to tell what it creates; list it while it streams if
                    # uploads ever outgrow the free disk.
                    for chunk in self.body():
                        spool.write(chunk)
                    spool.seek(0)
                    created = creations(destination, spool)
                    spool.seek(0)
                    os.lseek(spool.fileno(), 0, os.SEEK_SET)  # what tar reads from
                os.makedirs(destination, exist_ok=True)
            except (OSError, tarfile.TarError) as error:
                self.close_connection = True
                return self.reply(500, f"{error}\n")
            # For a user, the archive's owners are ignored, so a directory already there keeps its own.
            tar = subprocess.Popen(
                ["tar", "-x", "-f", "-", *(["--no-same-owner"] if USER else [])],
                cwd=destination,
                stdin=spool if USER else subprocess.PIPE,
                stderr=errors,
            )
            if not USER:
                writing = True
                # Read to the end of the body: tar may stop at its end-of-archive marker, before the stream ends.
                for chunk in self.body():
                    if writing:
                        try:
                            tar.stdin.write(chunk)
                        except BrokenPipeError:
                            writing = False
                try:
                    tar.stdin.close()
                except BrokenPipeError:
                    pass
            code = tar.wait()
            errors.seek(0)
            message = errors.read().decode(errors="replace").strip()
        # GNU tar re-checks, at the end, the inode of each directory holding a symlink with `..` (node_modules/.bin);
        # a filesystem whose directory inodes change (Lizard's rootfs) fails that check, though every file was
        # extracted and only the directory's mode and mtime were not set.
        lines = message.splitlines()
        renamed = "Directory renamed before its status could be extracted"
        if code == 2 and any(line.endswith(renamed) for line in lines) and all(
            line.endswith(renamed) or line == "tar: Exiting with failure status due to previous errors" for line in lines
        ):
            code = 0
        if code:
            return self.reply(500, f"tar -x exited with {code}: {message}\n")
        try:
            for path in created:
                os.lchown(path, USER["user"], USER["group"])
        except OSError as error:
            return self.reply(500, f"{error}\n")
        self.reply(204)

    def receive(self, source):
        source = source.rstrip("/") or "/"
        if not os.path.lexists(source):
            return self.reply(404, f"{source}: no such file or directory\n")
        parent, name = os.path.split(source)
        tar = subprocess.Popen(
            ["tar", "-c", "-f", "-", "--", name or "."],
            cwd=parent or "/",
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        self.start_stream("application/x-tar")
        try:
            while data := tar.stdout.read(CHUNK):
                self.chunk(data)
            if tar.wait() == 0:
                self.chunk(b"")
            else:
                self.close_connection = True  # no final chunk: the client sees a cut stream, not a short archive
        except OSError:
            self.close_connection = True
            tar.kill()
            tar.wait()


class Hooks(Handler):
    def do_POST(self):
        for _ in self.body():
            pass
        USAGE.hook(self.path[len(HOOKS):] if self.path.startswith(HOOKS) else "")
        self.reply(200)


class Server(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer's own looks the host up with getfqdn, for a server_name nothing reads: a slow DNS delays the start.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def creations(destination, archive):
    """The paths that extracting `archive` into `destination` creates or replaces: every member but the directories
    already there, and the missing directories on the way. Only knowable before the extraction."""
    with tarfile.open(fileobj=archive) as members:
        targets = [(os.path.join(destination, member.name.lstrip("/")), member.isdir()) for member in members]
    paths = set()
    for target, is_directory in [(destination, True), *targets]:
        path = os.path.abspath(target)
        if not is_directory:
            paths.add(path)
            path = os.path.dirname(path)
        while not os.path.lexists(path):
            paths.add(path)
            path = os.path.dirname(path)
    return paths


def serve():
    hooks = Server(("0.0.0.0", HOOKS_PORT), Hooks)
    threading.Thread(target=hooks.serve_forever, daemon=True).start()
    Server(("0.0.0.0", PORT), Api).serve_forever()


def main():
    if sys.argv[1:2] == ["--own"]:
        if USER:
            os.chown(sys.argv[2], USER["user"], USER["group"])
        return
    child = os.fork()
    if child == 0:
        serve()
        os._exit(0)

    def forward(signum, _frame):
        try:
            os.kill(child, signum)
        except ProcessLookupError:
            pass

    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT, signal.SIGUSR1, signal.SIGUSR2):
        signal.signal(signum, forward)
    # PID 1 inherits every orphan: reap them all, and end with the server.
    while True:
        try:
            pid, status = os.wait()
        except ChildProcessError:
            sys.exit(0)
        if pid == child:
            code = os.waitstatus_to_exitcode(status)
            sys.exit(code if code >= 0 else 128 - code)


if __name__ == "__main__":
    main()
