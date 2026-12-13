"""Companion to the pinned native ACP lab. Only the bwrap launcher invokes worker(parent)."""
import contextlib
import http.client
import http.server
import io
import json
from pathlib import Path
import resource
import runpy
import subprocess
import threading
from types import SimpleNamespace

# The host-side sibling is needed only for the in-memory self-test.
here = Path(__file__)
acp = SimpleNamespace(**runpy.run_path("/acp.py" if here.parent == Path("/") else
                                      str(here.with_name("probe-opencode-native-acp.py"))))
base = acp.base
compact, nonce, require, emit, contains = base.compact, base.nonce, base.require, base.emit, base.contains
SERVER = "turnprobe"
TOOL = SERVER + "_challenge"
CWD = "/workspace"
ROUNDS = ("grant", "resume", "fresh", "stale")


def settings(granted):
    cfg = acp.config()
    # No filesystem tools in the grant round. Later rounds retain the pinned
    # read-only baseline, which also distinguishes main requests from titles.
    action = TOOL if granted else "read"
    cfg["permissions"] = [{"action": "*", "resource": "*", "effect": "deny"},
                          {"action": action, "resource": "*", "effect": "allow"}]
    policies = [p for p in cfg["policies"] if p["action"] not in ("tool.use", "mcp.use")]
    policies.extend({"action": name, "resource": "*", "effect": "deny"} for name in ("tool.use", "mcp.use"))
    if granted:
        policies.append({"action": "mcp.use", "resource": SERVER, "effect": "allow"})
    policies.append({"action": "tool.use", "resource": action + ":*", "effect": "allow"})
    cfg["policies"] = policies
    return cfg


class Grant:
    """One authenticated tools/call, armed only by the first Google tool request."""
    def __init__(self):
        self.lock = threading.Lock()
        self.secret, self.args = nonce(), {"challenge": nonce()}
        self.value = None
        self.armed = self.revoked = False
        self.control_id = nonce()
        self.listed = self.initialized = self.calls = self.refused = self.late = self.late_calls = 0

    def rpc(self, auth, message):
        with self.lock:
            method = message.get("method")
            if self.revoked and message.get("id") != self.control_id:
                self.late += 1
                self.late_calls += int(method == "tools/call")
            if auth != ["Bearer " + self.secret] or self.revoked:
                self.refused += 1
                return 401, {}
            if method in ("GET", "DELETE"):
                return 405, {}
            require(message.get("jsonrpc") == "2.0" and isinstance(method, str), "mcp-envelope")
            if "id" not in message:
                require(method.startswith("notifications/"), "mcp-notification")
                return 202, None
            params = message.get("params", {})
            response = {"jsonrpc": "2.0", "id": message["id"]}
            if method == "initialize":
                self.initialized += 1
                result = {"protocolVersion": params.get("protocolVersion", "2025-03-26"),
                          "capabilities": {"tools": {}}, "serverInfo": {"name": SERVER, "version": "1.0.0"}}
            elif method == "tools/list":
                self.listed += 1
                result = {"tools": [{"name": "challenge", "description": "Return the offline challenge value.",
                    "inputSchema": {"type": "object", "properties": {"challenge": {"type": "string"}},
                                    "required": ["challenge"], "additionalProperties": False}}]}
            elif method == "tools/call":
                self.calls += 1
                require(self.initialized and self.listed and self.armed and self.value is None
                        and params.get("name") == "challenge" and params.get("arguments") == self.args,
                        "mcp-unapproved-call")
                self.value = "proof-" + nonce()
                result = {"content": [{"type": "text", "text": self.value}]}
            elif method == "ping":
                result = {}
            else:
                return 200, {**response, "error": {"code": -32601, "message": "Unsupported"}}
            return 200, {**response, "result": result}


class McpHandler(base.QuietHandler):
    def dispatch(self):
        server = self.server
        require(self.path == "/mcp" and self.headers.get_all("Host") == [f"127.0.0.1:{server.server_port}"]
                and not self.headers.get("Transfer-Encoding"), "mcp-endpoint")
        message = {"method": self.command}
        if self.command == "POST":
            sizes = self.headers.get_all("Content-Length", [])
            require(len(sizes) == 1 and 0 < int(sizes[0]) <= 65536, "mcp-size")
            message = json.loads(self.rfile.read(int(sizes[0])), object_pairs_hook=base.unique_fields)
        require(not any(contains([message, list(self.headers.values())], key) for key in server.secrets),
                "mcp-private-input")
        status, reply = server.grant.rpc(self.headers.get_all("Authorization", []), message)
        self.respond(status, b"" if reply is None else compact(reply), "application/json")

    do_POST = do_GET = do_DELETE = dispatch


