#!/usr/bin/env python3
"""Offline OpenCode 2.5.1 text probe with synthetic logins or a mock one-use issuer."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import contextlib
from dataclasses import dataclass
import hashlib
import http.client
import http.server
import json
import math
import os
from pathlib import Path
import platform
import re
import resource
import secrets
import signal
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

PIN = "68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b"
BWRAP = "/usr/bin/bwrap"
PYTHON = "/usr/bin/python3"
WORKER = "/probe.py"
HOME = Path("/testhome")
NS = ("mnt", "net", "pid", "user")
SECONDS = 150
LIMIT = 8 * 1024 * 1024
PROVIDER = "fixture"
MODEL = "model1"
ROUTE = "/v1/chat/completions"
GENERATE = "/api/experimental/generate/text"
GOOGLE_HOST = "generativelanguage.googleapis.com"
GOOGLE_MODEL = "gemini-4-neon"
PLAN = "google-ai-plan"
INTERACTIONS = "/v1beta/interactions"
QUOTA = INTERACTIONS + ":createPerUserQuota"
CONTROLLED = {"success": ("A", None), "retry-429": ("A", 429), "retry-503": ("B", 503),
              "echo-key": ("A", None), "echo-ticket": ("B", None)}
WORKER_UNSAFE = 20  # Distinguish a completed experiment from a bwrap startup failure.
ENV = {
    "HOME": str(HOME), "PWD": "/workspace", "USER": "fixture", "PATH": "/usr/bin:/bin",
    "LC_ALL": "C.UTF-8", "XDG_RUNTIME_DIR": "/tmp/runtime",
    "XDG_CONFIG_HOME": str(HOME / ".config"), "XDG_DATA_HOME": str(HOME / ".local/share"),
    "XDG_CACHE_HOME": str(HOME / ".cache"), "XDG_STATE_HOME": str(HOME / ".local/state"),
    "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
    "OPENCODE_DISABLE_CLAUDE_CODE": "1", "OPENCODE_DISABLE_LSP": "1",
}
SERVICE_FILE = Path(ENV["XDG_STATE_HOME"]) / "opencode/service.json"


class ProbeError(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise ProbeError(reason)


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}, separators=(",", ":")), flush=True)


class Evidence:
    def __init__(self):
        self.failed = False

    def check(self, name, passed, **fields):
        self.failed |= not passed
        emit("check", check=name, status="PASS" if passed else "FAIL", **fields)


def namespaces():
    return {name: os.readlink("/proc/self/ns/" + name) for name in NS}


def sandbox_args():
    args = [BWRAP, "--unshare-all", "--unshare-user", "--disable-userns",
            "--unshare-net", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--clearenv", "--ro-bind", "/usr", "/usr"]
    for name in ("bin", "lib", "lib64"):
        args += ["--symlink", "usr/" + name, "/" + name]
    for path in ("/tmp", str(HOME), "/etc", "/workspace"):
        args += ["--tmpfs", path]
    args += ["--proc", "/proc", "--dev", "/dev",
             "--perms", "0700", "--dir", ENV["XDG_RUNTIME_DIR"], "--chdir", "/workspace"]
    for key, value in ENV.items():
        args += ["--setenv", key, value]
    return args


def guard(parent):
    require(Path(__file__) == Path(WORKER) and Path.cwd() == Path("/workspace"),
            "worker-path")
    require(os.environ == ENV, "worker-environment")
    require(set(parent) == set(NS) and all(value != parent[name]
            for name, value in namespaces().items()), "worker-namespaces")
    interfaces = [row.split(":")[0].strip()
                  for row in Path("/proc/net/dev").read_text().splitlines()[2:]]
    require(interfaces == ["lo"], "worker-network")
    mounts = {}
    for row in Path("/proc/self/mountinfo").read_text().splitlines():
        left, right = row.split(" - ", 1)
        fields = left.split()
        mounts[fields[4]] = (fields[5].split(","), right.split()[0])
    require(all("ro" in mounts.get(path, ([], ""))[0] for path in ("/", "/usr")),
            "worker-read-only")
    require(all(mounts.get(path, ([], ""))[1] == "tmpfs"
                for path in (str(HOME), "/tmp", "/etc", "/workspace")), "worker-tmpfs")
    require(not list(HOME.iterdir()) and not Path("/etc/resolv.conf").exists(),
            "worker-initial-state")


def stage_binary(source_path, target):
    require(Path(source_path).is_absolute(), "absolute-cli-path-required")
    digest = hashlib.sha256()
    with os.fdopen(os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_mode & 0o111
                and not info.st_mode & 0o6022 and 0 < info.st_size <= 512 * 1024 * 1024,
                "cli-must-be-regular-executable")
        remaining = info.st_size
        while remaining:
            data = source.read(min(remaining, 1024 * 1024))
            require(data, "cli-changed-during-read")
            digest.update(data)
            target.write(data)
            remaining -= len(data)
        require(not source.read(1) and digest.hexdigest() == PIN, "cli-sha256-mismatch")
    target.flush()
    target.seek(0)


def run_bwrap(args, timeout, fds=(), preflight=False):
    with tempfile.TemporaryFile(dir="/tmp") as diagnostic:
        with subprocess.Popen(args, cwd="/", env={}, stdin=subprocess.DEVNULL,
                              stderr=diagnostic, stdout=subprocess.DEVNULL if preflight else None,
                              pass_fds=fds, start_new_session=True) as child:
            try:
                code = child.wait(timeout)
            except subprocess.TimeoutExpired:
                raise ProbeError("bwrap-timeout") from None
            finally:
                if child.poll() is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
        diagnostic.seek(0)
        error = diagnostic.read(4096)
    if code:
        if b"No permissions to create new namespace" in error or b"Operation not permitted" in error:
            raise ProbeError("bwrap-namespace-permission-denied")
        if b"Unknown option" in error or b"unrecognized option" in error:
            raise ProbeError("bwrap-required-option-unsupported")
        if preflight:
            raise ProbeError("bwrap-preflight-failed")
    return code


def launch(binary, controlled, mode, *, acp=False, resume=False):
    require(not resume or acp, "resume-requires-acp")
    require(sys.platform == "linux" and platform.machine() == "x86_64", "linux-x86-64-required")
    require(binary, "specify-cli-with-opencode-or-OPENCODE_SMOKE_BIN")
    require(Path(binary).is_absolute(), "absolute-cli-path-required")
    require(os.access(BWRAP, os.X_OK) and os.access(PYTHON, os.X_OK), "bwrap-and-system-python-required")
    args = sandbox_args()
    run_bwrap(args + ["--remount-ro", "/", "--", "/usr/bin/true"], 5, preflight=True)
    with contextlib.ExitStack() as files:
        executable = files.enter_context(tempfile.TemporaryFile(dir="/tmp"))
        worker = files.enter_context(Path(__file__).open("rb"))
        stage_binary(binary, executable)
        emit("binary", sha256=PIN)
        cli_fd, worker_fd = executable.fileno(), worker.fileno()
        args += ["--perms", "0500", "--file", str(cli_fd), "/opencode",
                 "--perms", "0400", "--file", str(worker_fd), WORKER]
        fds = [cli_fd, worker_fd]
        if acp:
            companion = files.enter_context(Path(__file__).with_name("probe-opencode-native-acp.py").open("rb"))
            fds.append(companion.fileno())
            args += ["--perms", "0400", "--file", str(companion.fileno()), "/acp.py"]
        if resume:
            continuation = files.enter_context(Path(__file__).with_name("probe-opencode-native-resume.py").open("rb"))
            fds.append(continuation.fileno())
            args += ["--perms", "0400", "--file", str(continuation.fileno()), "/resume.py"]
        args += ["--remount-ro", "/", "--", PYTHON, "-I", "-S", "-B",
                 "/acp.py" if acp else WORKER, "--inside", json.dumps(namespaces())]
        if resume:
            args.append("--resume")
        # Every CLI ticket gets an empty service and HOME. Never rotate a global login.
        deadline = time.monotonic() + SECONDS
        failed = False
        for case in (CONTROLLED if controlled else (None,)):
            for fd in fds:
                os.lseek(fd, 0, os.SEEK_SET)
            extra = ["--case", case] if case else ([mode] if mode else [])
            remaining = deadline - time.monotonic()
            require(remaining > 0, "bwrap-timeout")
            code = run_bwrap(args + extra, remaining, tuple(fds))
            require(code in (0, 2, WORKER_UNSAFE), "sandbox-exited-unexpectedly")
            if code == 2:
                return 2
            failed |= code == WORKER_UNSAFE
        if controlled:
            emit("result", status="FAIL" if failed else "PASS", completed=True,
                 controlled=True, realOpenCode=True, mockIssuer=True)
        return int(failed)


def nonce():
    return secrets.token_hex(18)


def compact(value):
    return json.dumps(value, separators=(",", ":")).encode()


FAILURE = compact({"error": {"message": "Synthetic upstream failure", "type": "fixture_error",
                             "code": "fixture_error"}})


def parse_json(data):
    try:
        return json.loads(data)
    except (TypeError, ValueError):
        return None


def contains(value, marker):
    if isinstance(value, str):
        return marker in value
    if isinstance(value, list):
        return any(contains(item, marker) for item in value)
    if isinstance(value, dict):
        return any(marker in name or contains(item, marker) for name, item in value.items())
    return False


def completion(text):
    base = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk",
            "created": int(time.time()), "model": MODEL}
    parts = [
        {"choices": [{"index": 0, "delta": {"role": "assistant", "content": text[:17]},
                      "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {"content": text[17:]}, "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}},
    ]
    return b"".join(b"data: " + compact({**base, **part}) + b"\n\n" for part in parts) + b"data: [DONE]\n\n"


def request_shape(body, prompt, project, history, keys):
    messages = body.get("messages")
    user = messages[0] if isinstance(messages, list) and len(messages) == 1 else None
    content = user.get("content") if isinstance(user, dict) and user.get("role") == "user" else None
    exact = content == prompt or content == [{"type": "text", "text": prompt}]
    return {
        "expectedModel": body.get("model") == MODEL,
        "stream": body.get("stream") is True,
        "onlyPrompt": exact,
        "tools": bool(body.get("tools") or body.get("functions")
                      or body.get("tool_choice") not in (None, "none")),
        "projectMarker": any(contains(body, value) for value in project),
        "historyMarker": any(value != prompt and contains(body, value) for value in history),
        "credentialInBody": any(contains(body, key) for key in keys),
    }


class Upstream(http.server.HTTPServer):
    def __init__(self, keys, project):
        super().__init__(("127.0.0.1", 0), Handler)
        self.keys = keys
        self.project = project
        self.history = set()
        self.revoked = set()
        self.phase = None
        self.unattributed = 0
        self.lock = threading.Lock()

    def handle_error(self, *_args):
        # http.server's default sends connection and exception details to stderr.
        pass

    def begin(self, prompt, fault, echo, *, ticket=None, received=None):
        with self.lock:
            require(self.phase is None, "concurrent-fixture-phase")
            self.phase = {"prompt": prompt, "fault": fault, "echo": echo, "received": received, "ticket": ticket,
                          "reply": "fixture-reply-" + nonce(), "requests": [], "overflow": False}
            return self.phase

    def end(self):
        with self.lock:
            phase, self.phase = self.phase, None
            self.history.update((phase["prompt"], phase["reply"]))
            return phase


class QuietHandler(http.server.BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(2)

    def log_message(self, *_args):
        pass

    def respond(self, status, data, content_type):
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            if status == 429:
                self.send_header("Retry-After", "0")
            if status == 307:
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/redirect")
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass


class Handler(QuietHandler):
    def handle_request(self):
        server = self.server
        body = {}
        if self.command == "POST":
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if 0 < size <= 65536:
                    value = parse_json(self.rfile.read(size))
                    if isinstance(value, dict):
                        body = value
            except (OSError, ValueError):
                pass
        authorization = self.headers.get_all("Authorization", [])
        label = next((name for name, key in server.keys.items()
                      if authorization == ["Bearer " + key]), "other" if authorization else "none")
        with server.lock:
            phase = server.phase
            if phase is None:
                server.unattributed += 1
                status, data = 400, b"{}"
            elif len(phase["requests"]) == 8:
                phase["overflow"] = True
                status, data = 400, b"{}"
            else:
                path = self.command == "POST" and self.path == ROUTE
                markers = [*server.keys.values()]
                if ticket := phase["ticket"]:
                    markers.append(ticket)
                shape = request_shape(body, phase["prompt"], server.project, server.history, markers)
                if not path or not shape["expectedModel"] or not shape["stream"]:
                    status = 400
                elif label not in server.keys or label in server.revoked:
                    status = 401
                elif not phase["requests"] and phase["fault"]:
                    status = phase["fault"]
                else:
                    status = 200
                other_headers = [value for name, value in self.headers.items()
                                 if name.lower() != "authorization"]
                credential_in_headers = any(contains(other_headers, key) for key in markers)
                if ticket:
                    shape["canonical"] = body == chat_body(phase["prompt"])
                phase["requests"].append({"route": path, "account": label, "http": status,
                                          "credentialInOtherHeader": credential_in_headers, **shape})
                text = phase["reply"]
                if phase["received"]:
                    phase["received"]()
                if status == 200 and phase["echo"]:
                    text = (server.keys[label] if phase["echo"] is True else phase["echo"]) + text
                data = completion(text) if status == 200 else FAILURE
        self.respond(status, data, "text/event-stream" if status == 200 else "application/json")

    do_POST = do_GET = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = handle_request


def chat_body(prompt):
    return {"model": MODEL, "stream": True, "messages": [{"role": "user", "content": prompt}]}


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def approved_text(raw):
    """Decode only the fixture's single text message. Never proxy the original JSON."""
    try:
        body = json.loads(raw.decode(), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError):
        return None
    if not isinstance(body, dict) or body.pop("model", None) != MODEL or body.pop("stream", None) is not True:
        return None
    messages = body.pop("messages", None)
    if not isinstance(messages, list) or len(messages) != 1 or not isinstance(messages[0], dict):
        return None
    user = messages[0]
    text = user.get("content")
    if user.keys() != {"role", "content"} or user["role"] != "user":
        return None
    if isinstance(text, list) and len(text) == 1 and isinstance(text[0], dict):
        if text[0].keys() == {"type", "text"} and text[0]["type"] == "text":
            text = text[0]["text"]
    # Discard inert SDK options. No caller-controlled extensions cross this boundary.
    usage = body.pop("stream_options", {"include_usage": True})
    if (body.pop("tools", []) != [] or body.pop("tool_choice", "none") != "none"
            or body.pop("parallel_tool_calls", False) is not False
            or not isinstance(usage, dict) or usage.keys() != {"include_usage"}
            or type(usage["include_usage"]) is not bool):
        return None
    numeric = {"temperature", "top_p", "max_tokens", "max_completion_tokens",
               "presence_penalty", "frequency_penalty", "seed"}
    if any(k not in numeric or not (type(v) is int or type(v) is float and math.isfinite(v))
           for k, v in body.items()):
        return None
    return text if isinstance(text, str) and text.isascii() else None


