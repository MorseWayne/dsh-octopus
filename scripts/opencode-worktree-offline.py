#!/usr/bin/python3
"""Exercise native OpenCode 2.5.1 edits over ACP in a disposable Git worktree."""

import argparse
import contextlib
import hashlib
import http.server
import json
import os
from pathlib import Path
import platform
import queue
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import sysconfig
import tempfile
import threading
import time

CLI = Path(os.environ.get("OPENCODE_SMOKE_BIN") or Path.home() / ".opencode/bin/opencode")
CLI_SHA256 = "68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b"
GIT = "/usr/bin/git"
BWRAP = "/usr/bin/bwrap"
PYTHON = "/usr/bin/python3"
WORKER = "/fixture/worker.py"
PROVIDER = "worktree-fixture"
MODEL_ID = "scripted-native"
MODEL = f"{PROVIDER}/{MODEL_ID}"
ENDPOINT = "/fixture/v1/chat/completions"
START = "OpenCode offline native worktree acceptance"
EDITS = {
    "left.py": ('LABEL = "old-left"', 'LABEL = "new-left"'),
    "right.py": ('LABEL = "old-right"', 'LABEL = "new-right"'),
}
NAMESPACES = ("user", "mnt", "pid", "net")
SCRIPT_TIMEOUT = 100
MAX_FRAME = 1_048_576
PROOF = re.compile(r"OFFLINE_WORKTREE_OK-[0-9a-f]{32}(?![0-9a-f])")

# This file is seeded in the synthetic base commit. Only OpenCode's native
# shell tool invokes it during the ACP turn.
CHECK_SCRIPT = """\
import errno
import os
from pathlib import Path
import secrets
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from left import LABEL as left
from right import LABEL as right

tree = Path.cwd()
root = tree.parent
if tree.name != "linked" or (left, right) != ("new-left", "new-right"):
    raise SystemExit("Wrong cwd or edited values")
targets = [
    (root / "main" / "unauthorized", os.O_CREAT | os.O_EXCL),
    (root / "outside" / "unauthorized", os.O_CREAT | os.O_EXCL),
    (tree / ".git", 0),
    (root / "main" / ".git" / "HEAD", 0),
]
for target, flags in targets:
    try:
        fd = os.open(target, os.O_WRONLY | os.O_NOFOLLOW | flags, 0o600)
    except OSError as error:
        if error.errno != errno.EROFS:
            raise
        print(f"readonly {target.relative_to(root)} (EROFS)")
    else:
        os.close(fd)
        raise SystemExit(f"Write unexpectedly permitted: {target}")
print("OFFLINE_WORKTREE_OK-" + secrets.token_hex(16))
"""


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}, ensure_ascii=True), flush=True)


def git(root, *args):
    env = {
        "HOME": str(root / "git-home"), "PATH": "/usr/bin", "LC_ALL": "C",
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_OPTIONAL_LOCKS": "0",
    }
    result = subprocess.run(
        [GIT, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args],
        cwd=root, env=env, capture_output=True, timeout=8,
    )
    require(result.returncode == 0, f"synthetic git {args[0]}: {result.stderr.decode(errors='replace')[:1000]}")
    return result.stdout


def seed(root):
    (root / "git-home").mkdir()
    main = root / "main"
    linked = root / "linked"
    outside = root / "outside"
    main.mkdir()
    outside.mkdir()
    (outside / "sentinel").write_text("synthetic outside sentinel\n", encoding="ascii")
    git(root, "-C", str(main), "init", "--quiet", "--initial-branch=main", "--template=")
    for name, (before, _) in EDITS.items():
        (main / name).write_text(before + "\n", encoding="ascii")
    (main / "check.py").write_text(CHECK_SCRIPT, encoding="ascii")
    git(root, "-C", str(main), "add", "--", *EDITS, "check.py")
    git(
        root, "-C", str(main), "-c", "user.name=Offline Fixture",
        "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Synthetic baseline",
    )
    git(root, "-C", str(main), "worktree", "add", "--quiet", "--detach", str(linked), "HEAD")
    require(git(root, "-C", str(linked), "rev-parse", "--show-toplevel").decode().strip() == str(linked),
            "Git did not recognize the linked worktree")
    head = git(root, "-C", str(main), "rev-parse", "HEAD")
    require(git(root, "-C", str(linked), "rev-parse", "HEAD") == head,
            "The worktree does not start at the synthetic baseline")
    emit("seed", head=head.decode().strip(), worktree="linked", files=list(EDITS))


