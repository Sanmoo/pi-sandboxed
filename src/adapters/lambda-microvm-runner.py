#!/usr/bin/env python3
# The lambda-microvm runner (ADR-0008, ADR-0009): the ENTRYPOINT, and PID 1, of every lambda-microvm Sandbox. Python 3
# standard library only. The parent only reaps orphans and forwards signals; a forked child serves HTTP:
#
# - the API (PI_SBX_RUNNER_PORT, 8080), every request carrying `Authorization: Bearer <token>`:
#   GET /health; POST /exec {command, env, cwd} answering frames (one type byte, a 4-byte big-endian length, the
#   payload): `o` output, then `x` the exit code as JSON (null when killed by a signal), closing the request kills the
#   command's process group; POST /send?path=<dir> extracts the tar body there; GET /receive?path=<path> answers a tar
#   holding the path under its basename; GET /usage answers what the hooks counted, `{seconds, starts, suspends}`.
# - the MicroVM lifecycle hooks (PI_SBX_RUNNER_HOOKS_PORT, 9000): the run hook's payload `{"token": ...}` sets the token,
#   kept on disk (PI_SBX_RUNNER_STATE) so a restarted runner still knows it. The run, suspend and resume hooks count the
#   seconds the MicroVM runs (the Cost estimate; no AWS API gives it), its starts and its suspends.
import hmac
import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.pop("PI_SBX_RUNNER_PORT", "8080"))
HOOKS_PORT = int(os.environ.pop("PI_SBX_RUNNER_HOOKS_PORT", "9000"))
STATE = os.environ.pop("PI_SBX_RUNNER_STATE", "/var/lib/pi-sbx-runner")
TOKEN_FILE = os.path.join(STATE, "token")
HOOKS = "/aws/lambda-microvms/runtime/v1/"
# Commands get the image's environment plus their own env, never the runner's settings above.
BASE_ENV = dict(os.environ)
CHUNK = 65536


def read_token():
    try:
        with open(TOKEN_FILE) as f:
            return f.read()
    except FileNotFoundError:
        return None


def write_token(token):
    os.makedirs(STATE, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=STATE)
    with os.fdopen(fd, "w") as f:
        f.write(token)
    os.replace(tmp, TOKEN_FILE)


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
    def authorized(self):
        token = read_token()
        given = self.headers.get("Authorization", "").encode()
        if token and hmac.compare_digest(given, f"Bearer {token}".encode()):
            return True
        # The body was not read: the connection cannot carry another request.
        self.close_connection = True
        self.reply(401, "unauthorized\n")
        return False

    def route(self, routes):
        if not self.authorized():
            return
        url = urlsplit(self.path)
        handler = routes.get(url.path)
        if not handler:
            self.close_connection = True
            return self.reply(404, f"no route {url.path}\n")
        handler(parse_qs(url.query).get("path", [""])[0])

    def do_GET(self):
        self.route({
            "/health": lambda _: self.reply(200, "ok\n"),
            "/receive": self.receive,
            "/usage": lambda _: self.reply(200, json.dumps(USAGE.report())),
        })

    def do_POST(self):
        self.route({"/exec": lambda _: self.exec(), "/send": self.send})

    def frame(self, kind, payload):
        self.chunk(kind + struct.pack(">I", len(payload)) + payload)

    def exec(self):
        request = json.loads(b"".join(self.body()))
        try:
            proc = subprocess.Popen(
                ["bash", "-c", request["command"]],
                cwd=request["cwd"],
                env={**BASE_ENV, **request.get("env", {})},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                start_new_session=True,  # its own process group, killed whole on abort
            )
        except OSError as error:
            return self.reply(500, f"cannot run the command: {error}\n")
        out = proc.stdout.fileno()
        watched = [out, self.connection]
        self.start_stream("application/octet-stream")
        try:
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
            proc.stdout.close()

    def send(self, destination):
        try:
            os.makedirs(destination, exist_ok=True)
        except OSError as error:
            self.close_connection = True
            return self.reply(500, f"{error}\n")
        with tempfile.TemporaryFile() as errors:
            tar = subprocess.Popen(["tar", "-x", "-f", "-"], cwd=destination, stdin=subprocess.PIPE, stderr=errors)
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
        if code:
            return self.reply(500, f"tar -x exited with {code}: {message}\n")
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
        body = b"".join(self.body())
        USAGE.hook(self.path[len(HOOKS):] if self.path.startswith(HOOKS) else "")
        # Only the first run hook sets the token, so nothing can replace it later.
        if self.path == HOOKS + "run" and read_token() is None:
            token = json.loads(body or b"{}").get("token")
            if token:
                write_token(token)
        self.reply(200)


def serve():
    hooks = ThreadingHTTPServer(("0.0.0.0", HOOKS_PORT), Hooks)
    threading.Thread(target=hooks.serve_forever, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Api).serve_forever()


def main():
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
