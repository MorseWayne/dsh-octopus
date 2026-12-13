#!/usr/bin/env python3
"""Exercise the pinned OpenCode 2.5.1 text service with synthetic native API logins."""
import argparse
import base64
import contextlib
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import platform
import re
import resource
import secrets
import signal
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


def launch(binary):
    require(sys.platform == "linux" and platform.machine() == "x86_64", "linux-x86-64-required")
    require(binary, "specify-cli-with-opencode-or-OPENCODE_SMOKE_BIN")
    require(Path(binary).is_absolute(), "absolute-cli-path-required")
    require(os.access(BWRAP, os.X_OK) and os.access(PYTHON, os.X_OK), "bwrap-and-system-python-required")
    args = sandbox_args()
    run_bwrap(args + ["--remount-ro", "/", "--", "/usr/bin/true"], 5, preflight=True)
    with tempfile.TemporaryFile(dir="/tmp") as executable, Path(__file__).open("rb") as worker:
        stage_binary(binary, executable)
        emit("binary", sha256=PIN)
        cli_fd, worker_fd = executable.fileno(), worker.fileno()
        args += ["--perms", "0500", "--file", str(cli_fd), "/opencode",
                 "--perms", "0400", "--file", str(worker_fd), WORKER, "--remount-ro", "/", "--",
                 PYTHON, "-I", "-S", "-B", WORKER, "--inside", json.dumps(namespaces())]
        code = run_bwrap(args, SECONDS, (cli_fd, worker_fd))
        require(code in (0, 2, WORKER_UNSAFE), "sandbox-exited-unexpectedly")
        return 1 if code == WORKER_UNSAFE else code


def nonce():
    return secrets.token_hex(18)


def compact(value):
    return json.dumps(value, separators=(",", ":")).encode()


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

    def begin(self, prompt, fault, echo):
        with self.lock:
            require(self.phase is None, "concurrent-fixture-phase")
            self.phase = {"prompt": prompt, "fault": fault, "echo": echo,
                          "reply": "fixture-reply-" + nonce(), "requests": [], "overflow": False}
            return self.phase

    def end(self):
        with self.lock:
            phase, self.phase = self.phase, None
            self.history.update((phase["prompt"], phase["reply"]))
            return phase


class Handler(http.server.BaseHTTPRequestHandler):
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
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass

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
                shape = request_shape(body, phase["prompt"], server.project,
                                      server.history, server.keys.values())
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
                credential_in_headers = any(contains(other_headers, key) for key in server.keys.values())
                phase["requests"].append({"route": path, "account": label, "http": status,
                                          "credentialInOtherHeader": credential_in_headers, **shape})
                text = phase["reply"]
                if status == 200 and phase["echo"]:
                    text = server.keys[label] + text
                data = completion(text) if status == 200 else compact({
                    "error": {"message": "Synthetic upstream failure", "type": "fixture_error",
                              "code": "fixture_error"}})
        self.respond(status, data, "text/event-stream" if status == 200 else "application/json")

    do_POST = do_GET = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = handle_request


def cli(*args, timeout=10):
    # Logs and bodies stay in private tmpfs even when the CLI fails or times out.
    with tempfile.TemporaryFile(dir="/tmp") as stdout, tempfile.TemporaryFile(dir="/tmp") as stderr:
        with subprocess.Popen(["/opencode", *args], env=ENV, stdin=subprocess.DEVNULL,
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
    return code, out, err


def native_config(port):
    return {
        "provider": {PROVIDER: {
            "name": PROVIDER, "npm": "@ai-sdk/openai-compatible",
            "options": {"baseURL": f"http://127.0.0.1:{port}/v1"},
            "models": {MODEL: {"name": "Model 1"}},
        }},
    }


def prepare_workspace(keys, project, port):
    os.umask(0o077)
    for name in ("CONFIG", "DATA", "CACHE", "STATE"):
        (Path(ENV[f"XDG_{name}_HOME"]) / "opencode").mkdir(parents=True)
    (Path(ENV["XDG_CONFIG_HOME"]) / "opencode/opencode.json").write_bytes(compact(native_config(port)))
    (Path(ENV["XDG_DATA_HOME"]) / "opencode/auth.json").write_bytes(
        compact({PROVIDER: {"type": "api", "key": keys["A"]}}))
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

    def request(self, method, path, expected, label, body=None):
        self.confirm()
        # Direct loopback only. http.client does not use proxy variables or follow redirects.
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)) as connection:
            connection.request(method, path, None if body is None else compact(body), {
                "Authorization": self.authorization, "Content-Type": "application/json",
            })
            response = connection.getresponse()
            data = response.read(65537)
            emit("native-api", phase=label, http=response.status)
            require(response.status == expected and len(data) <= 65536, "native-api-contract")
        self.confirm()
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


def model_list(attempts):
    for attempt in range(1, attempts + 1):
        code, out, _ = cli("api", "model.list", timeout=5)
        if code == 0 and model_ready(out):
            emit("catalog-ready", attempts=attempt)
            return
        if attempt < attempts:
            time.sleep(0.25)
    raise ProbeError("fixture-model-not-visible")