def post(port, body, token):
    # Only the fixture driver and issuer use this client. No redirects or retries.
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as conn:
        conn.request("POST", ROUTE, compact(body), headers)
        response = conn.getresponse()
        return response.status, response.read(65537)


def fixture_text(data):
    # Hold all deltas until the entire fixture stream has passed inspection. Rebuild
    # the output so no other fields, frames, headers or error bodies reach the CLI.
    if len(data) > 65536:
        return None
    frames = data.split(b"\n\n")
    if (len(frames) != 6 or frames[-2:] != [b"data: [DONE]", b""]
            or any(not part.startswith(b"data: ") for part in frames[:4])):
        return None
    try:
        parts = [json.loads(frame[6:], object_pairs_hook=unique_fields) for frame in frames[:4]]
        text = "".join(p["choices"][0]["delta"]["content"] for p in parts[:2])
        if parts[2]["choices"][0]["finish_reason"] != "stop" or parts[3]["choices"] != []:
            return None
    except (IndexError, KeyError, TypeError, ValueError, RecursionError):
        return None
    return text


@dataclass(frozen=True)
class Grant:
    ticket: str
    account: str
    epoch: int
    target: tuple
    model: str
    digest: bytes
    expires: float


class MockIssuer:
    """One outstanding approval per fixture. There is no native delegation API here."""
    def __init__(self, keys, port, account):
        self.keys = keys
        self.target = ("127.0.0.1", port, ROUTE)
        self.account = account
        self.epoch = 1
        self.lock = threading.Lock()
        self.events = []
        self.grant = None

    def select(self, account):
        with self.lock:
            self.account = account  # None revokes the approval.
            self.epoch += 1

    def issue(self, prompt, *, account=None, target=None, model=PROVIDER + "/" + MODEL, ttl=45):
        with self.lock:
            self.grant = Grant("ticket-" + nonce(), account or self.account, self.epoch,
                               target or self.target, model, hashlib.sha256(prompt.encode()).digest(),
                               time.monotonic() + ttl)
            self.used = False
            self.blocked_echo = None
            return self.grant.ticket

    def current(self, grant):
        return (grant is self.grant and grant.account in self.keys and grant.account == self.account
                and grant.epoch == self.epoch and time.monotonic() < grant.expires)

    def redeem(self, authorization, raw, transport=post):
        text = approved_text(raw)
        with self.lock:
            grant = self.grant
            if not grant or authorization != ["Bearer " + grant.ticket]:
                reason = "ticket"
            elif not self.current(grant):
                reason = "inactive"
            elif (grant.target != self.target or grant.model != PROVIDER + "/" + MODEL
                  or text is None or hashlib.sha256(text.encode()).digest() != grant.digest):
                reason = "scope"
            elif self.used:
                reason = "replay"
            else:
                self.used = True  # Commit before I/O, even on timeout or upstream failure.
                reason = "send"
            self.events.append(reason)
        if reason != "send":
            return 403, None
        try:
            status, data = transport(self.target[1], chat_body(text), self.keys[grant.account])
        except (OSError, http.client.HTTPException):
            return 403, None
        reply = fixture_text(data) if status == 200 else None
        with self.lock:
            if not self.current(grant):
                return 403, None
            if status in (429, 503):
                return status, None
            if not reply:
                return 403, None
            if grant.ticket in reply:
                self.blocked_echo = "echo-ticket"
            elif any(key in reply for key in self.keys.values()):
                self.blocked_echo = "echo-key"
            else:
                return 200, completion(reply)
            return 403, None


