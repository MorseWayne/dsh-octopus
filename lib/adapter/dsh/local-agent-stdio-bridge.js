import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
export function resolveStdioBridgeInvocation(moduleUrl = import.meta.url) {
    const compiled = fileURLToPath(new URL('./local-agent-stdio-bridge.js', moduleUrl));
    const source = fileURLToPath(new URL('./local-agent-stdio-bridge.ts', moduleUrl));
    return { command: process.execPath, args: existsSync(compiled) ? [compiled] : ['--experimental-strip-types', source] };
}
async function run() {
    const url = new URL(process.env.DSH_TEAM_ROUTER_MCP_URL ?? '');
    const token = process.env.DSH_TEAM_ROUTER_MCP_TOKEN;
    if (!token || url.hostname !== '127.0.0.1' || !['http:', 'https:'].includes(url.protocol)) {
        throw new Error('Expected an authenticated loopback MCP endpoint');
    }
    const client = url.protocol === 'https:' ? https : http;
    const timeout = Number(process.env.DSH_TEAM_ROUTER_MCP_TIMEOUT_MS ?? 125_000);
    if (!Number.isSafeInteger(timeout) || timeout <= 0)
        throw new Error('Invalid MCP timeout');
    function post(line) {
        return new Promise((resolve, reject) => {
            const req = client.request(url, {
                method: 'POST', agent: false, signal: AbortSignal.timeout(timeout),
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(line) },
            }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('error', reject);
                res.on('end', () => {
                    const status = res.statusCode ?? 0;
                    if (status >= 200 && status < 300)
                        resolve(Buffer.concat(chunks).toString());
                    else
                        reject(new Error(`Bridge HTTP ${status}`));
                });
            });
            req.on('error', reject);
            req.end(line);
        });
    }
    createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
        if (!line.trim())
            return;
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
            return;
        }
        try {
            const response = await post(line);
            if (response)
                process.stdout.write(JSON.stringify(JSON.parse(response)) + '\n');
        }
        catch (error) {
            if (message?.id !== undefined)
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : 'Bridge failed' },
                }) + '\n');
        }
    });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    run().catch(() => { process.stderr.write('Invalid MCP bridge configuration\n'); process.exitCode = 1; });
}
//# sourceMappingURL=local-agent-stdio-bridge.js.map