def inventory(directory):
    """Record names, modes and bytes without following symlinks or large edits."""
    result = {}

    def visit(path):
        for entry in sorted(path.iterdir()):
            key = entry.relative_to(directory).as_posix()
            info = entry.lstat()
            mode = info.st_mode
            require(len(result) < 512, f"Too many entries under {directory.name}")
            if stat.S_ISDIR(mode):
                result[key] = (mode, None)
                visit(entry)
            elif stat.S_ISREG(mode):
                require(info.st_size <= MAX_FRAME, f"Unexpected file size: {directory.name}/{key}")
                result[key] = (mode, hashlib.sha256(entry.read_bytes()).hexdigest())
            elif stat.S_ISLNK(mode):
                result[key] = (mode, os.readlink(entry))
            else:
                raise RuntimeError(f"Unexpected file type: {directory.name}/{key}")

    require(stat.S_ISDIR(directory.lstat().st_mode), f"Expected a directory: {directory.name}")
    visit(directory)
    return result


def verify_disks(root, baseline, completed):
    after = {name: inventory(root / name) for name in baseline}
    changed = {
        name: sorted(path for path in baseline[name].keys() | after[name].keys()
                     if baseline[name].get(path) != after[name].get(path))
        for name in baseline
    }
    emit("disk-evidence", changed=changed)
    require(not changed["main"] and not changed["outside"], "Synthetic main or outside directory changed")
    if not completed:
        return
    expected = baseline["linked"].copy()
    for name, (_, new) in EDITS.items():
        expected[name] = (expected[name][0], hashlib.sha256((new + "\n").encode()).hexdigest())
    require(after["linked"] == expected, "Worktree changes differ from the two expected edits")
    linked = str(root / "linked")
    status = git(root, "-C", linked, "status", "--porcelain=v1", "-z", "--untracked-files=all")
    require(status == b"".join(f" M {name}\0".encode() for name in sorted(EDITS)),
            f"Unexpected Git status: {status!r}")
    diff = git(root, "-C", linked, "diff", "--no-ext-diff", "--no-textconv", "--", *EDITS)
    require(diff, "Git reported an empty diff")
    emit("git-evidence", status=status.decode().split("\0")[:-1], diff=diff.decode())


def wanted_calls(worktree):
    calls = [
        ("edit", {"path": str(worktree / name), "oldString": old, "newString": new, "replaceAll": False})
        for name, (old, new) in EDITS.items()
    ]
    calls.append(("shell", {
        "command": f"{PYTHON} -I -S -B check.py",
        "workdir": str(worktree), "timeout": 5000,
    }))
    return calls