def model_ref_contract(spec):
    schema = spec["paths"][GENERATE]["post"]["requestBody"]["content"]["application/json"]["schema"]
    if "$ref" in schema:
        pointer = schema["$ref"]
        require(pointer.startswith("#/components/schemas/"), "generate-body-schema")
        schema = spec["components"]["schemas"][pointer.rsplit("/", 1)[1]]
    body_fields = schema["properties"]
    model = body_fields["model"]
    fields = spec["components"]["schemas"]["Model.Ref"]["properties"]
    return ({"$ref": "#/components/schemas/Model.Ref"} in model["anyOf"]
            and {"type": "null"} in model["anyOf"] and set(fields) == {"id", "providerID", "variant"}
            and not any("account" in field.lower() or "credential" in field.lower() for field in body_fields))


def attempts(requests):
    return [(row["account"], row["http"]) for row in requests]


class Experiment:
    def __init__(self, server, service, evidence):
        self.server = server
        self.service = service
        self.evidence = evidence
        self.prompt = "fixture-prompt-" + nonce()

    def generate(self, phase_name, *, model=MODEL, provider=PROVIDER, fault=None, echo=False, prompt=None,
                 unsupported_id=None):
        prompt = self.prompt if prompt is None else prompt
        args = {"prompt": prompt, "model": {"providerID": provider, "id": model}}
        if unsupported_id is not None:
            # Negative control only: 2.5.1 does not declare a per-call selector.
            args["model"]["credentialID"] = unsupported_id
        self.service.confirm()
        phase = self.server.begin(prompt, fault, echo)
        try:
            code, out, err = cli("api", "experimental.generate.text", "--data", compact(args).decode())
        finally:
            self.server.end()
        self.service.confirm()
        requests = phase["requests"]
        answer_seen = phase["reply"].encode() in out
        credential_stdout = any(key.encode() in out for key in self.server.keys.values())
        credential_stderr = any(key.encode() in err for key in self.server.keys.values())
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

    def run(self):
        requests, _, receipt = self.generate("absent-model-warmup", model="absent",
                                             prompt="fixture-absent-" + nonce())
        self.evidence.check("absent-model-no-request-or-receipt", not requests and not receipt)
        require(not requests and not receipt, "negative-warmup-not-established")
        model_list(1)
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
        requests, _, receipt = self.generate("after-local-delete-B")
        self.evidence.check("deleted-B-not-used", all(row["account"] != "B" for row in requests))
        self.evidence.check("no-automatic-switch-after-delete-B",
                            not receipt and all(row["account"] != "A" for row in requests))
        self.service.delete(id_a, "delete-A")
        require(not self.service.connections("no-connections"), "delete-A-not-confirmed")
        requests, _, receipt = self.generate("after-last-login-deleted")
        self.evidence.check("no-request-after-last-delete", not requests and not receipt)
        self.evidence.check("no-unattributed-upstream-requests", self.server.unattributed == 0,
                            requests=self.server.unattributed)


def worker(parent):
    guard(parent)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024))
    emit("sandbox", emptyHome=True, loopbackOnly=True, privateNamespaces=True)
    keys = {label: "sk-fixture-" + nonce() for label in ("A", "B")}
    project = ["fixture-project-" + nonce() for _ in range(3)]
    evidence = Evidence()
    with Upstream(keys, project) as server:
        prepare_workspace(keys, project, server.server_port)
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            code, out, _ = cli("--version")
            require(code == 0 and out.strip() == b"opencode v2.5.1", "cli-version")
            emit("version", version="2.5.1", realOpenCode=True)
            code, out, _ = cli("api", "GET", "/openapi.json")
            spec = parse_json(out)
            require(code == 0 and isinstance(spec, dict), "openapi-unavailable")
            require(model_ref_contract(spec), "generate-model-ref-contract")
            emit("contract", accountSelector=False, modelFields=["id", "providerID", "variant"])
            service = NativeService()
            model_list(5)
            Experiment(server, service, evidence).run()
        finally:
            server.shutdown()
            serving.join(timeout=3)
    emit("result", status="FAIL" if evidence.failed else "PASS", completed=True, realOpenCode=True)
    return WORKER_UNSAFE if evidence.failed else 0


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
    require(model_ref_contract(spec), "self-test-model-ref")
    ref["properties"]["credentialID"] = {}
    require(not model_ref_contract(spec), "self-test-model-ref-change")
    config = native_config(12345)
    require(config["provider"][PROVIDER]["options"] == {"baseURL": "http://127.0.0.1:12345/v1"}
            and config["provider"][PROVIDER]["npm"] == "@ai-sdk/openai-compatible"
            and key.encode() not in compact(config), "self-test-v1-config")
    emit("self-test", status="PASS", realOpenCode=False)


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--self-test", action="store_true", help="check fixture logic without networking or OpenCode")
    modes.add_argument("--inside", help=argparse.SUPPRESS)
    parser.add_argument("--opencode", help="absolute path to the official standalone Linux x64 binary")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if args.self_test:
            self_test()
            return 0
        if args.inside:
            return worker(json.loads(args.inside))
        return launch(args.opencode or os.environ.get("OPENCODE_SMOKE_BIN"))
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
