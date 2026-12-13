#!/usr/bin/env python3
"""Offline Google AI Plan ACP witness. --self-test is pure; --opencode runs the pinned sandbox."""
import argparse
import contextlib
import http.client
import io
import json
import os
from pathlib import Path
import queue
import re
import resource
import runpy
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

inside = Path(__file__) == Path("/acp.py")
base = SimpleNamespace(**runpy.run_path("/probe.py" if inside else
                                       str(Path(__file__).with_name("probe-opencode-native-auth.py"))))
require, emit, compact, nonce = base.require, base.emit, base.compact, base.nonce
MODEL = base.PLAN + "/" + base.GOOGLE_MODEL
KEY_MODEL = "google/" + base.GOOGLE_MODEL
OUTSIDE = "/tmp/external.py"
PROOF = re.compile(r"proof-[0-9a-f]{36}")
FRAME = 2 * 1024 * 1024


def config():
    # Keep both integrations visible. Constrain tools and request the same
    # model for background work, then verify every actual request independently.
    return {
        "model": MODEL, "small_model": MODEL,
        "agents": {agent: {"model": MODEL} for agent in ("title", "summary", "compaction")},
        "enabled_providers": ["google", base.PLAN],
        "permissions": [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "read", "resource": "*", "effect": "allow"},
        ],
        "policies": [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            *({"action": "provider.use", "resource": p, "effect": "allow"} for p in ("google", base.PLAN)),
            *({"action": a, "resource": "*", "effect": "deny"} for a in
              ("plugin.use", "mcp.use", "skill.use", "websearch.use", "tool.use")),
            {"action": "tool.use", "resource": "read:*", "effect": "allow"},
        ],
    }


def stream(step, delta):
    # v2.5.1 packages/ai/src/protocols/google-interactions.ts (Event, onDelta, onStop).
    ident = "int_" + nonce()
    status = "requires_action" if step["type"] == "function_call" else "completed"
    events = [
        {"event_type": "interaction.created", "interaction": {"id": ident, "status": "in_progress"}},
        {"event_type": "step.start", "index": 0, "step": step},
        {"event_type": "step.delta", "index": 0, "delta": delta},
        {"event_type": "step.stop", "index": 0},
        {"event_type": "interaction.completed", "interaction": {
            "id": ident, "status": status, "usage": {"total_input_tokens": 16, "total_output_tokens": 8,
                                                      "total_tokens": 24}}},
    ]
    return b"".join(b"event: " + e["event_type"].encode() + b"\ndata: " + compact(e) + b"\n\n" for e in events)


def answer(text):
    return stream({"type": "model_output", "content": []}, {"type": "text", "text": text})


def read_args(tool, path):
    schema = tool.get("parameters", {})
    properties = schema.get("properties", {})
    field = next((k for k in ("path", "filePath") if k in properties), None)
    require(field and tool.get("type") == "function", "read-schema")
    args = {field: path}
    for key in ("offset", "limit"):
        if key in schema.get("required", []):
            args[key] = 1 if key == "offset" else 10
    require(set(schema.get("required", [])) <= args.keys() <= properties.keys(), "read-required-fields")
    return args