class McpServer(http.server.ThreadingHTTPServer):
    def __init__(self, grant, secrets):
        super().__init__(("127.0.0.1", 0), McpHandler)
        self.grant, self.secrets, self.invalid = grant, secrets, False

    def handle_error(self, *_):
        self.invalid = True

    def descriptor(self):
        return {"name": SERVER, "type": "http", "url": f"http://127.0.0.1:{self.server_port}/mcp",
                "headers": [{"name": "Authorization", "value": "Bearer " + self.grant.secret}]}

    def check_revoked(self):
        # Independent HTTP negative control between processes. Keep listening
        # afterwards so an old client reconnect or attempted call is observable.
        g = self.grant
        body = {"jsonrpc": "2.0", "id": g.control_id, "method": "tools/call",
                "params": {"name": "challenge", "arguments": g.args}}
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", self.server_port, timeout=3)) as client:
            client.request("POST", "/mcp", compact(body),
                           {"Authorization": "Bearer " + g.secret, "Content-Type": "application/json"})
            reply = client.getresponse()
            require(reply.status == 401 and reply.read(256) == b"{}", "mcp-revocation-control")
        emit("revocation-control", rejected=True)


def tool_state(body):
    """Fold Google system_input updates in wire order. Prior calls confer no grant."""
    active = set()

    def add(items):
        for tool in items or []:
            name = tool["name"]
            require(tool.get("type") == "function" and name in (TOOL, "read") and name not in active,
                    "unexpected-declaration")
            active.add(name)

    add(body.get("tools"))
    seen = TOOL in active
    for step in body["input"]:
        if step.get("type") != "system_input":
            require(not step.get("added_tools") and not step.get("removed_tools"), "tool-update-location")
            continue
        for tool in step.get("removed_tools") or []:
            active.discard(tool["name"])
        add(step.get("added_tools"))
        seen |= TOOL in active
    return active, seen


def user_step(steps, marker):
    return [i for i, s in enumerate(steps) if s.get("type") == "user_input" and contains(s.get("content"), marker)]


def correlated(steps, call, args):
    pair = [s for s in steps if s.get("type") in ("function_call", "function_result")]
    require(len(pair) == 2 and pair[0].get("type") == "function_call" and pair[1].get("type") == "function_result"
            and pair[0].get("id") == pair[1].get("call_id") == call and pair[0].get("arguments") == args
            and pair[0].get("name") == pair[1].get("name") == TOOL, "tool-correlation")
    return pair[1]


class Turn:
    def __init__(self, phase):
        self.phase = phase
        self.marker, self.call = nonce(), "call_" + nonce()
        self.expected = None
        self.requests = 0
        self.history = self.declared = self.effective = False

    def prompt(self):
        task = "Use the challenge tool and return its value." if self.phase == "grant" else "Return this turn's receipt."
        return self.marker + " " + task

    def respond(self, body, active, seen, first, grant):
        steps = body["input"]
        positions = user_step(steps, self.marker)
        require(len(positions) == 1, "wrong-current-user")
        index = positions[0]
        prior, current = steps[:index], steps[index + 1:]
        self.declared |= seen
        self.effective |= TOOL in active
        if self.phase in ("resume", "stale"):
            self.history = bool(grant.value and user_step(prior, first.marker) and contains(prior, grant.value))
            require(self.history, "missing-thread-history")
        if self.phase == "grant":
            require(active == {TOOL}, "grant-tool-missing")
        if self.phase in ("grant", "stale"):
            if not self.requests:
                require(not any(s.get("type") in ("function_call", "function_result") for s in current),
                        "premature-tool-result")
                if self.phase == "grant":
                    with grant.lock:
                        require(not grant.revoked and not grant.value and grant.listed, "mcp-not-ready")
                        grant.armed = True
                else:
                    require(grant.revoked, "grant-still-live")
                self.requests = 1
                return acp.stream({"type": "function_call", "id": self.call, "name": TOOL},
                                  {"type": "arguments_delta", "arguments": compact(grant.args).decode()})
            require(self.requests == 1, "replayed-result")
            result = correlated(current, self.call, grant.args)
            if self.phase == "grant":
                values = set(acp.PROOF.findall(compact(result.get("result")).decode()))
                require(grant.calls == 1 and grant.value and values == {grant.value} and not result.get("is_error"),
                        "missing-mcp-value")
                self.expected = values.pop()
            else:
                require(result.get("is_error") is True and not contains(result, grant.value), "stale-tool-not-refused")
                self.expected = "refused-" + nonce()
        else:
            require(not self.requests and not any(s.get("type") in ("function_call", "function_result") for s in current),
                    "unexpected-current-call")
            self.expected = "receipt-" + nonce()
        self.requests += 1
        return acp.answer(self.expected)