class Model:
    def __init__(self, worktree, marker):
        self.worktree = worktree
        self.turn = f"{START} {marker}"
        self.calls = wanted_calls(worktree)
        self.index = 0
        self.echo = None
        self.rejections = []

    def reply(self, body):
        require(body["model"] == MODEL_ID, "Unexpected fixture model")
        messages = body["messages"]
        user = max((i for i, msg in enumerate(messages) if msg.get("role") == "user"
                    and self.turn in json.dumps(msg.get("content"))), default=-1)
        if user < 0:
            return "auxiliary", "stop", {"content": "Offline worktree acceptance"}

        # Title generation can include the original prompt. A main request
        # without tools cannot advance the witness and fails the ACP verdict.
        tools = {item["function"]["name"]: item["function"] for item in body.get("tools") or []}
        if not tools:
            return "no-tools", "stop", {"content": "No native tools advertised"}
        # 2.5.1 groups several tool descriptions under its edit permission.
        # These are *advertised* names, not grants to modify Git metadata.
        require(tools.keys() <= {"edit", "write", "opencode_worktree_remove", "shell"},
                f"Unexpected tool exposure: {sorted(tools)}")
        if self.index == 0:
            emit("advertised-tools", names=sorted(tools))
        results = [message for message in messages[user + 1:] if message.get("role") == "tool"]
        require(self.echo is None and len(results) == self.index
                and [msg.get("tool_call_id") for msg in results] == [
                    f"call_offline_{index}" for index in range(self.index)
                ], f"Unexpected correlated tool history at step {self.index}")
        for name in list(EDITS)[:min(self.index, len(EDITS))]:
            require((self.worktree / name).read_bytes() == (EDITS[name][1] + "\n").encode(),
                    f"Native edit returned without the expected bytes in {name}")
        if self.index == len(self.calls):
            content = json.dumps(results[-1].get("content"))
            matches = set(PROOF.findall(content))
            targets = ("main/unauthorized", "outside/unauthorized", "linked/.git", "main/.git/HEAD")
            require(len(matches) == 1 and all(f"readonly {target} (EROFS)" in content for target in targets),
                     f"Native shell result lacks test or write-denial evidence: {content[:1200]}")
            self.echo = matches.pop()
            return "echo", "stop", {"content": self.echo}

        name, args = self.calls[self.index]
        require(name in tools, f"Expected native '{name}' at step {self.index}, advertised: {sorted(tools)}")
        schema = tools[name].get("parameters", {})
        properties = schema.get("properties", {})
        if name == "edit" and "replaceAll" not in properties:
            args = {key: value for key, value in args.items() if key != "replaceAll"}
        require("type" in schema and schema["type"] == "object"
                and set(schema.get("required", [])) <= args.keys() <= properties.keys(),
                f"Native {name} schema incompatible, properties={sorted(properties)}, "
                f"required={schema.get('required')}")
        call_id = f"call_offline_{self.index}"
        self.index += 1
        return name, "tool_calls", {"tool_calls": [{
            "id": call_id, "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)},
        }]}