class Trial:
    def __init__(self, index):
        self.index = index
        self.outside = index == 3
        self.path = OUTSIDE if self.outside else f"/workspace/module{index}.py"
        self.marker, self.proof, self.call = nonce(), "proof-" + nonce(), "call_" + nonce()
        self.file = f'VALUE = "{self.proof}"\n'
        self.prompt = f"Task {self.marker}. Read {self.path} with read. Return VALUE alone, or DENIED on refusal."
        self.args = None
        self.echo = None
        self.text = []
        self.completed, self.failed = set(), set()
        self.requests = 0

    def respond(self, steps, tools):
        calls = [s for s in steps if s.get("type") == "function_call"]
        results = [s for s in steps if s.get("type") == "function_result"]
        require(any(s.get("type") == "user_input" and base.contains(s.get("content"), self.marker)
                    for s in steps), "wrong-user-turn")
        if self.args is None:
            require(not calls and not results and len(tools) == 1 and tools[0].get("name") == "read",
                    "read-only-tools")
            self.args = read_args(tools[0], self.path)
            return stream({"type": "function_call", "id": self.call, "name": "read"},
                          {"type": "arguments_delta", "arguments": compact(self.args).decode()})
        require(self.echo is None and len(calls) == len(results) == 1 and steps.index(calls[0]) < steps.index(results[0])
                and calls[0].get("id") == results[0].get("call_id") == self.call
                and calls[0].get("name") == results[0].get("name") == "read"
                and calls[0].get("arguments") == self.args, "uncorrelated-read")
        result = compact(results[0].get("result")).decode()
        if self.outside:
            require(results[0].get("is_error") is True and re.search(
                r"denied|deny|permission|rejected|not allowed|forbidden", result, re.I), "no-read-denial")
            self.echo = "DENIED"
        else:
            values = set(PROOF.findall(result))
            require(not results[0].get("is_error") and values == {self.proof}, "missing-file-proof")
            self.echo = values.pop()  # Reply only with bytes recovered from the correlated read.
        return answer(self.echo)

    def update(self, update):
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            chunk = update["content"]
            require(chunk["type"] == "text" and len(self.text) < 128, "agent-chunk")
            self.text.append(chunk["text"])
        if kind in ("tool_call", "tool_call_update"):
            status = update.get("status")
            if status in ("completed", "failed"):
                (self.completed if status == "completed" else self.failed).add(update["toolCallId"])

    def passed(self, result):
        return (result.get("stopReason") == "end_turn" and self.echo is not None
                and "".join(self.text).strip() == self.echo and self.requests == 2
                and (self.failed if self.outside else self.completed) == {self.call}
                and not (self.completed if self.outside else self.failed))


def interact(trial, row, body):
    require(row["auth"] == "oauth-bearer" and row["path"] == base.QUOTA and row["expectedModel"]
            and not row["credentialElsewhere"] and body.get("stream") is True, "wrong-transport")
    require(not row["history"], "other-session-or-continuation")
    require(not (row["globalMarker"] or row["projectMarker"] or row["fileMarker"]), "unrequested-context")
    steps = body.get("input", [])
    tools = list(body.get("tools") or [])
    for step in steps:
        tools.extend(step.get("added_tools") or [])
    require(all(t.get("name") == "read" for t in tools), "unexpected-tool")
    if not tools and not any(s.get("type") in ("function_call", "function_result") for s in steps):
        # Title calls can carry the user prompt. They never receive a proof or advance the trial.
        return "auxiliary", answer("Offline task")
    require(trial and row["promptSeen"], "unattributed-tool-request")
    trial.requests += 1
    return ("read" if trial.args is None else "result"), trial.respond(steps, tools)


class AcpLab(base.GoogleLab):
    trial = None
    auxiliary = 0
    rejected = 0

    def reply(self, path, headers, body):
        t = self.trial
        row = base.google_shape(path, headers, body, self.keys, t.marker if t else "absent",
                                self.project, self.personal, self.previous)
        try:
            require(len(self.rows) < 24, "request-limit")
            if t and (t.args is None or t.outside):
                require(not base.contains(body, t.proof), "premature-or-outside-proof")
            kind, data = interact(t, row, body)
            self.auxiliary += int(kind == "auxiliary")
            response = 200, data, "text/event-stream"
        except base.ProbeError as error:
            self.rejected += 1
            kind = str(error)  # All reasons above are fixed labels.
            response = 403, base.FAILURE, "application/json"
        if len(self.rows) < 24:
            self.rows.append(kind)
            emit("google-request", trial=t.index if t else 0, kind=kind, auth=row["auth"], path=row["path"],
                 modelMatches=row["expectedModel"], history=row["history"], project=row["projectMarker"],
                 globalInstruction=row["globalMarker"], promptSeen=row["promptSeen"],
                 tools=len(body.get("tools") or []), read=any(x.get("name") == "read" for x in body.get("tools") or []),
                 results=sum(x.get("type") == "function_result" for x in body.get("input", [])))
        return response