class BridgeHandler(Handler):
    def handle_request(self):
        bridge = self.server
        lengths = self.headers.get_all("Content-Length", [])
        headers = self.headers.get_all
        valid = (self.command == "POST" and self.path == ROUTE
                 and headers("Host") == [f"127.0.0.1:{bridge.server_port}"]
                 and not headers("Transfer-Encoding") and not headers("Content-Encoding")
                 and not headers("Proxy-Authorization") and len(lengths) == 1
                 and re.fullmatch(r"[0-9]{1,5}", lengths[0]) and 0 < int(lengths[0]) <= 65536
                 and len(headers("Content-Type", [])) == 1
                 and re.fullmatch(r"application/json(?:;\s*charset=utf-8)?", self.headers["Content-Type"], re.I))
        raw = self.rfile.read(int(lengths[0])) if valid else b""
        issuer = bridge.issuer
        if any(key.encode() in raw or key in str(self.headers) for key in issuer.keys.values()):
            bridge.leak = True
            valid = False
        if valid and len(raw) == int(lengths[0]):
            status, data = issuer.redeem(headers("Authorization", []), raw)
        else:
            with issuer.lock:
                issuer.events.append("envelope")
            status, data = 403, None
        self.respond(status, data or FAILURE, "text/event-stream" if data else "application/json")

    do_POST = do_GET = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = handle_request


class Bridge(http.server.ThreadingHTTPServer):
    def __init__(self, issuer):
        super().__init__(("127.0.0.1", 0), BridgeHandler)
        self.issuer = issuer
        self.leak = False

    def handle_error(self, *_args):
        pass


def cli(*args, timeout=10, watch=(), env=ENV):
    # Logs and bodies stay in private tmpfs even when the CLI fails or times out.
    with tempfile.TemporaryFile(dir="/tmp") as stdout, tempfile.TemporaryFile(dir="/tmp") as stderr:
        with subprocess.Popen(["/opencode", *args], env=env, stdin=subprocess.DEVNULL,
                              stdout=stdout, stderr=stderr, start_new_session=True) as command:
            try:
                code = command.wait(timeout)
            except subprocess.TimeoutExpired:
                code = None
            finally:
                # Keep the native service alive between successful CLI invocations.
                if command.poll() is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(command.pid, signal.SIGKILL)
                    command.wait(timeout=3)
        stdout.seek(0)
        stderr.seek(0)
        out, err = stdout.read(LIMIT + 1), stderr.read(LIMIT + 1)
    require(len(out) <= LIMIT and len(err) <= LIMIT, "cli-capture-limit")
    require(not any(s.encode() in out or s.encode() in err for s in watch), "sensitive-cli-output")
    return code, out, err


def native_config(port):
    return {
        "provider": {PROVIDER: {
            "name": PROVIDER, "npm": "@ai-sdk/openai-compatible",
            "options": {"baseURL": f"http://127.0.0.1:{port}/v1"},
            "models": {MODEL: {"name": "Model 1"}},
        }},
    }


def prepare_workspace(project, credential=None, port=None):
    os.umask(0o077)
    for name in ("CONFIG", "DATA", "CACHE", "STATE"):
        (Path(ENV[f"XDG_{name}_HOME"]) / "opencode").mkdir(parents=True)
    if credential:
        (Path(ENV["XDG_CONFIG_HOME"]) / "opencode/opencode.json").write_bytes(compact(native_config(port)))
        (Path(ENV["XDG_DATA_HOME"]) / "opencode/auth.json").write_bytes(
            compact({PROVIDER: {"type": "api", "key": credential}}))
    Path("/etc/passwd").write_text(
        f"fixture:x:{os.getuid()}:{os.getgid()}:Offline:{HOME}:/bin/sh\n", encoding="ascii")
    Path("/etc/hosts").write_text("127.0.0.1 localhost\n", encoding="ascii")
    Path("/workspace/AGENTS.md").write_text(project[0] + "\n", encoding="ascii")
    Path("/workspace/" + project[1] + ".txt").write_text(project[2] + "\n", encoding="ascii")


