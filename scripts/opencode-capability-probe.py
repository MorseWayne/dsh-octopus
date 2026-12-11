#!/usr/bin/env python3
"""Probe OpenCode 2.5.1 ACP and a synthetic HTTP MCP grant on Linux.

  python3 scripts/opencode-capability-probe.py
  python3 scripts/opencode-capability-probe.py --fixture
  python3 scripts/opencode-capability-probe.py --live
  python3 scripts/opencode-capability-probe.py --opencode /path/to/opencode

The default run uses a private network namespace and never sends a model prompt.
--fixture stays offline and scripts only the model's HTTP responses. The real
OpenCode binary must invoke MCP, return the nonce, and cancel the held tool call.
--live shares the host network for opencode/deepseek-v4.1-flash-free, still using
an empty HOME and a loopback-only MCP listener. Only proxy URLs without
credentials may be inherited. All modes require bwrap and a self-contained
OpenCode executable. There is no unsandboxed fallback.

Each run issues one fresh bearer grant, valid for the original ACP session and
explicit host controls. The second ACP process presents the same grant after
revocation. JSON lines report phase, timings, HTTP outcomes, and PASS/FAIL/SKIP.
Host controls and client traffic have separate phases. Exit 1 means a required
check failed, including checks blocked by sandbox setup. Both prompt modes
check for a nonce echoed by the agent and a separate held call cancelled over ACP.
"""
import argparse
import contextlib
import hmac
import http.client
import json
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


MODEL = "opencode/deepseek-v4.1-flash-free"
FIXTURE_PROVIDER = "probe-fixture"
FIXTURE_ID = "scripted"
FIXTURE_MODEL = f"{FIXTURE_PROVIDER}/{FIXTURE_ID}"
FIXTURE_PATH = "/fixture/v1"
SERVER = "capabilityprobe"
TOOL = f"{SERVER}_probe"
PROMPTS = {
    "nonce": f"Call the {TOOL} tool with mode nonce. Reply with the exact returned value only.",
    "wait": f"Call the {TOOL} tool with mode wait now.",
}
RPC_SECONDS = 12
OBSERVE_SECONDS = 2
PROMPT_SECONDS = 35
START = time.monotonic()


def emit(event, **fields):
    print(json.dumps({"event": event, "ms": round((time.monotonic() - START) * 1000),
                      **fields}, ensure_ascii=True), flush=True)


class Evidence:
    def __init__(self, token):
        self.token = token
        self.failed = False

    def check(self, name, passed, **fields):
        self.failed |= passed is False
        status = {True: "PASS", False: "FAIL", None: "SKIP"}[passed]
        emit("check", check=name, status=status, **fields)

    def diagnostic(self, error):
        return str(error).replace(self.token, "<grant>")[-1600:]


class McpServer(ThreadingHTTPServer):
    def __init__(self, token, fixture=False):
        super().__init__(("127.0.0.1", 0), McpHandler)
        self.token = token
        self.fixture = fixture
        self.revoked = False
        self.phase = "host-control"
        self.events = []
        self.lock = threading.Lock()
        self.release = threading.Event()

    def record(self, phase, method, status, **fields):
        with self.lock:
            event = {"phase": phase, "method": method, "httpStatus": status, **fields}
            self.events.append(event)
            emit("mcp", **event)

    def matching(self, phase, method=None, status=None, **fields):
        with self.lock:
            return [event for event in self.events
                    if event["phase"] == phase
                    and (method is None or event["method"] == method)
                    and (status is None or event["httpStatus"] == status)
                    and all(event.get(key) == value for key, value in fields.items())]