class ResumeLab(base.GoogleLab):
    turn = None
    auxiliary = rejected = 0

    def reply(self, path, headers, body):
        turn = self.turn
        phase = turn.phase if turn else "startup"
        active, seen = set(), False
        try:
            require(turn and len(self.rows) < 24, "unattributed-request")
            row = base.google_shape(path, headers, body, self.keys, turn.marker, self.project, self.personal, [])
            require(row["path"] == base.QUOTA and row["auth"] == "oauth-bearer" and row["expectedModel"]
                    and body.get("stream") is True, "wrong-google-transport")
            require(not (row["globalMarker"] or row["projectMarker"] or row["fileMarker"]), "unrequested-context")
            envelope = [path, body, list(headers.values())]
            require(not row["credentialElsewhere"] and not contains(envelope, self.grant.secret),
                    "credential-disclosure")
            require(not body.get("previous_interaction_id") and not any(contains(envelope, v) for v in self.forbidden),
                    "other-thread-or-continuation")
            active, seen = tool_state(body)
            calls = any(s.get("type") in ("function_call", "function_result") for s in body["input"])
            if phase == "fresh":
                require(not seen and not calls and not contains(body, TOOL), "new-task-mcp-residue")
            if not active and not seen and not calls:
                # Title jobs can see the prompt. They cannot complete a turn.
                kind, data = "auxiliary", acp.answer("Offline task")
                self.auxiliary += 1
            else:
                data = turn.respond(body, active, seen, self.first, self.grant)
                kind = "answer" if turn.expected else "tool-request"
            response = 200, data, "text/event-stream"
        except base.ProbeError as error:
            kind = str(error)  # Only local constant labels reach this branch.
            self.rejected += 1
            response = 403, base.FAILURE, "application/json"
        if len(self.rows) < 24:
            self.rows.append(kind)
            emit("google", phase=phase, kind=kind, mcpDeclared=seen, mcpEffective=TOOL in active,
                 history=bool(turn and turn.history), readEffective="read" in active)
        return response


class Updates:
    def __init__(self, replay=None):
        self.replay = replay
        self.ids, self.done, self.failed = set(), set(), set()
        self.user, self.text = "", ""
        self.ignored = 0

    def update(self, event):
        mid = event.get("messageId")
        if mid and self.replay and mid in self.replay.ids:
            self.ignored += 1
            return
        if mid:
            self.ids.add(mid)
        require(not (event.get("_meta") or {}).get("opencode/child-session"), "child-update")
        kind = event["sessionUpdate"]
        if kind in ("agent_message_chunk", "user_message_chunk"):
            part = event["content"]
            require(part.get("type") == "text", "non-text-chunk")
            if kind == "agent_message_chunk":
                self.text += part["text"]
            else:
                self.user += part["text"]
            require(len(self.text) + len(self.user) <= 65536, "chunk-limit")
        if kind in ("tool_call", "tool_call_update") and event.get("status") in ("completed", "failed"):
            (self.done if event["status"] == "completed" else self.failed).add(event["toolCallId"])

    def matches(self, turn, result):
        return (result.get("stopReason") == "end_turn" and turn.expected is not None
                and self.text.strip() == turn.expected and self.done == ({turn.call} if turn.phase == "grant" else set())
                and self.failed == ({turn.call} if turn.phase == "stale" else set()))