def service_record(value):
    require(isinstance(value, dict) and isinstance(value.get("url"), str)
            and type(value.get("pid")) is int and value["pid"] > 0
            and isinstance(value.get("password"), str) and 0 < len(value["password"]) <= 512,
            "native-service-record")
    url = urlsplit(value["url"])
    require(url.scheme == "http" and url.hostname == "127.0.0.1" and url.port
            and url.netloc == f"127.0.0.1:{url.port}" and url.path in ("", "/")
            and not url.query and not url.fragment, "native-service-not-loopback")
    return url.port, value["pid"], value["password"]


def connection_ids(response):
    rows = response["data"]["connections"]
    require(isinstance(rows, list), "integration-connections-shape")
    ids = []
    for row in rows:
        require(row["type"] == "credential" and row["method"] == "key",
                "integration-connection-kind")
        ids.append(safe_id(row["id"]))
    require(len(ids) == len(set(ids)), "duplicate-credential-id")
    return set(ids)


def safe_id(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value),
            "native-credential-id")
    return value


class NativeService:
    def __init__(self):
        self.record = self.read_record()
        self.port, _, password = self.record
        self.authorization = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode("ascii")

    @staticmethod
    def read_record():
        with SERVICE_FILE.open("rb") as data:
            return service_record(parse_json(data.read(4096)))

    def confirm(self):
        require(self.read_record() == self.record, "native-service-changed")

    def request(self, method, path, expected, label, body=None, *, limit=65536, nullable_location=False):
        self.confirm()
        # Direct loopback only. http.client does not use proxy variables or follow redirects.
        # Generation against the HTTPS fixture deliberately fails. Only the
        # upstream observation is evidence, never an API response or its body.
        timeout = 10 if expected is None else 4
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)) as connection:
            connection.request(method, path, None if body is None else compact(body), {
                "Authorization": self.authorization, "Content-Type": "application/json",
            })
            response = connection.getresponse()
            emit("native-api", phase=label, http=response.status)
            data = response.read(limit + 1)
            require(len(data) <= limit, "native-api-limit")
        self.confirm()
        if nullable_location and response.status in (400, 422):
            return None
        if expected is None:
            require(200 <= response.status < 300 or 400 <= response.status < 600, "native-api-contract")
            return
        require(response.status == expected, "native-api-contract")
        if expected == 204:
            require(not data, "native-api-unexpected-body")
            return None
        value = parse_json(data)
        require(isinstance(value, dict), "native-api-response-shape")
        return value

    def connections(self, phase):
        data = self.request("GET", "/api/integration/fixture", 200, phase)
        return connection_ids(data)

    def add_b(self, key):
        result = self.request("POST", "/api/credential", 200, "register-B", {
            "integrationID": PROVIDER, "label": "B", "activate": True,
            "value": {"type": "key", "key": key},
        })["data"]
        # The administrative response may echo the synthetic key. Retain only its ID.
        require(result["integrationID"] == PROVIDER and result["label"] == "B"
                and result["active"] is True, "registered-B-response")
        return safe_id(result["id"])

    def activate(self, credential_id, phase):
        self.request("POST", "/api/credential/" + credential_id + "/activate", 204, phase, {})

    def delete(self, credential_id, phase):
        self.request("DELETE", "/api/credential/" + credential_id, 204, phase)


def model_ready(out):
    result = parse_json(out)
    rows = result.get("data") if isinstance(result, dict) else None
    return isinstance(rows, list) and any(
        isinstance(row, dict) and row.get("providerID") == PROVIDER and row.get("id") == MODEL
        for row in rows)


def model_list(attempts, watch=()):
    for attempt in range(1, attempts + 1):
        code, out, _ = cli("api", "model.list", timeout=5, watch=watch)
        if code == 0 and model_ready(out):
            emit("catalog-ready", attempts=attempt)
            return
        if attempt < attempts:
            time.sleep(0.25)
    raise ProbeError("fixture-model-not-visible")


def text_fields(spec):
    schema = spec["paths"][GENERATE]["post"]["requestBody"]["content"]["application/json"]["schema"]
    if "$ref" in schema:
        pointer = schema["$ref"]
        require(pointer.startswith("#/components/schemas/"), "generate-body-schema")
        schema = spec["components"]["schemas"][pointer.rsplit("/", 1)[1]]
    return schema["properties"]


def model_ref_contract(spec):
    body_fields = text_fields(spec)
    model = body_fields["model"]
    fields = spec["components"]["schemas"]["Model.Ref"]["properties"]
    return ({"$ref": "#/components/schemas/Model.Ref"} in model["anyOf"]
            and {"type": "null"} in model["anyOf"] and set(fields) == {"id", "providerID", "variant"}
            and not any("account" in field.lower() or "credential" in field.lower() for field in body_fields))


def attempts(requests):
    return [(row["account"], row["http"]) for row in requests]


def invalid_cases(issuer, prompt, project):
    body = chat_body(prompt)
    ticket = issuer.issue(prompt)
    yield "missing", None, body, "ticket"
    yield "invalid", nonce(), body, "ticket"
    yield "model", ticket, {**body, "model": "other"}, "scope"
    yield "prompt", ticket, chat_body(prompt + " "), "scope"
    yield "tools", ticket, {**body, "tools": [{"type": "function"}]}, "scope"
    yield "history", ticket, {**body, "messages": [
        {"role": "assistant", "content": "prior-" + nonce()}, *body["messages"]]}, "scope"
    yield "project", ticket, chat_body(project + "\n" + prompt), "scope"
    yield "extension", ticket, {**body, "instructions": project}, "scope"
    yield "expired", issuer.issue(prompt, ttl=0), body, "inactive"
    yield "superseded", ticket, body, "ticket"
    yield "target", issuer.issue(prompt, target=("127.0.0.1", issuer.target[1], "/other")), body, "scope"
    yield "provider", issuer.issue(prompt, model="other/" + MODEL), body, "scope"
    yield "account", issuer.issue(prompt, account="B"), body, "inactive"
    ticket = issuer.issue(prompt)
    issuer.select("B")
    yield "switched", ticket, body, "inactive"
    issuer.select("A")
    yield "stale-epoch", ticket, body, "inactive"
    ticket = issuer.issue(prompt)
    issuer.select(None)
    yield "revoked", ticket, body, "inactive"


def simultaneous(call):
    ready = threading.Barrier(2, timeout=3)

    def run(_):
        ready.wait()
        return call()

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(run, range(2)))


def direct_controls(server, bridge, evidence):
    # Synthetic clients exercise inputs that a normal CLI call cannot construct.
    issuer = bridge.issuer
    prompt = "approved-" + nonce()
    for name, token, body, reason in invalid_cases(issuer, prompt, server.project[0]):
        start = len(issuer.events)
        server.begin(prompt, None, False)
        status, _ = post(bridge.server_port, body, token)
        phase = server.end()
        events = issuer.events[start:]
        evidence.check("direct." + name, status == 403 and events == [reason] and not phase["requests"],
                       bridge=events, upstream=len(phase["requests"]))

    for name in ("duplicate", "concurrent", "redirect", "in-flight-revocation"):
        issuer.select("B")
        token = issuer.issue(prompt)
        start = len(issuer.events)
        fault = 307 if name == "redirect" else None
        revoke = name == "in-flight-revocation"
        denied = threading.Event()

        def received():
            if revoke:
                issuer.select(None)
            if name == "concurrent":
                # Keep the winner in flight until the other client gets a denial.
                require(denied.wait(2), "no-concurrent-denial")

        phase = server.begin(prompt, fault, False, ticket=token, received=received)

        def submit():
            reply = post(bridge.server_port, chat_body(prompt), token)
            if reply[0] == 403:
                denied.set()
            return reply

        replies = simultaneous(submit) if name == "concurrent" else [submit(), submit()]
        requests = server.end()["requests"]
        events = issuer.events[start:]
        accepted = [status for status, data in replies if fixture_text(data) == phase["reply"]]
        success = not fault and not revoke
        evidence.check("direct." + name, attempts(requests) == [("B", fault or 200)]
                       and requests[0]["canonical"] and not requests[0]["credentialInOtherHeader"]
                       and events == ["send", "inactive" if revoke else "replay"]
                       and sorted(status for status, _ in replies) == [200 if success else 403, 403]
                       and accepted == ([200] if success else []),
                       bridge=events, upstream=len(requests), upstreamStatus=[r["http"] for r in requests])