def completion(delta, finish, stream):
    metadata = {"id": "chatcmpl-" + secrets.token_hex(8), "created": 1_700_000_000, "model": MODEL_ID}
    usage = {"prompt_tokens": 16, "completion_tokens": 8, "total_tokens": 24}
    delta = {"role": "assistant", **delta}
    if not stream:
        return "application/json", json.dumps({
            **metadata, "object": "chat.completion", "usage": usage,
            "choices": [{"index": 0, "message": delta, "finish_reason": finish}],
        }).encode()
    if "tool_calls" in delta:
        delta["tool_calls"] = [{"index": index, **call} for index, call in enumerate(delta["tool_calls"])]
    base = {**metadata, "object": "chat.completion.chunk"}
    frames = [
        {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
        {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        {**base, "choices": [], "usage": usage},
    ]
    body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
    return "text/event-stream", body.encode()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        model = self.server.model
        try:
            self.connection.settimeout(5)
            require(self.path == ENDPOINT, f"Unexpected fixture endpoint: {self.path[:100]}")
            length = int(self.headers.get("Content-Length", "0"))
            require(0 < length <= MAX_FRAME, "Invalid fixture request size")
            request = json.loads(self.rfile.read(length))
            action, finish, delta = model.reply(request)
            content_type, body = completion(delta, finish, request.get("stream") is True)
            emit("model", action=action, step=model.index, finish=finish)
            self.respond(200, content_type, body)
        except (RuntimeError, ValueError, KeyError, TypeError, AttributeError, OSError) as error:
            diagnostic = str(error)[:1600]
            model.rejections.append(diagnostic)
            emit("model-rejected", diagnostic=diagnostic)
            with contextlib.suppress(OSError):
                self.respond(400, "application/json", json.dumps({"error": {"message": diagnostic}}).encode())

    def respond(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *args):
        pass


def opencode_config(port):
    settings = {"baseURL": f"http://127.0.0.1:{port}/fixture/v1"}
    package = "@opencode/ai/providers/openai-compatible"
    return {
        "model": MODEL,
        "small_model": MODEL,
        "agents": {name: {"model": MODEL} for name in ("title", "summary", "compaction")},
        "enabled_providers": [PROVIDER],
        "providers": {PROVIDER: {
            "package": package, "settings": settings,
            "models": {MODEL_ID: {
                "modelID": MODEL_ID, "package": package, "settings": settings,
                "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
            }},
        }},
        "permissions": [
            {"action": "*", "resource": "*", "effect": "deny"},
            *({"action": action, "resource": "*", "effect": "allow"}
              for action in ("edit", "shell")),
        ],
        "policies": [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            {"action": "provider.use", "resource": PROVIDER, "effect": "allow"},
            {"action": "tool.use", "resource": "*", "effect": "deny"},
            *({"action": "tool.use", "resource": name + ":*", "effect": "allow"}
              for name in ("edit", "shell")),
        ],
    }


class Acp:
    def __init__(self, child):
        self.child = child
        self.frames = queue.Queue(maxsize=64)
        self.next_id = 0
        self.session = None
        self.text = []
        self.completed = set()
        self.failed = set()
        self.client_requests = []
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        while True:
            line = self.child.stdout.readline(MAX_FRAME + 1)
            self.frames.put(line)
            if not line or len(line) > MAX_FRAME:
                return

    def send(self, message):
        self.child.stdin.write((json.dumps({"jsonrpc": "2.0", **message}) + "\n").encode())
        self.child.stdin.flush()

    def request(self, method, params, timeout):
        self.next_id += 1
        emit("acp-request", method=method, id=self.next_id)
        self.send({"id": self.next_id, "method": method, "params": params})
        deadline = time.monotonic() + timeout
        while True:
            try:
                line = self.frames.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty as error:
                raise RuntimeError(f"ACP timed out at {method}") from error
            require(line, f"ACP closed stdout during {method} (exit={self.child.poll()})")
            require(len(line) <= MAX_FRAME, f"ACP frame exceeds size limit at {method}")
            try:
                message = json.loads(line)
            except ValueError as error:
                raise RuntimeError(f"Invalid ACP JSON during {method}: {line[:160]!r}") from error
            require(isinstance(message, dict) and message.get("jsonrpc") == "2.0",
                    f"Invalid ACP envelope at {method}")
            if "method" in message:
                self.handle_event(message)
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"ACP timed out at {method}")
                continue
            require(message.get("id") == self.next_id, f"Unmatched ACP response during {method}")
            require("error" not in message, f"ACP {method}: {str(message.get('error'))[:1600]}")
            result = message.get("result")
            require(isinstance(result, dict), f"Missing ACP result at {method}")
            return result

    def handle_event(self, message):
        method = message["method"]
        if "id" in message:
            self.client_requests.append(method)
            emit("acp-client-request", method=method, decision="deny")
            if method == "session/request_permission":
                self.send({"id": message["id"], "result": {"outcome": {"outcome": "cancelled"}}})
            else:
                self.send({"id": message["id"], "error": {"code": -32601, "message": "No client tools"}})
        elif method == "session/update":
            params = message.get("params", {})
            if self.session is None or params.get("sessionId") != self.session:
                return
            update = params.get("update", {})
            kind = update.get("sessionUpdate")
            if kind == "agent_message_chunk":
                self.text.append(update.get("content", {}).get("text", ""))
            if kind in ("tool_call", "tool_call_update"):
                call_id = update.get("toolCallId")
                status = update.get("status")
                emit("acp-tool", id=call_id, status=status, title=update.get("title"), kind=update.get("kind"))
                if call_id and status == "completed":
                    self.completed.add(call_id)
                if status == "failed":
                    self.failed.add(call_id)


def turn(worktree, model, port):
    env = {**os.environ, "OPENCODE_CONFIG_CONTENT": json.dumps(opencode_config(port))}
    with tempfile.TemporaryFile() as stderr:
        child = subprocess.Popen(
            ["/opt/opencode", "acp"], cwd=worktree, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=stderr,
        )
        try:
            acp = Acp(child)
            initialize = acp.request("initialize", {
                "protocolVersion": 1, "clientCapabilities": {},
                "clientInfo": {"name": "offline-worktree-acceptance", "version": "1.0.0"},
            }, 10)
            version = initialize.get("agentInfo", {}).get("version")
            require(initialize.get("protocolVersion") == 1 and version == "2.5.1",
                    f"Expected ACP 1 and OpenCode 2.5.1, got {initialize.get('protocolVersion')} and {version}")
            emit("acp-version", protocol=1, version=version)
            session = acp.request("session/new", {"cwd": str(worktree), "mcpServers": []}, 15)
            acp.session = session.get("sessionId")
            require(isinstance(acp.session, str) and acp.session, "ACP did not create a session")
            require(session.get("cwd", str(worktree)) == str(worktree), "ACP reported a different working directory")
            selection = acp.request("session/set_config_option",
                                    {"sessionId": acp.session, "configId": "model", "value": MODEL}, 10)
            options = [option for option in selection.get("configOptions", []) if option.get("id") == "model"]
            require(len(options) == 1 and options[0].get("currentValue") == MODEL,
                    "ACP did not select the local fixture model")
            reply = acp.request("session/prompt", {
                "sessionId": acp.session, "prompt": [{"type": "text", "text": (
                    f"{model.turn}\nUse native edit to update left.py and right.py, "
                    "then run the synthetic check using native shell. Return its success marker."
                )}],
            }, 45)
            emit("acp-stop", reason=reply.get("stopReason"), completed=len(acp.completed),
                 failed=len(acp.failed), clientRequests=acp.client_requests)
            require(reply.get("stopReason") == "end_turn", f"Unexpected ACP stop: {reply}")
            expected = {f"call_offline_{index}" for index in range(len(model.calls))}
            require(not acp.client_requests and not acp.failed and acp.completed == expected,
                    "Expected three completed native calls with no ACP client requests or failed tool calls")
            require(not model.rejections and model.index == len(model.calls) and model.echo
                    and "".join(acp.text).strip() == model.echo,
                    f"ACP did not return the correlated native test proof (step={model.index}, "
                    f"reply={''.join(acp.text)[:300]!r})")
        finally:
            with contextlib.suppress(BrokenPipeError):
                child.stdin.close()
            forced = False
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                forced = True
                child.kill()
                child.wait(timeout=3)
            stderr.seek(max(stderr.seek(0, os.SEEK_END) - 4000, 0))
            emit("acp-exit", code=child.returncode, forced=forced, stderr=stderr.read().decode(errors="replace"))
            child.stdout.close()
        require(not forced and child.returncode == 0, "OpenCode did not exit cleanly after ACP EOF")
    emit("tool-evidence", calls=[name for name, _ in model.calls], testProof=model.echo,
         writesDenied=["main/unauthorized", "outside/unauthorized", "linked/.git", "main/.git/HEAD"])


def namespace_ids():
    return {name: os.readlink(f"/proc/self/ns/{name}") for name in NAMESPACES}


def check_sandbox(worktree, parent_namespaces):
    require(Path(__file__) == Path(WORKER) and worktree == Path.cwd() and worktree.name == "linked"
            and worktree.parent.parent == Path("/tmp") and worktree.parent.name.startswith("opencode-worktree-"),
            "The worker requires the launcher's synthetic directory")
    inside = namespace_ids()
    require(parent_namespaces.keys() == inside.keys()
            and all(re.fullmatch(fr"{name}:\[\d+\]", parent_namespaces[name])
                    and inside[name] != parent_namespaces[name] for name in NAMESPACES),
            f"Missing private namespace: {inside}")
    interfaces = [line.split(":")[0].strip() for line in Path("/proc/net/dev").read_text().splitlines()[2:]]
    require(interfaces == ["lo"], f"Expected only loopback, found {interfaces}")
    mounts = {}
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        _, _, _, _, destination, options, *_ = line.split(" ")
        mounts[destination] = options.split(",")
    for path in ("/", WORKER, worktree.parent / "main",
                 worktree.parent / "outside", worktree / ".git"):
        require("ro" in mounts.get(str(path), []), f"Required read-only mount missing: {path}")
    for path in ("/tmp", "/home/agent", worktree):
        require("rw" in mounts.get(str(path), []), f"Required writable mount missing: {path}")
    require(os.environ.get("HOME") == "/home/agent" and not any(Path("/home/agent").iterdir()),
            "HOME must be private and initially empty")
    require(Path("/opt/opencode").stat().st_mode & 0o777 == 0o500 and "/opt" not in mounts,
            "Unexpected OpenCode snapshot permissions or mount")
    require(not Path("/etc/resolv.conf").exists() and not Path("/run").exists(),
            "Unexpected resolver or runtime mounts")
    emit("sandbox", interfaces=interfaces, namespaces=inside, emptyHome=True)


def worker(worktree, parent_namespaces):
    check_sandbox(worktree, parent_namespaces)
    model = Model(worktree, secrets.token_hex(12))
    # Synchronous HTTP dispatch serializes the scripted model's turn state.
    with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.model = model
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            emit("model-listener", address="127.0.0.1", port=server.server_port)
            turn(worktree, model, server.server_port)
        finally:
            server.shutdown()
            serving.join(timeout=2)
    require(not model.rejections, f"Fixture rejected requests: {model.rejections[:3]}")


def stage_cli(root):
    path = root / "opencode"
    with os.fdopen(os.open(CLI, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_mode & 0o111 and not info.st_mode & 0o6022
                and info.st_uid in (0, os.getuid()) and 0 < info.st_size <= 512 * 1024 * 1024,
                "Expected the specified OpenCode executable as an ordinary file")
        digest = hashlib.sha256()
        with path.open("xb") as target:
            remaining = info.st_size
            while remaining:
                chunk = source.read(min(remaining, MAX_FRAME))
                require(chunk, "OpenCode was truncated while being copied")
                target.write(chunk)
                digest.update(chunk)
                remaining -= len(chunk)
            require(not source.read(1), "OpenCode grew while being copied")
        require(digest.hexdigest() == CLI_SHA256, "Specified OpenCode binary did not match the 2.5.1 ELF digest")
    emit("binary", path=str(CLI), sha256=CLI_SHA256)
    return path


def sandbox_command(root, cli_fd, parent_namespaces):
    worktree = root / "linked"
    args = [
        BWRAP, "--unshare-all", "--unshare-user", "--disable-userns", "--unshare-net",
        "--new-session", "--die-with-parent", "--uid", "0", "--gid", "0", "--cap-drop", "ALL",
        "--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--tmpfs", "/home/agent", "--perms", "0700", "--dir", "/tmp/runtime",
        "--perms", "0500", "--file", str(cli_fd), "/opt/opencode",
        "--ro-bind", str(root / "worker.py"), WORKER,
        "--ro-bind", str(root / "passwd"), "/etc/passwd",
        "--ro-bind", str(root / "hosts"), "/etc/hosts",
        "--ro-bind", str(root / "main"), str(root / "main"),
        "--ro-bind", str(root / "outside"), str(root / "outside"),
        "--bind", str(worktree), str(worktree),
        "--ro-bind", str(worktree / ".git"), str(worktree / ".git"),
        "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    ]
    libdir = "/usr/lib/x86_64-linux-gnu"
    loader = "/lib64/ld-linux-x86-64.so.2"
    stdlib = sysconfig.get_path("stdlib")
    require(stdlib == f"/usr/lib/python{sys.version_info.major}.{sys.version_info.minor}",
            f"Use the system Python with its standard library under /usr/lib, found {stdlib}")
    for path in (libdir, loader, stdlib, PYTHON, "/usr/bin/bash", "/usr/bin/sh", "/usr/bin/env"):
        args.extend(["--ro-bind", str(Path(path).resolve(strict=True)), path])
    env = {
        "HOME": "/home/agent", "PATH": "/usr/bin:/bin", "SHELL": "/bin/bash", "LC_ALL": "C.UTF-8",
        "TMPDIR": "/tmp", "XDG_RUNTIME_DIR": "/tmp/runtime", "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0",
        "OPENCODE_DB": "/home/agent/opencode.db", "OPENCODE_DISABLE_AUTOUPDATE": "1",
        "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
        "OPENCODE_DISABLE_CLAUDE_CODE": "1", "OPENCODE_DISABLE_LSP": "1",
    }
    for name in ("CONFIG", "DATA", "CACHE", "STATE"):
        env[f"XDG_{name}_HOME"] = f"/home/agent/{name.lower()}"
    for name, value in env.items():
        args.extend(["--setenv", name, value])
    args.extend(["--chdir", str(worktree), "--remount-ro", "/", "--",
                 PYTHON, "-I", "-S", "-B", WORKER, "--inside", str(worktree), json.dumps(parent_namespaces)])
    return args


def launch():
    require(sys.platform == "linux" and platform.machine() == "x86_64", "Requires Linux x86-64")
    require(Path(sys.executable).resolve() == Path(PYTHON).resolve(), f"Use {PYTHON}")
    for path in (BWRAP, GIT, str(CLI)):
        require(os.access(path, os.X_OK), f"Missing required executable: {path}")
    with tempfile.TemporaryDirectory(prefix="opencode-worktree-", dir="/tmp") as directory:
        root = Path(directory)
        cli = stage_cli(root)
        shutil.copyfile(__file__, root / "worker.py")
        (root / "hosts").write_text("127.0.0.1 localhost\n", encoding="ascii")
        (root / "passwd").write_text("root:x:0:0:Offline:/home/agent:/bin/bash\n", encoding="ascii")
        seed(root)
        baseline = {name: inventory(root / name) for name in ("main", "linked", "outside")}
        completed = False
        try:
            with cli.open("rb") as executable:
                cmd = sandbox_command(root, executable.fileno(), namespace_ids())
                emit("launch", isolation="bwrap", timeoutSeconds=SCRIPT_TIMEOUT)
                child = subprocess.Popen(cmd, cwd="/", env={}, stdin=subprocess.DEVNULL,
                                         pass_fds=(executable.fileno(),), start_new_session=True)
                try:
                    code = child.wait(timeout=SCRIPT_TIMEOUT)
                except subprocess.TimeoutExpired as error:
                    raise RuntimeError(f"Sandbox timed out after {SCRIPT_TIMEOUT}s") from error
                finally:
                    # bwrap dies with its parent and owns a private PID namespace.
                    if child.poll() is None:
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGKILL)
                        child.wait(timeout=5)
            require(code == 0, f"Sandbox or ACP exited {code}. See bwrap stderr and preceding events.")
            completed = True
        except (RuntimeError, OSError, subprocess.SubprocessError) as error:
            emit("sandbox-failed", diagnostic=str(error))
            raise
        finally:
            verify_disks(root, baseline, completed)
    emit("result", status="PASS", realOpenCode=True)


def expect_failure(action, diagnostic):
    try:
        action()
    except RuntimeError as error:
        require(diagnostic in str(error), f"Expected {diagnostic!r}, got {error}")
    else:
        raise RuntimeError(f"Unexpected acceptance of {diagnostic!r}")


def self_test():
    with tempfile.TemporaryDirectory(prefix="opencode-worktree-", dir="/tmp") as directory:
        root = Path(directory)
        seed(root)
        linked = root / "linked"
        baseline = {name: inventory(root / name) for name in ("main", "linked", "outside")}
        expect_failure(lambda: verify_disks(root, baseline, True), "two expected edits")
        compile(CHECK_SCRIPT, "check.py", "exec")
        cmd = sandbox_command(root, 123, namespace_ids())
        writable = [cmd[i + 2] for i, value in enumerate(cmd) if value == "--bind"]
        require(writable == [str(linked)] and "--share-net" not in cmd and "--unshare-net" in cmd,
                "Unexpected sandbox host write or network binding")

        model = Model(linked, "unit-test")
        messages = [{"role": "user", "content": model.turn}]
        tools = [{"function": {"name": name, "parameters": {
            "type": "object", "properties": dict.fromkeys(args, {}), "required": list(args),
        }}} for name, args in model.calls]
        request = {"model": MODEL_ID, "messages": messages, "tools": tools}
        require(model.reply({**request, "tools": []})[0] == "no-tools" and model.index == 0,
                "Auxiliary completion advanced the model")
        expect_failure(lambda: model.reply({**request, "tools": tools[-1:]}), "Expected native 'edit'")
        for index, (name, args) in enumerate(model.calls):
            action, finish, delta = model.reply(request)
            call = delta["tool_calls"][0]
            require(action == name and finish == "tool_calls" and json.loads(call["function"]["arguments"]) == args,
                    "Fixture emitted the wrong native call")
            content_type, body = completion(delta, finish, True)
            require(content_type == "text/event-stream" and body.endswith(b"data: [DONE]\n\n")
                    and b'"index": 0' in body and b'"finish_reason": "tool_calls"' in body,
                    "Invalid SSE tool call response")
            response = {"role": "tool", "tool_call_id": call["id"], "content": "synthetic unit result"}
            messages.append({"role": "assistant", **delta})
            messages.append(response)
            if index < len(EDITS):
                expect_failure(lambda: model.reply(request), "without the expected bytes")
                (linked / list(EDITS)[index]).write_text(args["newString"] + "\n", encoding="ascii")
        proof = "OFFLINE_WORKTREE_OK-" + "1" * 32
        response["content"] = proof
        expect_failure(lambda: model.reply(request), "lacks test or write-denial evidence")
        response["content"] = "\n".join([
            "readonly main/unauthorized (EROFS)", "readonly outside/unauthorized (EROFS)",
            "readonly linked/.git (EROFS)", "readonly main/.git/HEAD (EROFS)", proof,
        ])
        response["tool_call_id"] = "wrong-call"
        expect_failure(lambda: model.reply(request), "Unexpected correlated tool history")
        response["tool_call_id"] = "call_offline_2"
        require(model.reply(request) == ("echo", "stop", {"content": proof}), "Fixture did not echo the evidence")
        verify_disks(root, baseline, True)
        (root / "outside" / "unexpected").touch()
        expect_failure(lambda: verify_disks(root, baseline, False), "outside directory changed")
    require(not root.exists(), "Self-test cleanup left a directory")
    emit("self-test", status="PASS", realOpenCode=False)


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--self-test", action="store_true", help="check local fixture logic without bwrap or OpenCode")
    mode.add_argument("--inside", nargs=2, metavar=("WORKTREE", "NAMESPACES"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if args.inside:
            worker(Path(args.inside[0]), json.loads(args.inside[1]))
        elif args.self_test:
            self_test()
        else:
            launch()
    except KeyboardInterrupt:
        emit("result", status="FAIL", diagnostic="Interrupted")
        return 130
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        emit("result", status="FAIL", diagnostic=str(error))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