def model_option(reply, selecting=False):
    options = [o for o in reply.get("configOptions", []) if o.get("id") == "model"]
    require(len(options) == 1, "acp-model-option")
    model = options[0]
    ids = [o.get("value") for o in model.get("options", []) if not o.get("disabled") and o.get("enabled", True)]
    require((selecting and "options" not in model) or ids.count(MODEL) == 1, "acp-plan-not-offered")
    if selecting:
        require(model.get("currentValue") == MODEL, "acp-model-readback")
    return KEY_MODEL in ids


class Acp:
    def __init__(self, child):
        self.child = child
        self.frames = queue.Queue(maxsize=64)
        self.sequence = self.client_requests = self.foreign = 0
        self.sessions = set()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            while True:
                line = self.child.stdout.readline(FRAME + 1)
                self.frames.put(line)
                if not line or len(line) > FRAME:
                    return
        except (OSError, ValueError):
            self.frames.put(b"")

    def send(self, message):
        self.child.stdin.write(compact({"jsonrpc": "2.0", **message}) + b"\n")
        self.child.stdin.flush()

    def rpc(self, method, params, trial=None):
        self.sequence += 1
        emit("acp", method=method, sequence=self.sequence)
        self.send({"method": method, "params": params, "id": self.sequence})
        deadline = time.monotonic() + (28 if trial else 12)
        while time.monotonic() < deadline:
            try:
                line = self.frames.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            require(line and len(line) <= FRAME, "acp-eof-or-frame-limit")
            msg = json.loads(line, object_pairs_hook=base.unique_fields)
            require(isinstance(msg, dict) and msg.get("jsonrpc") == "2.0", "acp-envelope")
            if "method" not in msg:
                require(msg.get("id") == self.sequence and "error" not in msg
                        and isinstance(msg.get("result"), dict), "acp-response")
                return msg["result"]
            if "id" in msg:
                self.client_requests += 1
                if msg["method"] == "session/request_permission":
                    self.send({"id": msg["id"], "result": {"outcome": {"outcome": "cancelled"}}})
                else:
                    self.send({"id": msg["id"], "error": {"code": -32601, "message": "Unsupported"}})
            elif trial and msg["method"] == "session/update":
                event = msg["params"]
                if event.get("sessionId") == params["sessionId"]:
                    trial.update(event["update"])
                elif event["update"].get("sessionUpdate") in ("agent_message_chunk", "tool_call", "tool_call_update"):
                    self.foreign += 1
        raise base.ProbeError("acp-timeout")

    def run(self, lab, t, evidence):
        session = self.rpc("session/new", {"cwd": "/workspace", "mcpServers": []})
        sid = base.safe_id(session.get("sessionId"))
        require(sid not in self.sessions and session.get("cwd", "/workspace") == "/workspace", "acp-session")
        self.sessions.add(sid)
        key = model_option(session)
        require(key, "acp-missing-same-name-control")
        selection = self.rpc("session/set_config_option", {"sessionId": sid, "configId": "model", "value": MODEL})
        model_option(selection, selecting=True)
        emit("acp-selected", trial=t.index, model=MODEL, keyAlsoOffered=key)
        with lab.lock:
            lab.trial = t
        result = self.rpc("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": t.prompt}]}, t)
        with lab.lock:
            lab.previous.extend((t.marker, t.proof, t.call))
            lab.trial = None
        evidence.check("outside-denied" if t.outside else "native-read", t.passed(result), trial=t.index,
                       endTurn=result.get("stopReason") == "end_turn", mainRequests=t.requests,
                       completed=len(t.completed), failed=len(t.failed), correlated=t.echo is not None,
                       answerMatches=t.echo is not None and "".join(t.text).strip() == t.echo)
        require(t.passed(result), "acp-trial-incomplete")