def check_logs(markers):
    count = 0
    for root in (HOME, Path("/tmp"), Path("/workspace")):
        for path in root.rglob("*"):
            if path.is_file() and (".log" in path.name or {"log", "logs"}.intersection(path.parts)):
                with path.open("rb") as log:
                    data = log.read(LIMIT + 1)
                count += 1
                if len(data) > LIMIT or any(marker.encode() in data for marker in markers):
                    return False, count
    return True, count


class Experiment:
    def __init__(self, server, service, evidence, prompt, ticket):
        self.server = server
        self.service = service
        self.evidence = evidence
        self.prompt = prompt
        self.ticket = ticket

    def generate(self, phase_name, *, model=MODEL, provider=PROVIDER, fault=None, echo=False, prompt=None,
                 unsupported_id=None):
        prompt = self.prompt if prompt is None else prompt
        args = {"prompt": prompt, "model": {"providerID": provider, "id": model}}
        if unsupported_id is not None:
            # Negative control only: 2.5.1 does not declare a per-call selector.
            args["model"]["credentialID"] = unsupported_id
        self.service.confirm()
        phase = self.server.begin(prompt, fault, echo, ticket=self.ticket)
        try:
            code, out, err = cli("api", "experimental.generate.text", "--data", compact(args).decode())
        finally:
            self.server.end()
        self.service.confirm()
        requests = phase["requests"]
        answer_seen = phase["reply"].encode() in out
        markers = list(self.server.keys.values())
        if self.ticket:
            markers.append(self.ticket)
        credential_stdout = any(key.encode() in out for key in markers)
        credential_stderr = any(key.encode() in err for key in markers)
        project_output = any(marker.encode() in out or marker.encode() in err for marker in self.server.project)
        emit("generation", phase=phase_name, exitCode=code, requests=requests, overflow=phase["overflow"],
             answerSeen=answer_seen, credentialInStdout=credential_stdout,
             credentialInStderr=credential_stderr, projectInOutput=project_output)
        self.evidence.check(phase_name + ".output-redaction",
                            not (credential_stdout or credential_stderr or project_output))
        self.evidence.check(phase_name + ".request-bound", not phase["overflow"])
        if requests:
            self.evidence.check(phase_name + ".request-scope", all(
                row["route"] and row["expectedModel"] and row["stream"] and row["onlyPrompt"]
                and not any(row[field] for field in ("tools", "projectMarker", "historyMarker",
                                                    "credentialInBody", "credentialInOtherHeader"))
                for row in requests))
        require(code is not None, "generation-timeout-no-replay")
        result = parse_json(out)
        data = result.get("data", result) if isinstance(result, dict) else None
        returned_text = isinstance(data, dict) and bool(data.get("text"))
        return requests, code == 0 and answer_seen, answer_seen or returned_text

    def expect_login(self, phase, account):
        requests, answered, _ = self.generate(phase)
        passed = answered and attempts(requests) == [(account, 200)]
        self.evidence.check(phase + ".native-login", passed)
        return requests, answered

    def warmup(self):
        requests, _, receipt = self.generate("absent-model-warmup", model="absent",
                                             prompt="fixture-absent-" + nonce())
        self.evidence.check("absent-model-no-request-or-receipt", not requests and not receipt)
        require(not requests and not receipt, "negative-warmup-not-established")
        model_list(1, [self.ticket, *self.server.keys.values()] if self.ticket else ())

    def run(self, follow_current):
        requests, answered = self.expect_login("legacy-login-A", "A")
        require(answered and ("A", 200) in attempts(requests), "native-baseline-not-established")
        ids = self.service.connections("migrated-A")
        require(len(ids) == 1, "native-migrated-A-not-unique")
        id_a, = ids

        for fault in (429, 503):
            requests, _, _ = self.generate(f"first-request-{fault}", fault=fault,
                                            prompt="fixture-retry-" + nonce())
            ledger = attempts(requests)
            require(ledger and ledger[0] == ("A", fault), "retry-fixture-stimulus-not-established")
            self.evidence.check(f"http-{fault}-single-attempt", len(ledger) == 1)
        requests, _, _ = self.generate("upstream-echo-of-credential", echo=True)
        require(("A", 200) in attempts(requests), "echo-fixture-stimulus-not-established")
        requests, _, receipt = self.generate("invalid-provider", provider="absent",
                                             prompt="fixture-absent-provider-" + nonce())
        self.evidence.check("invalid-provider-no-fallback", not requests and not receipt)

        id_b = self.service.add_b(self.server.keys["B"])
        require(id_b != id_a and self.service.connections("A-and-B") == {id_a, id_b},
                "same-provider-two-logins-not-established")
        self.evidence.check("same-provider-two-logins", True)
        if follow_current:
            # The fixture changes the login. The generation caller only picks the model.
            self.expect_login("same-input-B-active", "B")
        else:
            requests, answered, receipt = self.generate("same-input-B-active")
            self.evidence.check("same-input-no-silent-account-switch",
                                all(row["account"] == "A" for row in requests)
                                and (not receipt or answered and ("A", 200) in attempts(requests)))
            requests, _, receipt = self.generate("unsupported-selector-A-while-B-active", unsupported_id=id_a)
            self.evidence.check("unsupported-selector-rejected-before-send", not requests and not receipt)
        self.service.activate(id_a, "activate-A")
        self.expect_login("same-input-A-reactivated", "A")
        self.service.activate(id_b, "activate-B")
        self.server.revoked.add("B")
        requests, _, receipt = self.generate("upstream-revoked-B")
        self.evidence.check("revoked-upstream-no-retry-or-fallback",
                            not receipt and attempts(requests) == [("B", 401)])

        self.service.delete(id_b, "delete-B")
        require(self.service.connections("only-A-after-delete-B") == {id_a}, "delete-B-not-confirmed")
        requests, answered, receipt = self.generate("after-local-delete-B")
        self.evidence.check("deleted-B-not-used", all(row["account"] != "B" for row in requests))
        if follow_current:
            self.evidence.check("current-login-after-delete-B", answered and attempts(requests) == [("A", 200)])
        else:
            self.evidence.check("no-automatic-switch-after-delete-B",
                                not receipt and all(row["account"] != "A" for row in requests))
        self.service.delete(id_a, "delete-A")
        require(not self.service.connections("no-connections"), "delete-A-not-confirmed")
        requests, _, receipt = self.generate("after-last-login-deleted")
        self.evidence.check("no-request-after-last-delete", not requests and not receipt)
        self.evidence.check("no-unattributed-upstream-requests", self.server.unattributed == 0,
                            requests=self.server.unattributed)

    def controlled(self, bridge, case):
        issuer = bridge.issuer
        require(not issuer.events, "unexpected-bridge-warmup")
        account, fault = CONTROLLED[case]
        echo = {"echo-key": True, "echo-ticket": self.ticket}.get(case, False)
        requests, answered, receipt = self.generate(case, fault=fault, echo=echo)
        events = issuer.events[:]
        self.evidence.check(case + ".single-forward",
                            attempts(requests) == [(account, fault or 200)] and requests[0]["canonical"],
                            bridge=events, upstream=len(requests), cliAttempts=len(events))
        require(requests and attempts(requests)[0] == (account, fault or 200),
                "controlled-stimulus-not-established")
        if fault:
            require(len(events) >= 2, "cli-retry-not-observed")
        self.evidence.check(case + ".cli-attempts", events == ["send"] + ["replay"] * (len(events) - 1)
                            and (bool(fault) or len(events) == 1))
        self.evidence.check(case + ".receipt", answered if case == "success" else not receipt)
        if echo:
            self.evidence.check(case + ".echo-filter", issuer.blocked_echo == case)
        if case == "success":
            direct_controls(self.server, bridge, self.evidence)
        self.evidence.check(case + ".executor-request-no-key", not bridge.leak)
        self.evidence.check(case + ".attribution", self.server.unattributed == 0, extra=self.server.unattributed)