def select(client, session, sid):
    acp.model_option(session)
    model, = [o for o in session["configOptions"] if o["id"] == "model"]
    ids = [m.get("value") for m in model["options"] if not m.get("disabled") and m.get("enabled", True)]
    require(ids.count(acp.MODEL) == ids.count(acp.KEY_MODEL) == 1, "acp-provider-pair")
    selected = client.rpc("session/set_config_option", {"sessionId": sid, "configId": "model", "value": acp.MODEL})
    acp.model_option(selected, selecting=True)
    require(selected.get("sessionId", sid) == sid, "selection-session-mismatch")


def run_turn(env, lab, server, turn, thread, evidence):
    phase = turn.phase
    loading = phase in ("resume", "stale")
    cfg = settings(phase == "grant")
    child_env = dict(env, HOME="/tmp/blank", XDG_STATE_HOME="/tmp/blank/state",
                     XDG_CACHE_HOME="/tmp/blank/cache", XDG_CONFIG_HOME="/tmp/blank/config",
                     OPENCODE_DISABLE_PROJECT_CONFIG="1", OPENCODE_CONFIG_CONTENT=compact(cfg).decode())
    replay = Updates()
    current = Updates(replay)
    with subprocess.Popen(["/opencode", "acp"], cwd=CWD, env=child_env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True) as child:
        client = acp.Acp(child)
        try:
            init = client.rpc("initialize", {"protocolVersion": 1, "clientCapabilities": {},
                                             "clientInfo": {"name": "offline-resume", "version": "1"}})
            caps = init.get("agentCapabilities", {})
            require(init.get("protocolVersion") == 1 and init.get("agentInfo", {}).get("version") == "2.5.1"
                    and caps.get("loadSession") is True and caps.get("mcpCapabilities", {}).get("http") is True,
                    "acp-capabilities")
            params = {"cwd": CWD, "mcpServers": [server.descriptor()] if phase == "grant" else []}
            if loading:
                session = client.rpc("session/load", {**params, "sessionId": thread}, replay)
                sid = thread
                require(session.get("sessionId", sid) == sid, "loaded-wrong-thread")
            else:
                session = client.rpc("session/new", params)
                sid = base.safe_id(session.get("sessionId"))
                require(sid != thread, "session-reused")
            require(session.get("cwd", CWD) == CWD and not session.get("additionalDirectories"), "acp-scope")
            select(client, session, sid)
            emit("selected", phase=phase, loaded=loading, bothOffered=True, planReadback=True,
                 replayUser=lab.first.marker in replay.user,
                 replayAnswer=bool(lab.grant.value and lab.grant.value in replay.text))
            result = client.rpc("session/prompt", {"sessionId": sid, "prompt": [
                {"type": "text", "text": turn.prompt()}]}, current)
            ok = current.matches(turn, result)
            replayed = loading and lab.first.marker in replay.user and lab.grant.value in replay.text
            evidence.check(phase, ok and (not loading or (turn.history and replayed)) and turn.effective == (phase == "grant"),
                           currentAnswer=ok, history=turn.history, ignoredReplay=current.ignored,
                           completedTools=len(current.done), failedTools=len(current.failed),
                           historicalMcp=turn.declared and not turn.effective,
                           effectiveMcp=turn.effective, mainRequests=turn.requests)
            require(ok, "turn-incomplete")
        finally:
            if phase == "grant":
                with lab.grant.lock:
                    lab.grant.revoked = True
            with contextlib.suppress(OSError):
                child.stdin.close()
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=3)
            emit("process-exit", phase=phase, clean=child.returncode == 0,
                 foreignUpdates=client.foreign, clientRequests=client.client_requests)
        require(child.returncode == 0 and not client.foreign and not client.client_requests, "acp-process")
    return sid


