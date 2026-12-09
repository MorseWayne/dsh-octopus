import { BUILTIN_AGENT_MANIFESTS } from "../../core/agent-adapter.js";
import { spawn } from 'node:child_process';
import { runCodexRpcTask } from "../dsh/local-agent-codex-rpc.js";
import { parseCodexModelList, parseCodexRateLimits } from "../../core/local-agents.js";
import { cliProbe, envWithBinaryDir } from "./cli.js";
const CODEX_PROBE_TIMEOUT_MS = 12_000;
function readServiceTierFromConfigResult(result) {
    if (!result || typeof result !== 'object')
        return undefined;
    const cfg = result.config;
    if (!cfg || typeof cfg !== 'object')
        return undefined;
    const tier = cfg.service_tier;
    return typeof tier === 'string' && tier.trim() ? tier.trim() : undefined;
}
async function probeCodexAppServer(command, signal) {
    signal?.throwIfAborted();
    return new Promise((resolveProbe, rejectProbe) => {
        const child = spawn(command, ['app-server'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: envWithBinaryDir(command),
            windowsHide: true,
        });
        let settled = false;
        let buffer = '';
        let stderrTail = '';
        let modelsResult;
        let signedIn;
        let quotaResult;
        let defaultServiceTier;
        let accountDone = false;
        let quotaDone = false;
        let configDone = false;
        let accountTimer;
        const cleanup = () => {
            clearTimeout(deadline);
            clearTimeout(accountTimer);
            signal?.removeEventListener('abort', onAbort);
            try {
                child.stdin.end();
            }
            catch { /* ignore */ }
            if (!child.killed) {
                try {
                    child.kill('SIGTERM');
                }
                catch { /* ignore */ }
            }
        };
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolveProbe(value);
        };
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            rejectProbe(error);
        };
        const onAbort = () => fail(new Error('Codex probe cancelled'));
        signal?.addEventListener('abort', onAbort, { once: true });
        const deadline = setTimeout(() => {
            fail(new Error('codex app-server model probe timed out'));
        }, CODEX_PROBE_TIMEOUT_MS);
        const maybeFinish = () => {
            if (modelsResult === undefined)
                return;
            if (accountDone && quotaDone && configDone) {
                finish({
                    models: modelsResult,
                    ...(signedIn !== undefined ? { signedIn } : {}),
                    ...(quotaResult ? { quota: quotaResult } : {}),
                    ...(defaultServiceTier ? { defaultServiceTier } : {}),
                    ...(signedIn === false ? { error: 'Codex CLI is not signed in' } : {}),
                });
            }
            else if (!accountTimer) {
                // Don't wait long for account/read, rateLimits/read, or config/read once model/list is already complete.
                accountTimer = setTimeout(() => {
                    finish({
                        models: modelsResult,
                        ...(signedIn !== undefined ? { signedIn } : modelsResult.length > 0 ? { signedIn: true } : {}),
                        ...(quotaResult ? { quota: quotaResult } : {}),
                        ...(defaultServiceTier ? { defaultServiceTier } : {}),
                    });
                }, 900);
            }
        };
        child.on('error', err => fail(err));
        child.stdin.on('error', () => { });
        child.stderr.on('data', chunk => {
            stderrTail = (stderrTail + String(chunk)).slice(-500);
        });
        child.on('close', () => {
            if (settled)
                return;
            if (modelsResult !== undefined) {
                finish({
                    models: modelsResult,
                    ...(signedIn !== undefined ? { signedIn } : {}),
                    ...(quotaResult ? { quota: quotaResult } : {}),
                    ...(defaultServiceTier ? { defaultServiceTier } : {}),
                });
            }
            else {
                fail(new Error(`codex app-server exited before listing models${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`));
            }
        });
        child.stdout.on('data', chunk => {
            buffer += String(chunk);
            let idx = buffer.indexOf('\n');
            while (idx >= 0) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                idx = buffer.indexOf('\n');
                if (!line)
                    continue;
                let msg;
                try {
                    msg = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (msg.id === 1) {
                    if (msg.error) {
                        const m = typeof msg.error.message === 'string'
                            ? msg.error.message : 'initialize failed';
                        fail(new Error(`codex app-server initialize failed: ${m}`));
                        return;
                    }
                    try {
                        child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 3, method: 'account/read', params: { refreshToken: false } })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 4, method: 'account/rateLimits/read', params: {} })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 5, method: 'config/read', params: {} })}\n`);
                    }
                    catch (err) {
                        fail(err instanceof Error ? err : new Error(String(err)));
                        return;
                    }
                }
                else if (msg.id === 2) {
                    if (msg.error) {
                        const m = typeof msg.error.message === 'string'
                            ? msg.error.message : 'model/list failed';
                        fail(new Error(`codex model/list failed: ${m}`));
                        return;
                    }
                    modelsResult = parseCodexModelList(msg.result);
                    maybeFinish();
                }
                else if (msg.id === 3) {
                    accountDone = true;
                    if (!msg.error && typeof msg.result === 'object' && msg.result !== null) {
                        const res = msg.result;
                        if (res.requiresOpenaiAuth === true && res.account === null)
                            signedIn = false;
                        else if (res.account !== null && res.account !== undefined)
                            signedIn = true;
                    }
                    maybeFinish();
                }
                else if (msg.id === 4) {
                    quotaDone = true;
                    if (!msg.error && msg.result !== undefined) {
                        quotaResult = parseCodexRateLimits(msg.result);
                    }
                    maybeFinish();
                }
                else if (msg.id === 5) {
                    configDone = true;
                    if (!msg.error && msg.result !== undefined) {
                        defaultServiceTier = readServiceTierFromConfigResult(msg.result);
                    }
                    maybeFinish();
                }
            }
        });
        try {
            child.stdin.write(`${JSON.stringify({
                id: 1,
                method: 'initialize',
                params: { clientInfo: { name: 'dsh_team_router', title: 'DSH Team Router', version: '2.4.0' } },
            })}\n`);
        }
        catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
async function executeTurn(request) {
    const bridge = request.capabilityBridge;
    const codexFallbackPrompt = request.fallbackHistoryPrompt
        ?? (request.fallbackHistoryContext
            ? `${request.fallbackHistoryContext}\n\n[Follow-up Request]\n${request.prompt}`
            : undefined);
    try {
        const outcome = await runCodexRpcTask({
            command: request.command,
            cliModel: request.cliModel,
            ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
            prompt: request.prompt,
            ...(request.systemInstructions ? { developerInstructions: request.systemInstructions } : {}),
            ...(request.policyUpdateNotice ? { policyUpdateNotice: request.policyUpdateNotice } : {}),
            ...(codexFallbackPrompt ? { fallbackHistoryPrompt: codexFallbackPrompt } : {}),
            cwd: request.cwd,
            allowWrite: request.allowWrite,
            timeoutMs: request.timeoutMs,
            signal: request.signal,
            ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
            ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
            ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
            ...(request.modelSupportsFastTier !== undefined ? { modelSupportsFastTier: request.modelSupportsFastTier } : {}),
            ...(bridge ? { bridgeServerName: bridge.serverName, bridgeServerConfig: bridge.toCodexServerConfig() } : {}),
            ...(request.onLiveControl ? { onHandleReady: handle => request.onLiveControl?.(handle) } : {}),
            ...(request.onEvent ? { onEvent: request.onEvent } : {}),
        });
        const continuationMode = outcome.continuationMode === 'resumed'
            ? 'resumed_thread'
            : outcome.continuationMode === 'restarted_with_history'
                ? 'restarted_with_history'
                : 'new_thread';
        return {
            response: outcome.response,
            durationMs: outcome.durationMs,
            threadId: outcome.threadId,
            ...(outcome.usage ? { usage: outcome.usage } : {}),
            continuationMode,
            fastApplied: outcome.fastApplied,
            ...(request.systemInstructions ? { systemDelivery: 'developer_instructions' } : {}),
        };
    }
    finally {
        request.onLiveControl?.(undefined);
    }
}
export function createCodexAdapter() {
    const manifest = BUILTIN_AGENT_MANIFESTS.codex;
    return { manifest, requiresExecutable: true, probe: cliProbe(manifest.id, manifest.label, probeCodexAppServer), executeTurn };
}
//# sourceMappingURL=codex-adapter.js.map