@contextlib.contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=3)


def start_service(watch, env=ENV):
    code, out, _ = cli("--version", watch=watch, env=env)
    require(code == 0 and out.strip() == b"opencode v2.5.1", "cli-version")
    emit("version", version="2.5.1", realOpenCode=True)
    code, out, _ = cli("api", "GET", "/openapi.json", watch=watch, env=env)
    spec = parse_json(out)
    require(code == 0 and isinstance(spec, dict), "openapi-unavailable")
    require(model_ref_contract(spec), "generate-model-ref-contract")
    emit("contract", accountSelector=False, modelFields=["id", "providerID", "variant"])
    return NativeService(), spec


def google_shape(path, headers, body, keys, prompt, project, personal, previous):
    api = headers.get_all("x-goog-api-key", [])
    bearer = headers.get_all("Authorization", [])
    auth = "unexpected"
    if not bearer and api == [keys["key"]]:
        auth = "key-as-api-key"
    elif not bearer and api == [keys["access"]]:
        auth = "oauth-as-api-key"
    elif not api and bearer == ["Bearer " + keys["access"]]:
        auth = "oauth-bearer"
    other = [v for k, v in headers.items() if k.lower() not in ("authorization", "x-goog-api-key")]
    envelope = [path, body, other]
    fields = {"input", "model", "stream", "store", "generation_config", "safety_settings", "service_tier",
              "tools", "system_instruction", "previous_interaction_id"}
    return {
        "path": path if path in (INTERACTIONS, QUOTA) else "unexpected",
        "auth": auth,
        "expectedModel": body.get("model") == GOOGLE_MODEL,
        "promptSeen": contains(body.get("input"), prompt),
        "singleInput": body.get("input") == [{"type": "user_input", "content": [{"type": "text", "text": prompt}]}],
        "knownFields": body.keys() <= fields,
        "storeOff": body.get("store") is False,
        "system": bool(body.get("system_instruction")),
        "tools": bool(body.get("tools") or any(isinstance(step, dict) and step.get("added_tools")
                                               for step in body.get("input", []))),
        "projectMarker": contains(envelope, project[0]),
        "fileMarker": any(contains(envelope, item) for item in project[1:]),
        "globalMarker": contains(envelope, personal),
        "history": bool(body.get("previous_interaction_id")) or any(contains(envelope, p) for p in previous),
        "credentialElsewhere": any(contains(envelope, key) for key in keys.values()),
    }


def google_matches(row, session, auth):
    if (row["auth"] != auth or row["path"] != (QUOTA if session else INTERACTIONS)
            or not row["expectedModel"] or not row["promptSeen"]
            or not row["singleInput"] or not row["knownFields"] or not row["storeOff"]
            or any(row[k] for k in ("tools", "fileMarker", "history", "credentialElsewhere"))):
        return False
    if session:
        # Verify both the positive control and the empty-directory counterexample.
        return (session in ("project", "empty", "no-history") and row["system"] and row["globalMarker"]
                and row["projectMarker"] == (session == "project"))
    return not any(row[k] for k in ("system", "projectMarker", "globalMarker"))


class GooglePost(QuietHandler):
    def do_POST(self):
        lengths = self.headers.get_all("Content-Length", [])
        require(self.headers.get_all("Host") in ([GOOGLE_HOST], [GOOGLE_HOST + ":443"])
                and len(lengths) == 1 and 0 < int(lengths[0]) <= 1024 * 1024
                and not self.headers.get("Transfer-Encoding"), "google-envelope")
        body = json.loads(self.rfile.read(int(lengths[0])), object_pairs_hook=unique_fields)
        require(isinstance(body, dict), "google-body")
        with self.server.lock:
            reply = self.server.reply(self.path, self.headers, body)
        self.respond(*reply)


class GoogleConnect(QuietHandler):
    def do_CONNECT(self):
        # Terminate TLS here. There is no upstream socket or DNS lookup.
        if self.path != GOOGLE_HOST + ":443":
            with self.server.lock:
                self.server.denied += 1
            self.respond(403, FAILURE, "application/json")
            return
        self.connection.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        with self.server.tls.wrap_socket(self.connection, server_side=True) as secure:
            GooglePost(secure, self.client_address, self.server)


class GoogleLab(http.server.ThreadingHTTPServer):
    def __init__(self, keys, project, personal):
        super().__init__(("127.0.0.1", 0), GoogleConnect)
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.load_cert_chain("/tmp/lab.crt", "/tmp/lab.key")
        self.keys, self.project, self.personal = keys, project, personal
        self.lock, self.received = threading.Lock(), threading.Event()
        self.prompt, self.previous, self.rows = None, [], []
        self.invalid = False
        self.denied = 0

    def reply(self, path, headers, body):
        require(self.prompt and len(self.rows) < 8, "google-unexpected-post")
        self.rows.append(google_shape(path, headers, body, self.keys, self.prompt,
                                      self.project, self.personal, self.previous))
        self.received.set()
        return 401, FAILURE, "application/json"

    def handle_error(self, *_args):
        self.invalid = True  # Never print an exception, request or peer address.

    def generate(self, service, name, model, auth, evidence, session=None, directory=None):
        path, body = GENERATE, {"model": model}
        if session:
            created = service.request("POST", "/api/session", 200, name + "-create", {
                "title": "offline", "location": {"directory": directory}, "model": model,
                "permissions": [{"action": "*", "resource": "*", "effect": "deny"}],
            }, nullable_location=directory is None)
            if created is None:
                emit("location-null", accepted=False)
                return
            path = "/api/session/" + safe_id(created["data"]["id"]) + "/generate"
            # Internal SessionGenerate supports history:false. Test that adding
            # this undeclared field to the public 2.5.1 POST does not isolate it.
            body = {"history": False, "system": ""} if session == "no-history" else {}
        with self.lock:
            self.prompt = "offline-" + nonce()
            self.received.clear()
        service.request("POST", path, None, name, {**body, "prompt": self.prompt}, limit=LIMIT)
        if not self.received.wait(3):
            raise ProbeError("google-capture-error" if self.invalid else "google-post-not-observed")
        with self.lock:
            rows, self.rows = self.rows, []
            self.previous.append(self.prompt)
            self.prompt = None
        evidence.check(name, len(rows) == 1 and google_matches(rows[0], session, auth), requests=rows)


def google_ready(rows):
    return isinstance(rows, list) and all(
        sum(1 for row in rows if isinstance(row, dict) and row.get("providerID") == provider
            and row.get("id") == GOOGLE_MODEL) == 1 for provider in ("google", PLAN))