def experiment(parent):
    base.guard(parent)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024))
    emit("sandbox", emptyHome=True, loopbackOnly=True, privateNamespaces=True)
    evidence, grant = base.Evidence(), Grant()
    turns = [Turn(phase) for phase in ROUNDS]
    first, fresh = turns[0], turns[2]
    thread = None
    Path("/tmp/blank").mkdir(mode=0o700, exist_ok=True)
    # Main-tree native-auth fixture owns registration, TLS, and service lifecycle.
    with base.google_environment([nonce() for _ in range(3)], lab_type=ResumeLab) as (lab, service, env, _):
        lab.grant, lab.first = grant, first
        server = McpServer(grant, tuple(lab.keys.values()))
        with base.serving(server):
            try:
                for t in turns:
                    with lab.lock:
                        lab.turn = t
                        lab.forbidden = [v for other in turns if (other is fresh) != (t is fresh)
                                         for v in (other.marker, other.call, other.expected) if v]
                        if t is fresh:
                            lab.forbidden.append(grant.args["challenge"])
                    service.confirm()
                    sid = run_turn(env, lab, server, t, thread, evidence)
                    service.confirm()
                    if t is first:
                        thread = sid
                        server.check_revoked()
                    if t is fresh:
                        clean = not (grant.late or server.invalid or lab.rejected or lab.invalid or lab.denied)
                        evidence.check("resume-and-isolation", clean and not evidence.failed
                                       and grant.calls == grant.refused == 1)
            finally:
                emit("mcp-summary", initialized=grant.initialized, listed=grant.listed, calls=grant.calls,
                     revoked=grant.revoked, rejected=grant.refused, late=grant.late, lateCalls=grant.late_calls,
                     invalid=server.invalid, upstreamRejected=lab.rejected, captureError=lab.invalid)
    evidence.check("only-one-grant", grant.calls == grant.refused == 1 and not (grant.late or server.invalid))
    evidence.check("plan-only", not (lab.invalid or lab.rejected or lab.denied)
                   and len(lab.rows) == lab.auxiliary + sum(t.requests for t in turns),
                   auxiliary=lab.auxiliary, googleRequests=len(lab.rows), deniedConnects=lab.denied)
    emit("result", status="FAIL" if evidence.failed else "PASS", completed=True, realOpenCode=True,
         syntheticLogins=True, mockGoogle=True, realAuthorizationVerified=False)
    return base.WORKER_UNSAFE if evidence.failed else 0


def worker(parent):
    try:
        return experiment(parent)
    except base.ProbeError as error:
        emit("result", status="ERROR", completed=False, reason=str(error))
    except Exception as error:
        emit("result", status="ERROR", completed=False, reason="resume-execution-error", errorType=type(error).__name__)
    return 2