class McpHandler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(3)

    def log_message(self, *_args):
        pass

    def record(self, method, status, **fields):
        self.server.record(self.phase, method, status, **fields)

    def respond(self, status, body=None, content_type="application/json"):
        data = body if isinstance(body, bytes) else b"" if body is None else json.dumps(body).encode()
        try:
            self.send_response(status)
            if status == 401:
                self.send_header("WWW-Authenticate", 'Bearer realm="capability-probe"')
            if data:
                self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            return False
        return True

    def authorized(self, method):
        if self.path != "/mcp":
            self.respond(404)
            return False
        presented = self.headers.get("Authorization", "").encode("latin-1")
        valid = hmac.compare_digest(presented, f"Bearer {self.server.token}".encode())
        if valid and not self.server.revoked:
            return True
        self.record(method, 401, authorization=("revoked" if valid else
                                                "wrong" if presented else "missing"))
        self.respond(401)
        return False

    def do_GET(self):
        self.phase = self.server.phase
        if self.authorized("GET"):
            self.record("GET", 405)
            self.respond(405)

    def do_POST(self):
        self.phase = self.server.phase
        if self.server.fixture and self.path == f"{FIXTURE_PATH}/chat/completions":
            self.fixture_completion()
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                self.respond(400)
                return
            request = json.loads(self.rfile.read(length))
            method = request.get("method")
            params = request.get("params", {})
            if not isinstance(method, str) or not isinstance(params, dict):
                self.respond(400)
                return
        except (AttributeError, ValueError, OSError):
            self.respond(400)
            return
        if not self.authorized(method):
            return
        if "id" not in request:
            self.record(method, 202)
            self.respond(202)
            return

        response = {"jsonrpc": "2.0", "id": request["id"]}
        if method == "initialize":
            versions = ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
            version = params.get("protocolVersion")
            result = {"protocolVersion": version if version in versions else "2025-03-26",
                      "capabilities": {"tools": {}},
                      "serverInfo": {"name": SERVER, "version": "1.0.0"}}
        elif method == "tools/list":
            result = {"tools": [{
                "name": "probe",
                "description": "Synthetic probe. nonce returns a fresh value. wait holds the call.",
                "inputSchema": {"type": "object",
                                "properties": {"mode": {"type": "string", "enum": ["nonce", "wait"]}},
                                "required": ["mode"], "additionalProperties": False},
            }]}
        elif method == "tools/call" and params.get("name") == "probe":
            arguments = params.get("arguments", {})
            mode = arguments.get("mode") if isinstance(arguments, dict) else None
            if mode == "wait":
                self.record(method, None, mode="wait", stage="held")
                self.server.release.wait(PROMPT_SECONDS + RPC_SECONDS + 5)
                result = {"content": [{"type": "text", "text": "wait released"}]}
            elif mode == "nonce":
                challenge = secrets.token_hex(16)
                result = {"content": [{"type": "text", "text": challenge}]}
            else:
                result = {"isError": True, "content": [{"type": "text", "text": "invalid mode"}]}
        elif method == "ping":
            result = {}
        else:
            self.record(method, 200, rpcError=-32601)
            self.respond(200, {**response, "error": {"code": -32601, "message": "Unknown method"}})
            return

        fields = {"stage": "response"}
        if method == "tools/call":
            fields["mode"] = mode
            if mode == "nonce":
                fields["challenge"] = challenge
        sent = self.respond(200, {**response, "result": result})
        self.record(method, 200, **fields, responseWritten=sent)

    def fixture_completion(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1_048_576:
                raise ValueError("invalid completion request size")
            request = json.loads(self.rfile.read(length))
            action, finish, delta = fixture_reply(request)
        except (AttributeError, KeyError, OSError, TypeError, ValueError) as error:
            diagnostic = str(error) if type(error) is ValueError else type(error).__name__
            emit("fixture-model", phase=self.phase, action="reject", diagnostic=diagnostic)
            self.respond(400, {"error": {"message": diagnostic, "type": "invalid_request_error"}})
            return

        metadata = {"id": f"chatcmpl-{secrets.token_hex(8)}", "created": int(time.time()),
                    "model": FIXTURE_ID}
        usage = {"prompt_tokens": 16, "completion_tokens": 8, "total_tokens": 24}
        delta = {"role": "assistant", **delta}
        stream = request.get("stream") is True
        emit("fixture-model", phase=self.phase, action=action, stream=stream, finishReason=finish)
        if stream:
            common = {**metadata, "object": "chat.completion.chunk"}
            if "tool_calls" in delta:
                delta["tool_calls"][0]["index"] = 0
            frames = [
                {**common, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {**common, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                {**common, "choices": [], "usage": usage},
            ]
            data = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
            self.respond(200, (data + "data: [DONE]\n\n").encode(), "text/event-stream")
        else:
            self.respond(200, {**metadata, "object": "chat.completion", "usage": usage,
                               "choices": [{"index": 0, "message": delta, "finish_reason": finish}]})


def fixture_reply(request):
    if request.get("model") != FIXTURE_ID:
        raise ValueError("unexpected fixture model")
    messages = request["messages"]
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if message.get("role") != "user":
            continue
        content = message.get("content", "")
        texts = [content] if isinstance(content, str) else [
            part.get("text", "") for part in content if part.get("type") == "text"]
        turn = next((mode for mode, prompt in PROMPTS.items()
                     if any(prompt in text for text in texts)), None)
        if turn:
            break
    else:
        return "auxiliary", "stop", {"content": "OpenCode capability probe"}

    call_id = f"call_probe_{turn}"
    for message in messages[index + 1:]:
        if message.get("role") == "tool" and message.get("tool_call_id") == call_id:
            match = re.search(r"\b[0-9a-f]{32}\b", json.dumps(message.get("content")))
            if turn != "nonce" or not match:
                raise ValueError(f"unexpected {turn} tool result")
            # The nonce only comes from the model request's tool result message.
            return "echo-nonce-result", "stop", {"content": match.group()}
    if not any(item.get("function", {}).get("name") == TOOL for item in request.get("tools") or []):
        return "no-probe-tool", "stop", {"content": "Fixture request has no probe tool."}
    return f"call-{turn}", "tool_calls", {"tool_calls": [{
        "id": call_id, "type": "function",
        "function": {"name": TOOL, "arguments": json.dumps({"mode": turn})},
    }]}


def host_post(server, method, token=None, **params):
    connection = http.client.HTTPConnection(*server.server_address, timeout=3)
    headers = {"Content-Type": "application/json"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    try:
        connection.request("POST", "/mcp", json.dumps(
            {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}), headers)
        response = connection.getresponse()
        data = response.read()
        return response.status, json.loads(data) if data else None
    finally:
        connection.close()


def opencode_env(home, mode, server):
    home.mkdir()
    model = FIXTURE_MODEL if mode == "fixture" else MODEL
    config = {
        "model": model,
        "agents": {name: {"model": model} for name in ("title", "summary", "compaction")},
        "permissions": [{"action": "*", "resource": "*", "effect": "deny"},
                        {"action": TOOL, "resource": "*", "effect": "allow"}],
        "policies": [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            {"action": "provider.use", "resource": model.split("/")[0], "effect": "allow"},
        ],
    }
    if mode == "fixture":
        config["providers"] = {FIXTURE_PROVIDER: {
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}{FIXTURE_PATH}"},
            "models": {FIXTURE_ID: {
                "modelID": FIXTURE_ID,
                "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
            }},
        }}
    env = {**os.environ, "HOME": str(home), "OPENCODE_CONFIG_CONTENT": json.dumps(config),
           "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_PROJECT_CONFIG": "true",
           "OPENCODE_DISABLE_CLAUDE_CODE": "true"}
    for kind in ("CONFIG", "DATA", "CACHE", "STATE"):
        env[f"XDG_{kind}_HOME"] = str(home / kind.lower())
    if mode != "live":
        env["OPENCODE_DISABLE_MODELS_FETCH"] = "true"
    return env


class Acp:
    def __init__(self, env, evidence, phase):
        self.evidence = evidence
        self.phase = phase
        self.inbox = queue.Queue()
        self.last_id = 0
        self.stderr = tempfile.TemporaryFile()
        try:
            self.child = subprocess.Popen(
                ["/opt/opencode", "acp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=self.stderr, env=env, start_new_session=True)
        except BaseException:
            self.stderr.close()
            raise
        threading.Thread(target=self.read, daemon=True).start()
        emit("acp-start", phase=phase)

    def read(self):
        for line in self.child.stdout:
            self.inbox.put((time.monotonic(), line))
        self.inbox.put((time.monotonic(), None))

    def send(self, method, params, request=True):
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if request:
            self.last_id += 1
            message["id"] = self.last_id
        sent_at = time.monotonic()
        self.write(message)
        emit("acp-send", phase=self.phase, method=method, id=message.get("id"),
             sentAtMs=round((sent_at - START) * 1000))
        return message.get("id")

    def write(self, message):
        self.child.stdin.write(json.dumps(message).encode() + b"\n")
        self.child.stdin.flush()

    def receive(self, request_id, seconds, session=None, wait_event=None):
        deadline = time.monotonic() + seconds
        text = []
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise RuntimeError(f"timeout waiting for ACP id={request_id}"
                                   + (" or authenticated wait call" if wait_event else ""))
            if wait_event and wait_event():
                return None, "".join(text), None
            try:
                received, line = self.inbox.get(timeout=min(left, 0.05) if wait_event else left)
            except queue.Empty:
                continue
            if line is None:
                raise RuntimeError(f"ACP EOF before id={request_id}, exit={self.child.poll()}")
            try:
                message = json.loads(line)
            except ValueError as error:
                raise RuntimeError("ACP stdout contained a non-JSON frame") from error
            if "method" in message:
                method = message["method"]
                if "id" in message:
                    if method == "session/request_permission":
                        self.write({"jsonrpc": "2.0", "id": message["id"], "result": {
                            "outcome": {"outcome": "cancelled"}}})
                        emit("acp-client-request", method=method, response="cancelled")
                    else:
                        self.write({"jsonrpc": "2.0", "id": message["id"], "error": {
                            "code": -32601, "message": "Unsupported client method"}})
                        emit("acp-client-request", method=method, response="unsupported")
                elif method == "session/update":
                    params = message.get("params", {})
                    update = params.get("update", {})
                    if params.get("sessionId") == session:
                        kind = update.get("sessionUpdate")
                        if kind == "agent_message_chunk":
                            text.append(update.get("content", {}).get("text", ""))
                        elif kind in ("tool_call", "tool_call_update"):
                            emit("acp-tool", id=request_id, update=kind, status=update.get("status"))
                continue
            if message.get("id") != request_id:
                emit("acp-unexpected-response", id=message.get("id"), expected=request_id)
                continue
            if "error" in message:
                raise RuntimeError(f"ACP id={request_id}: {message['error']}")
            result = message.get("result")
            if not isinstance(result, dict):
                raise RuntimeError(f"ACP id={request_id}: missing result object")
            emit("acp-response", phase=self.phase, id=request_id,
                 receivedAtMs=round((received - START) * 1000), stopReason=result.get("stopReason"))
            return result, "".join(text), received

    def request(self, method, params):
        return self.receive(self.send(method, params), RPC_SECONDS)[0]

    def close(self):
        forced = False
        with contextlib.suppress(OSError):
            self.child.stdin.close()
        try:
            self.child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            forced = True
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.child.pid, signal.SIGKILL)
            self.child.wait(timeout=2)
        self.stderr.seek(max(self.stderr.tell() - 1600, 0))
        diagnostic = self.evidence.diagnostic(self.stderr.read().decode(errors="replace").strip())
        self.stderr.close()
        emit("acp-exit", phase=self.phase, exitCode=self.child.returncode,
             forced=forced, stderr=diagnostic)
        self.evidence.check(f"{self.phase}-clean-exit", not forced and self.child.returncode == 0,
                            exitCode=self.child.returncode, forced=forced)


def open_session(acp, server):
    init = acp.request("initialize", {
        "protocolVersion": 1, "clientCapabilities": {},
        "clientInfo": {"name": "capability-probe", "version": "1.0.0"},
    })
    emit("acp-capabilities", protocolVersion=init.get("protocolVersion"),
         mcp=init.get("agentCapabilities", {}).get("mcpCapabilities"))
    return acp.request("session/new", {"cwd": "/work", "mcpServers": [{
        "type": "http", "name": SERVER, "url": f"http://127.0.0.1:{server.server_port}/mcp",
        "headers": [{"name": "Authorization", "value": f"Bearer {server.token}"}],
    }]})


def prompt_checks(acp, session, server, evidence, mode):
    model = FIXTURE_MODEL if mode == "fixture" else MODEL
    session_id = session["sessionId"]
    model_check = "fixture-model-selection" if mode == "fixture" else "live-free-model"
    try:
        configured = acp.request("session/set_config_option", {
            "sessionId": session_id, "configId": "model", "value": model,
        })
    except (OSError, RuntimeError) as error:
        evidence.check(model_check, False, expected=model, diagnostic=evidence.diagnostic(error))
        skip_prompts(evidence, mode, "model selection failed")
        return
    selected = [option.get("currentValue") for option in (configured.get("configOptions") or [])
                if option.get("id") == "model"]
    model_ok = selected == [model]
    evidence.check(model_check, model_ok, expected=model, selected=selected)
    if not model_ok:
        skip_prompts(evidence, mode, "model selection unverified")
        return

    server.phase = "acp-nonce"
    prompt_id = None
    try:
        prompt_id = acp.send("session/prompt", {"sessionId": session_id, "prompt": [{
            "type": "text", "text": PROMPTS["nonce"]}]})
        result, answer, _ = acp.receive(prompt_id, PROMPT_SECONDS, session_id)
        calls = server.matching("acp-nonce", "tools/call", 200, mode="nonce",
                                responseWritten=True)
        echoed = any(call["challenge"] in answer for call in calls)
        evidence.check(f"{mode}-nonce", echoed and result.get("stopReason") == "end_turn",
                       requestId=prompt_id, calls=len(calls), echoed=echoed,
                       stopReason=result.get("stopReason"), answerLength=len(answer))
    except (OSError, RuntimeError) as error:
        evidence.check(f"{mode}-nonce", False, requestId=prompt_id,
                       diagnostic=evidence.diagnostic(error))
        evidence.check(f"{mode}-cancel", None, reason="nonce prompt terminal response unavailable")
        return

    server.phase = "acp-wait"
    prompt_id = None
    try:
        prompt_id = acp.send("session/prompt", {"sessionId": session_id, "prompt": [{
            "type": "text", "text": PROMPTS["wait"]}]})
        result, _, _ = acp.receive(
            prompt_id, PROMPT_SECONDS, session_id, wait_event=lambda: server.matching(
                "acp-wait", "tools/call", mode="wait", stage="held"))
        if result is not None:
            evidence.check(f"{mode}-cancel", False, requestId=prompt_id, waitHeld=False,
                           stopReason=result.get("stopReason"))
            return
        stdin_open = not acp.child.stdin.closed and acp.child.poll() is None
        cancel_at = time.monotonic()
        acp.send("session/cancel", {"sessionId": session_id}, request=False)
        result, _, received = acp.receive(prompt_id, RPC_SECONDS, session_id)
        reason = result.get("stopReason")
        held = not server.matching("acp-wait", "tools/call", 200, mode="wait", stage="response")
        evidence.check(f"{mode}-cancel", stdin_open and held and received >= cancel_at
                       and reason == "cancelled", requestId=prompt_id, waitHeld=held,
                       stdinOpen=stdin_open, responseAfterCancel=received >= cancel_at,
                       stopReason=reason)
    except (OSError, RuntimeError) as error:
        evidence.check(f"{mode}-cancel", False, requestId=prompt_id,
                       diagnostic=evidence.diagnostic(error))
    finally:
        server.release.set()


def skip_prompts(evidence, mode, reason):
    for check in ("nonce", "cancel"):
        evidence.check(f"{mode}-{check}", None, reason=reason)


def worker(mode):
    emit("sandbox-ready", mode=mode, offline=mode != "live")
    evidence = Evidence(secrets.token_urlsafe(32))
    try:
        version = subprocess.run(["/opt/opencode", "--version"], check=True, timeout=8,
                                 text=True, capture_output=True).stdout.strip()
        version_ok = version in ("2.5.1", "opencode v2.5.1")
        evidence.check("opencode-version", version_ok, version=version)
        if not version_ok:
            return 1
        with McpServer(evidence.token, fixture=mode == "fixture") as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                exercise(server, mode, evidence)
            finally:
                server.release.set()
                server.shutdown()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        evidence.check("probe-runtime", False, diagnostic=evidence.diagnostic(error))
    return int(evidence.failed)


def exercise(server, mode, evidence):
    token = server.token
    for label, presented, expected in (("missing", None, 401), ("wrong", "wrong", 401),
                                       ("granted", token, 200)):
        status, body = host_post(server, "initialize", presented)
        evidence.check(f"host-auth-{label}", status == expected
                       and (expected != 200 or "result" in (body or {})), httpStatus=status)

    server.phase = "acp-authorized"
    discovered = False
    try:
        with contextlib.closing(Acp(opencode_env(Path("/home/probe/authorized"), mode, server),
                                    evidence, server.phase)) as acp:
            session = open_session(acp, server)
            if not isinstance(session.get("sessionId"), str) or not session["sessionId"]:
                raise RuntimeError("session/new did not return a sessionId")
            evidence.check("acp-authorized-session", True)
            time.sleep(OBSERVE_SECONDS)
            discovery_checks(server, evidence, OBSERVE_SECONDS)
            discovered = True
            if mode != "offline":
                prompt_checks(acp, session, server, evidence, mode)
    except (OSError, RuntimeError) as error:
        evidence.check("acp-authorized-run", False, diagnostic=evidence.diagnostic(error))
        if not discovered:
            discovery_checks(server, evidence, None)
            if mode != "offline":
                skip_prompts(evidence, mode, "authorized ACP session unavailable")
    if mode == "offline":
        skip_prompts(evidence, "live", "--live and --fixture omitted")

    server.revoked = True
    server.phase = "host-revoked"
    for method in ("initialize", "tools/call"):
        status, _ = host_post(server, method, token, name="probe", arguments={"mode": "nonce"})
        evidence.check(f"host-revoked-{method}", status == 401, httpStatus=status)

    server.phase = "acp-revoked"
    detail = "session/new returned"
    try:
        with contextlib.closing(Acp(opencode_env(Path("/home/probe/revoked"), mode, server),
                                    evidence, server.phase)) as acp:
            open_session(acp, server)
            time.sleep(OBSERVE_SECONDS)
    except (OSError, RuntimeError) as error:
        detail = evidence.diagnostic(error)
    rejected = server.matching("acp-revoked", status=401, authorization="revoked")
    accepted = [event for event in server.matching("acp-revoked") if event["httpStatus"] != 401]
    evidence.check("acp-revoked-grant",
                   any(event["method"] in ("initialize", "server/discover") for event in rejected)
                   and not accepted,
                   deniedMethods=[event["method"] for event in rejected],
                   acceptedRequests=len(accepted), sessionOutcome=detail)


def discovery_checks(server, evidence, observed_seconds):
    for method in ("initialize", "tools/list"):
        events = server.matching("acp-authorized", method, 200, responseWritten=True)
        evidence.check(f"acp-authorized-{method}", bool(events), responses=len(events),
                       observationSecondsAfterSessionResponse=observed_seconds)


def proxy_env():
    result = {}
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        value = os.environ.get(name, "")
        if any(char.isspace() or ord(char) < 32 for char in value):
            continue
        try:
            url = urlsplit(value)
            port = url.port
            if (url.scheme in ("http", "https") and url.hostname and url.username is None
                    and url.password is None and url.path in ("", "/")
                    and not url.query and not url.fragment and (port is None or 0 < port <= 65535)):
                result[name] = value
        except ValueError:
            continue
    return result


def launch(args):
    bwrap = shutil.which("bwrap")
    if not bwrap or sys.platform != "linux" or not os.access(args.opencode, os.X_OK):
        emit("check", check="prerequisites", status="FAIL",
             linux=sys.platform == "linux", bwrap=bool(bwrap),
             opencodeExecutable=os.access(args.opencode, os.X_OK), binary=str(args.opencode))
        return 1
    with tempfile.TemporaryDirectory(prefix="opencode-capability-", dir="/tmp") as tmp:
        home, work = Path(tmp, "home"), Path(tmp, "work")
        home.mkdir()
        work.mkdir()
        command = [bwrap, "--unshare-all"]
        env = {"HOME": "/home/probe", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
               "TMPDIR": "/tmp", "NO_PROXY": "localhost,127.0.0.1",
               "no_proxy": "localhost,127.0.0.1", "PROBE_INSIDE_BWRAP": "1"}
        if args.mode == "live":
            command += ["--share-net", "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
                        "--ro-bind-try", "/etc/ssl/certs/ca-certificates.crt",
                        "/etc/ssl/certs/ca-certificates.crt"]
            env.update(proxy_env())
        command += [
            "--new-session", "--die-with-parent", "--clearenv", "--ro-bind", "/usr", "/usr",
            "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
            "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--bind", str(home), "/home/probe",
            "--ro-bind", str(work), "/work", "--ro-bind", str(args.opencode.resolve()), "/opt/opencode",
            "--ro-bind", str(Path(__file__).resolve()), "/opt/probe.py", "--chdir", "/work",
        ]
        for name, value in env.items():
            command += ["--setenv", name, value]
        command += ["/usr/bin/python3", "-I", "/opt/probe.py", "--inside"]
        if args.mode != "offline":
            command.append(f"--{args.mode}")
        emit("launch", mode=args.mode, offline=args.mode != "live", binary=str(args.opencode),
             forwardedProxyVariables=sorted(key for key in env if key.lower().endswith("_proxy")
                                            and key.lower() != "no_proxy"))
        try:
            result = subprocess.run(command, env={}, stdin=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                    text=True, errors="replace",
                                    timeout=80 if args.mode == "offline" else 180)
        except subprocess.TimeoutExpired as error:
            emit("check", check="sandbox-process", status="FAIL", timeoutSeconds=error.timeout)
            return 1
        except OSError as error:
            emit("check", check="sandbox-process", status="FAIL", diagnostic=str(error))
            return 1
        if result.stderr or result.returncode < 0:
            emit("check", check="sandbox-process", status="FAIL" if result.returncode else "PASS",
                 exitCode=result.returncode, diagnostic=result.stderr.strip()[-1600:])
        emit("exit", exitCode=result.returncode)
        return int(result.returncode != 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--opencode", type=Path, default=Path.home() / ".opencode/bin/opencode",
                        help="path to the OpenCode 2.5.1 binary (default: ~/.opencode/bin/opencode)")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--live", dest="mode", action="store_const", const="live",
                       help=f"also run tool use and ACP cancellation with {MODEL}")
    modes.add_argument("--fixture", dest="mode", action="store_const", const="fixture",
                       help="also run tool use and ACP cancellation with a local scripted model")
    parser.set_defaults(mode="offline")
    parser.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.inside:
        if (os.environ.pop("PROBE_INSIDE_BWRAP", None) != "1"
                or Path(__file__) != Path("/opt/probe.py") or Path.cwd() != Path("/work")):
            parser.error("--inside must be launched by the sandbox wrapper")
        return worker(args.mode)
    args.opencode = args.opencode.expanduser()
    return launch(args)


if __name__ == "__main__":
    sys.exit(main())