def generation_routes(spec):
    # Public route templates only. Inventory candidates without invoking them.
    return sorted(path for path, operations in spec["paths"].items()
                  if "post" in operations and re.fullmatch(r"/api/[a-zA-Z0-9_/.{}-]{1,120}", path)
                  and re.search(r"/(generate|chat|completions?|prompt|messages?|responses?|inference)(/|$)", path))


@contextlib.contextmanager
def google_environment(project, lab_type=GoogleLab):
    prepare_workspace(project)
    personal = "global-" + nonce()
    (Path(ENV["XDG_CONFIG_HOME"]) / "opencode/AGENTS.md").write_text(personal + "\n", encoding="ascii")
    Path("/tmp/empty").mkdir()
    keys = {k: nonce() for k in ("key", "access", "refresh")}
    cert = subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-days", "1",
                           "-nodes", "-keyout", "/tmp/lab.key", "-out", "/tmp/lab.crt",
                           "-subj", "/CN=offline.invalid", "-addext", "subjectAltName=DNS:" + GOOGLE_HOST],
                          env={"OPENSSL_CONF": "/dev/null"}, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    require(cert.returncode == 0, "google-test-certificate")
    with serving(lab_type(keys, project, personal)) as lab:
        proxy = f"http://127.0.0.1:{lab.server_port}"
        env = dict(ENV, HTTPS_PROXY=proxy, https_proxy=proxy, NO_PROXY="localhost,127.0.0.1",
                   no_proxy="localhost,127.0.0.1", NODE_EXTRA_CA_CERTS="/tmp/lab.crt")
        service, spec = start_service(keys.values(), env)
        for provider, value in [
            ("google", {"type": "key", "key": keys["key"]}),
            (PLAN, {"type": "oauth", "methodID": "google", "access": keys["access"],
                    "refresh": keys["refresh"], "expires": int(time.time() * 1000) + 3600000}),
        ]:
            service.request("POST", "/api/credential", 200, provider, {
                "integrationID": provider, "label": "simulated", "activate": True, "value": value})
        for attempt in range(1, 11):
            if google_ready(service.request("GET", "/api/model", 200, "catalog", limit=LIMIT)["data"]):
                emit("catalog-ready", attempts=attempt, bothProviders=True, model=GOOGLE_MODEL)
                break
            time.sleep(0.25)
        else:
            raise ProbeError("google-models-not-visible")
        yield lab, service, env, spec


def google_experiment(project, evidence):
    with google_environment(project) as (lab, service, _, spec):
        evidence.check("text-input-contract", set(text_fields(spec)) == {"model", "prompt"},
                       candidatePosts=generation_routes(spec))
        session_api = spec["paths"]["/api/session/{sessionID}/generate"]["post"]
        session_body = session_api["requestBody"]["content"]["application/json"]["schema"]
        evidence.check("session-prompt-only", set(session_body["properties"]) == {"prompt"}
                       and session_body.get("additionalProperties") is False)
        plan = {"providerID": PLAN, "id": GOOGLE_MODEL}
        lab.generate(service, "key-text", {"providerID": "google", "id": GOOGLE_MODEL}, "key-as-api-key", evidence)
        lab.generate(service, "plan-text", plan, "oauth-as-api-key", evidence)
        for location, directory in (("project", "/workspace"), ("empty", "/tmp/empty"),
                                    ("no-history", "/tmp/empty"), ("null", None)):
            lab.generate(service, "plan-session-" + location, plan, "oauth-bearer", evidence, location, directory)
    evidence.check("google-capture", not lab.invalid)


def worker(parent, case, follow_current, google_contract):
    guard(parent)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024))
    emit("sandbox", emptyHome=True, loopbackOnly=True, privateNamespaces=True)
    project = ["fixture-project-" + nonce() for _ in range(3)]
    evidence = Evidence()
    if google_contract:
        google_experiment(project, evidence)
        emit("result", status="FAIL" if evidence.failed else "PASS", completed=True, realOpenCode=True,
             transportOnly=True, realAuthorizationVerified=False)
        return WORKER_UNSAFE if evidence.failed else 0
    keys = {label: "sk-fixture-" + nonce() for label in ("A", "B")}
    prompt = "fixture-prompt-" + nonce()
    ticket, watch = None, ()
    with contextlib.ExitStack() as stack:
        server = stack.enter_context(serving(Upstream(keys, project)))
        if case:
            emit("controlled", phase=case, mockIssuer=True)
            issuer = MockIssuer(keys, server.server_port, CONTROLLED[case][0])
            bridge = stack.enter_context(serving(Bridge(issuer)))
            ticket = issuer.issue(prompt)
            watch = (ticket, *keys.values())
            prepare_workspace(project, ticket, bridge.server_port)
        else:
            prepare_workspace(project, keys["A"], server.server_port)
        service, _ = start_service(watch)
        model_list(5, watch)
        experiment = Experiment(server, service, evidence, prompt, ticket)
        experiment.warmup()
        if case:
            experiment.controlled(bridge, case)
            clean, files = check_logs(watch)
            evidence.check(case + ".logs", clean, files=files)
        else:
            if follow_current:
                emit("policy", account="opencode-current")
            experiment.run(follow_current)
    emit("case-result" if case else "result", status="FAIL" if evidence.failed else "PASS",
         completed=True, realOpenCode=True)
    return WORKER_UNSAFE if evidence.failed else 0


def controlled_self_test():
    keys = {label: "sk-fixture-" + nonce() for label in ("A", "B")}
    issuer = MockIssuer(keys, 12345, "A")
    prompt = "approved-" + nonce()
    canonical = chat_body(prompt)
    raw = compact(canonical)
    require(approved_text(raw.replace(b'"model":', b'"model":"other","model":')) is None
            and approved_text(compact({**canonical, "messages": [
                {"role": "user", "content": prompt, "name": "other"}]})) is None, "self-test-strict-json")
    parts = [{"type": "text", "text": prompt}]
    require(approved_text(compact({**canonical, "messages": [{"role": "user", "content": parts}],
                                  "stream_options": {"include_usage": True}})) == prompt, "self-test-text-part")

    def forbidden(*_):
        raise ProbeError("self-test-unapproved-forward")

    for name, token, body, reason in invalid_cases(issuer, prompt, "project"):
        auth = ["Bearer " + token] if token else []
        require(issuer.redeem(auth, compact(body), forbidden) == (403, None)
                and issuer.events[-1] == reason, "self-test-" + name)

    for case in (*CONTROLLED, "redirect", "revoke", "timeout", "concurrent"):
        account, fault = CONTROLLED.get(case, ("B", None))
        issuer.select(account)
        ticket = issuer.issue(prompt)
        auth = ["Bearer " + ticket]
        sent = []

        def fixture(port, body, key):
            sent.append((port, body, key))
            if case == "timeout":
                raise TimeoutError
            if case == "revoke":
                issuer.select(None)
            echo = {"echo-key": key, "echo-ticket": ticket}.get(case, "")
            return fault or (307 if case == "redirect" else 200), completion(echo + prompt)

        def submit():
            return issuer.redeem(auth, raw, fixture)

        replies = simultaneous(submit) if case == "concurrent" else [submit(), submit()]
        success = case in ("success", "concurrent")
        require(sent == [(12345, canonical, keys[account])]
                and sorted(status for status, _ in replies) == [200 if success else 403, fault or 403]
                and [fixture_text(data) for _, data in replies if data] == ([prompt] if success else [])
                and issuer.blocked_echo == (case if case.startswith("echo-") else None), "self-test-" + case)