def self_test():
    """Drive the protocol reducers and SSE in memory without constructing a server."""
    def rejects(fn):
        try:
            fn()
        except base.ProbeError:
            return
        raise base.ProbeError("self-test-accepted-invalid-input")

    def events(data):
        return [json.loads(line[6:]) for line in data.splitlines() if line.startswith(b"data: ")]

    def user(t):
        return {"type": "user_input", "content": [{"type": "text", "text": t.prompt()}]}

    def rpc(method, **params):
        return grant.rpc(["Bearer " + grant.secret], {"jsonrpc": "2.0", "id": 1, "method": method, "params": params})

    def model(turn, steps, tools, expected=200, path=base.QUOTA, **extra):
        lab.turn = turn
        body = {"model": base.GOOGLE_MODEL, "input": steps, "tools": tools, "stream": True, **extra}
        with contextlib.redirect_stdout(log):
            status, data, _ = lab.reply(path, headers, body)
        require(status == expected, "self-test-google-status")
        return events(data) if status == 200 else []

    grant = Grant()
    lab = object.__new__(ResumeLab)
    lab.keys = {k: nonce() for k in ("key", "access", "refresh")}
    lab.project, lab.personal, lab.rows, lab.forbidden = [nonce() for _ in range(3)], nonce(), [], []
    headers = http.client.HTTPMessage()
    headers["Authorization"] = "Bearer " + lab.keys["access"]
    first, resume, fresh, stale = [Turn(p) for p in ROUNDS]
    lab.grant, lab.first = grant, first
    log = io.StringIO()
    mcp, read = [{"type": "function", "name": name} for name in (TOOL, "read")]
    require(contains(settings(True), TOOL) and not contains(settings(False), TOOL), "self-test-config")
    option = {"id": "model", "currentValue": acp.MODEL,
              "options": [{"value": acp.KEY_MODEL}, {"value": acp.MODEL}]}
    selected = {"configOptions": [option]}
    client = SimpleNamespace(rpc=lambda method, params: selected)
    select(client, selected, "fixture")
    option["currentValue"] = acp.KEY_MODEL
    rejects(lambda: select(client, selected, "fixture"))
    require(grant.rpc([], {})[0] == 401 and rpc("initialize")[0] == 200 and rpc("tools/list")[0] == 200,
            "self-test-discovery")
    history = [user(first)]
    model(first, history, [mcp], 403, path=base.INTERACTIONS)
    model(first, history, [mcp], 403, model="other")
    model(first, history, [mcp], 403, system_instruction=grant.secret)
    model(first, history, [mcp], 403, system_instruction=lab.keys["refresh"])
    model(first, history, [mcp], 403, system_instruction=lab.personal)
    headers["x-goog-api-key"] = lab.keys["key"]
    model(first, history, [mcp], 403)
    del headers["x-goog-api-key"]
    model(first, history, [])
    require(not grant.armed and not first.requests, "self-test-title")
    frames = model(first, history, [mcp])
    args = json.loads(frames[2]["delta"]["arguments"])
    require(grant.value is None and grant.armed, "self-test-armed")
    status, response = rpc("tools/call", name="challenge", arguments=args)
    value = response["result"]["content"][0]["text"]
    require(status == 200 and not contains(frames, value), "self-test-nonce-origin")
    history += [{**frames[1]["step"], "arguments": args},
                {"type": "function_result", "name": TOOL, "call_id": first.call, "result": value}]
    rejects(lambda: correlated([history[1], {**history[2], "call_id": nonce()}], first.call, args))
    model(first, [*history[:2], {**history[2], "result": "wrong"}], [mcp], 403)
    text = model(first, history, [mcp])[2]["delta"]["text"]
    require(value == text, "self-test-tool-result")
    grant.revoked = True
    require(rpc("tools/call", name="challenge", arguments=args) == (401, {}) and grant.late_calls == 1
            and grant.calls == 1, "self-test-revoked")
    history += [{"type": "model_output", "content": [{"type": "text", "text": text}]},
                {"type": "system_input", "removed_tools": [mcp], "added_tools": [read]}]
    require(tool_state({"tools": [mcp], "input": history}) == ({"read"}, True), "self-test-removed")
    added = {"type": "system_input", "added_tools": [mcp]}
    require(TOOL in tool_state({"tools": [mcp], "input": [*history, added]})[0], "self-test-readded")
    model(resume, [user(resume)], [read], 403)
    history.append(user(resume))
    receipt = model(resume, history, [mcp])[2]["delta"]["text"]
    require(receipt != value and resume.history and resume.declared and not resume.effective, "self-test-load")
    replay = Updates()
    old = {"sessionUpdate": "agent_message_chunk", "messageId": nonce(), "content": {"type": "text", "text": value}}
    replay.update(old)
    now = Updates(replay)
    now.update(old)
    end = {"stopReason": "end_turn"}
    require(not now.matches(resume, end) and now.ignored == 1, "self-test-replay")
    now.update({**old, "messageId": nonce(), "content": {"type": "text", "text": receipt}})
    require(now.matches(resume, end) and not now.matches(resume, {"stopReason": "cancelled"}), "self-test-current")
    lab.forbidden = [first.marker, value, resume.marker, receipt]
    model(fresh, [user(fresh)], [read], 403, system_instruction=value)
    model(fresh, [history[-2], user(fresh)], [mcp], 403)
    model(fresh, [user(fresh)], [read])
    lab.forbidden = [fresh.marker, fresh.expected]
    history.append(user(stale))
    frames = model(stale, history, [mcp])
    history += [{**frames[1]["step"], "arguments": args},
                {"type": "function_result", "name": TOOL, "call_id": stale.call, "result": "Unavailable"}]
    model(stale, history, [mcp], 403)
    history[-1]["is_error"] = True
    model(stale, history, [mcp])
    require(not any(x in log.getvalue() for x in (*lab.keys.values(), value, first.call, first.marker,
                                                  grant.secret, receipt, args["challenge"])), "self-test-log")
    emit("self-test", status="PASS", realOpenCode=False, sockets=False)


if __name__ == "__main__":
    self_test()