def worker(parent):
    base.guard(parent)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024))
    emit("sandbox", emptyHome=True, loopbackOnly=True, privateNamespaces=True)
    trials = [Trial(n) for n in (1, 2, 3)]
    evidence = base.Evidence()
    with base.google_environment([nonce() for _ in range(3)], AcpLab) as (lab, service, env, _):
        # Only OpenCode itself uses the synthetic XDG_DATA_HOME shared with the login process.
        # Start ACP with independent settings. Both instruction markers remain on disk as controls.
        env = dict(env, HOME="/tmp/blank", XDG_STATE_HOME="/tmp/blank/state", XDG_CACHE_HOME="/tmp/blank/cache",
                   XDG_CONFIG_HOME="/tmp/blank/config", OPENCODE_DISABLE_PROJECT_CONFIG="1",
                   OPENCODE_CONFIG_CONTENT=compact(config()).decode())
        for t in trials:
            Path(t.path).write_text(t.file, encoding="ascii")
        original = {p: p.read_bytes() for p in Path("/workspace").iterdir() if p.is_file()}
        with subprocess.Popen(["/opencode", "acp"], cwd="/workspace", env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True) as child:
            client = Acp(child)
            try:
                init = client.rpc("initialize", {"protocolVersion": 1, "clientCapabilities": {},
                    "clientInfo": {"name": "offline-google-proof", "version": "1"}})
                require(init.get("protocolVersion") == 1 and init.get("agentInfo", {}).get("version") == "2.5.1",
                        "acp-version")
                for t in trials:
                    service.confirm()
                    client.run(lab, t, evidence)
                    service.confirm()
            finally:
                with contextlib.suppress(OSError):
                    child.stdin.close()
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=3)
                emit("acp-exit", clean=child.returncode == 0, clientRequests=client.client_requests,
                     foreignUpdates=client.foreign, sessions=len(client.sessions), auxiliary=lab.auxiliary,
                     rejected=lab.rejected, deniedConnects=lab.denied, captureError=lab.invalid)
        evidence.check("acp-only", child.returncode == 0 and not client.client_requests and not client.foreign)
        evidence.check("files-unchanged", set(Path("/workspace").iterdir()) == original.keys()
                       and all(p.read_bytes() == data for p, data in original.items())
                       and Path(OUTSIDE).read_text() == trials[-1].file)
    evidence.check("plan-only", not (lab.invalid or lab.rejected or lab.denied)
                   and len(lab.rows) == 2 * len(trials) + lab.auxiliary, requests=len(lab.rows),
                   auxiliary=lab.auxiliary, deniedConnects=lab.denied)
    emit("result", status="FAIL" if evidence.failed else "PASS", completed=True,
         realOpenCode=True, syntheticLogins=True, mockGoogle=True, realAuthorizationVerified=False)
    return base.WORKER_UNSAFE if evidence.failed else 0