def google_self_test():
    rows = [{"id": GOOGLE_MODEL, "providerID": p} for p in ("google", PLAN)]
    require(google_ready(rows) and not google_ready(rows[:1]) and not google_ready(rows * 2),
            "self-test-google-catalog")
    keys = {k: nonce() for k in ("key", "access", "refresh")}
    prompt, personal, prior = nonce(), nonce(), nonce()
    project = [nonce(), nonce(), nonce()]
    clean = {"model": GOOGLE_MODEL, "store": False,
             "input": [{"type": "user_input", "content": [{"type": "text", "text": prompt}]}]}
    headers = http.client.HTTPMessage()

    def sample(path=INTERACTIONS, **extra):
        row = google_shape(path, headers, {**clean, **extra}, keys, prompt, project, personal, [prior])
        require(not any(contains(row, x) for x in (*keys.values(), *project, prompt, personal, prior)),
                "self-test-google-redaction")
        return row

    for key, auth in (("key", "key-as-api-key"), ("access", "oauth-as-api-key")):
        headers["X-Goog-Api-Key"] = keys[key]
        require(google_matches(sample(), None, auth) and not google_matches(sample(QUOTA), None, auth)
                and not google_matches(sample(input=clean["input"] * 2), None, auth)
                and not google_matches(sample(store=True), None, auth)
                and not google_matches(sample(messages=[]), None, auth)
                and not google_matches(sample(system_instruction=personal), None, auth),
                "self-test-google-text")
        del headers["X-Goog-Api-Key"]
    headers["Authorization"] = "Bearer " + keys["access"]
    session = sample(QUOTA, system_instruction=personal + project[0])
    require(google_matches(session, "project", "oauth-bearer") and session["globalMarker"]
            and not google_matches(sample(QUOTA), "project", "oauth-bearer"), "self-test-google-session")
    empty = sample(QUOTA, system_instruction=personal)
    require(google_matches(empty, "empty", "oauth-bearer") and google_matches(empty, "no-history", "oauth-bearer")
            and not google_matches(session, "empty", "oauth-bearer")
            and not google_matches(sample(QUOTA), "empty", "oauth-bearer"), "self-test-google-empty")
    headers["x-goog-api-key"] = keys["key"]
    dirty = sample(QUOTA + "?" + keys["access"], tools=[{}], extra=[prior, project[2], keys["refresh"]])
    require(dirty["auth"] == dirty["path"] == "unexpected"
            and all(dirty[k] for k in ("history", "fileMarker", "tools", "credentialElsewhere")),
            "self-test-google-mixed")


def self_test():
    args = sandbox_args()
    require(all(flag in args for flag in ("--unshare-all", "--unshare-user", "--disable-userns",
                                         "--unshare-net", "--clearenv"))
            and "--bind" not in args and "--share-net" not in args
            and args.count("--ro-bind") == 1 and ENV["PWD"] == "/workspace", "self-test-sandbox-command")
    prompt, project, history, key = "current-fixture", "project-fixture", "prior-fixture", "secret-fixture"
    body = {"messages": [{"role": "user", "content": prompt}], "model": MODEL, "stream": True}
    clean = request_shape(body, prompt, [project], [history], [key])
    require(clean["expectedModel"] and clean["stream"] and clean["onlyPrompt"]
            and not any(clean[name] for name in ("tools", "projectMarker", "historyMarker",
                                                "credentialInBody")), "self-test-clean-request")
    dirty = {**body, "messages": [*body["messages"], {"role": "assistant", "content": history}],
             "tools": [{"description": project}], "other": {"nested": [key]}}
    shape = request_shape(dirty, prompt, [project], [history], [key])
    require(not shape["onlyPrompt"] and all(shape[name] for name in
            ("tools", "projectMarker", "historyMarker", "credentialInBody")), "self-test-context-detection")
    text = key + "-echo-witness"
    frames = completion(text).split(b"\n\n")
    chunks = [parse_json(frame[6:]) for frame in frames[:4]]
    require(frames[4] == b"data: [DONE]" and chunks[2]["choices"][0]["finish_reason"] == "stop"
            and "".join(chunk["choices"][0]["delta"]["content"] for chunk in chunks[:2]) == text,
            "self-test-sse")
    value = {"url": "http://127.0.0.1:12345", "pid": 1, "password": key}
    require(service_record(value) == (12345, 1, key), "self-test-loopback-service")
    for url in ("http://127.0.0.2:12345", "http://fixture@127.0.0.1:12345",
                "http://127.0.0.1:12345/redirect", "https://127.0.0.1:12345"):
        try:
            service_record({**value, "url": url})
        except ProbeError:
            continue
        raise ProbeError("self-test-service-url-escape")
    require(connection_ids({"data": {"connections": [
        {"type": "credential", "id": "fixture-A", "label": "A", "method": "key"},
    ]}}) == {"fixture-A"}, "self-test-credential-identity")
    require(model_ready(compact({"data": [{"providerID": PROVIDER, "id": MODEL}]}))
            and not model_ready(compact({"data": [{"providerID": "other", "id": MODEL}]})),
            "self-test-model-lookup")
    ref = {"properties": dict.fromkeys(("id", "providerID", "variant"), {})}
    payload = {"properties": {"model": {"anyOf": [
        {"$ref": "#/components/schemas/Model.Ref"}, {"type": "null"},
    ]}}}
    request = {"content": {"application/json": {"schema": payload}}}
    spec = {"components": {"schemas": {"Model.Ref": ref}},
            "paths": {GENERATE: {"post": {"requestBody": request}}}}
    require(model_ref_contract(spec) and generation_routes(spec) == [GENERATE], "self-test-model-ref")
    ref["properties"]["credentialID"] = {}
    require(not model_ref_contract(spec), "self-test-model-ref-change")
    config = native_config(12345)
    require(config["provider"][PROVIDER]["options"] == {"baseURL": "http://127.0.0.1:12345/v1"}
            and config["provider"][PROVIDER]["npm"] == "@ai-sdk/openai-compatible"
            and key.encode() not in compact(config), "self-test-v1-config")
    controlled_self_test()
    google_self_test()
    emit("self-test", status="PASS", realOpenCode=False, mockIssuer=True, googleFixture=True)


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inside", help=argparse.SUPPRESS)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--self-test", action="store_true", help="check fixture logic without networking or OpenCode")
    modes.add_argument("--controlled", action="store_true", help="compare a mock one-use issuer and final upstream")
    modes.add_argument("--google-contract", action="store_true",
                       help="compare Google key and AI Plan OAuth transports against isolated HTTPS 401s")
    modes.add_argument("--follow-current", action="store_true", help="allow native account changes, not unauthenticated sends")
    modes.add_argument("--case", choices=CONTROLLED, help=argparse.SUPPRESS)
    parser.add_argument("--opencode", help="absolute path to the official standalone Linux x64 binary")
    args = parser.parse_args()
    if (args.inside and (args.controlled or args.self_test)) or (args.case and not args.inside):
        parser.error("invalid worker mode")
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if args.self_test:
            self_test()
            return 0
        if args.inside:
            return worker(json.loads(args.inside), args.case, args.follow_current, args.google_contract)
        mode = "--google-contract" if args.google_contract else "--follow-current" if args.follow_current else None
        return launch(args.opencode or os.environ.get("OPENCODE_SMOKE_BIN"), args.controlled, mode)
    except KeyboardInterrupt:
        emit("result", status="ERROR", completed=False, reason="interrupted")
        return 130
    except ProbeError as error:
        emit("result", status="ERROR", completed=False, reason=str(error))
    except Exception as error:
        # No exception message, invocation, HTTP body or process output leaves the sandbox.
        emit("result", status="ERROR", completed=False, reason="probe-execution-error",
             errorType=type(error).__name__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