def self_test():
    def rejects(fn):
        try:
            fn()
        except base.ProbeError:
            return
        raise base.ProbeError("self-test-false-positive")

    def events(data):
        return [json.loads(line[6:]) for line in data.splitlines() if line.startswith(b"data: ")]

    option = {"id": "model", "currentValue": MODEL, "options": [{"value": MODEL}, {"value": KEY_MODEL}]}
    require(model_option({"configOptions": [option]}, True), "self-test-offers")
    rejects(lambda: model_option({"configOptions": [{**option, "currentValue": KEY_MODEL}]}, True))
    rules = config()["permissions"]
    require([(r["action"], r["resource"], r["effect"]) for r in rules] ==
            [("*", "*", "deny"), ("read", "*", "allow")], "self-test-rules")
    tool = {"type": "function", "name": "read", "parameters": {"properties": {"path": {}}, "required": ["path"]}}
    previous = []
    lab = object.__new__(AcpLab)  # No sockets, service, files or TLS in the fixture checks.
    lab.keys = {k: nonce() for k in ("access", "refresh", "key")}
    lab.project, lab.personal, lab.previous, lab.rows = [nonce() for _ in range(3)], nonce(), previous, []
    headers = http.client.HTTPMessage()
    headers["Authorization"] = "Bearer " + lab.keys["access"]
    for index in (1, 2, 3):
        lab.trial = t = Trial(index)
        steps = [{"type": "user_input", "content": [{"type": "text", "text": t.prompt}]}]
        body = {"model": base.GOOGLE_MODEL, "stream": True, "input": steps, "tools": [tool]}
        row = base.google_shape(base.QUOTA, headers, body, lab.keys, t.marker, lab.project, lab.personal, previous)
        for bad in ({"auth": "key-as-api-key"}, {"auth": "oauth-as-api-key"}, {"path": base.INTERACTIONS},
                    {"history": True}, {"expectedModel": False}, {"credentialElsewhere": True},
                    {"globalMarker": True}, {"projectMarker": True}, {"fileMarker": True}):
            rejects(lambda: interact(t, {**row, **bad}, body))
        rejects(lambda: interact(t, row, {**body, "tools": [tool, {"name": "write"}]}))
        require(interact(t, row, {**body, "tools": []})[0] == "auxiliary" and not t.requests, "self-test-aux")
        if previous:
            mixed = base.google_shape(base.QUOTA, headers, {**body, "system_instruction": previous[0]},
                                      lab.keys, t.marker, lab.project, lab.personal, previous)
            rejects(lambda: interact(t, mixed, body))
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            status, data, mime = lab.reply(base.QUOTA, headers, body)
        frames = events(data)
        args = json.loads(frames[2]["delta"]["arguments"])
        require(status == 200 and mime == "text/event-stream" and lab.rows[-1] == "read"
                and args == {"path": t.path} and t.proof.encode() not in data
                and frames[-1]["interaction"]["status"] == "requires_action", "self-test-tool-sse")
        steps += [{**frames[1]["step"], "arguments": args},
                  {"type": "function_result", "name": "read", "call_id": "other", "result": t.file}]
        rejects(lambda: t.respond(steps, [tool]))
        steps[-1].update(call_id=t.call, result="missing")
        rejects(lambda: t.respond(steps, [tool]))
        steps[-1].update(result="Permission denied" if t.outside else t.file, is_error=t.outside)
        with contextlib.redirect_stdout(log):
            status, data, mime = lab.reply(base.QUOTA, headers, body)
        text = events(data)[2]["delta"]["text"]
        require(status == 200 and lab.rows[-1] == "result" and text == ("DENIED" if t.outside else t.proof),
                "self-test-result")
        require(not any(v in log.getvalue() for v in (*lab.keys.values(), t.marker, t.proof, t.call)),
                "self-test-private-output")
        t.update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})
        require(not t.passed({"stopReason": "end_turn"}), "self-test-missing-acp-tool")
        t.update({"sessionUpdate": "tool_call_update", "toolCallId": t.call,
                  "status": "failed" if t.outside else "completed"})
        require(t.passed({"stopReason": "end_turn"}) and not t.passed({"stopReason": "cancelled"}), "self-test-acp")
        previous.extend((t.marker, t.proof, t.call))
    emit("self-test", status="PASS", realOpenCode=False, sockets=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--inside", help=argparse.SUPPRESS)
    group.add_argument("--self-test", action="store_true")
    parser.add_argument("--resume", action="store_true", help="test native session restoration and MCP revocation")
    parser.add_argument("--opencode", help="absolute path to the official standalone Linux x64 binary")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, base.interrupted)
    try:
        if args.inside:
            require(inside, "worker-path")
            base.guard(json.loads(args.inside))
        companion = None
        if args.resume and (args.self_test or args.inside):
            path = "/resume.py" if inside else str(Path(__file__).with_name("probe-opencode-native-resume.py"))
            companion = runpy.run_path(path)
        if args.self_test:
            (companion["self_test"] if companion else self_test)()
            return 0
        if args.inside:
            return (companion["worker"] if companion else worker)(json.loads(args.inside))
        return base.launch(args.opencode or os.environ.get("OPENCODE_SMOKE_BIN"), False, None, acp=True, resume=args.resume)
    except KeyboardInterrupt:
        emit("result", status="ERROR", completed=False, reason="interrupted")
        return 130
    except base.ProbeError as error:
        emit("result", status="ERROR", completed=False, reason=str(error))
    except Exception as error:
        emit("result", status="ERROR", completed=False, reason="probe-execution-error", errorType=type(error).__name__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
