export function ensureLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const raw = [env.NO_PROXY, env.no_proxy].filter((v): v is string => Boolean(v?.trim())).join(',');
  const existing = raw.split(',').map(s => s.trim()).filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!existing.includes(host)) existing.push(host);
  }
  const combined = existing.join(',');
  env.NO_PROXY = combined;
  env.no_proxy = combined;
}

const ISOLATED_STRIP_EXACT = new Set([
  'OPENCODE_DB',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_API_KEY',
  'OPENCODE_SERVER_PASSWORD',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'SSH_ASKPASS',
  'GPG_AGENT_INFO',
  'KUBECONFIG',
  'GIT_ASKPASS',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_CONFIG',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'NPM_CONFIG__AUTH',
  'NPM_CONFIG__AUTHTOKEN',
]);

const ISOLATED_STRIP_PREFIXES = [
  'CODEX_',
  'OPENAI_',
  'CHATGPT_',
  'ANTHROPIC_',
  'GEMINI_',
  'OPENROUTER_',
  'DEEPSEEK_',
  'AZURE_OPENAI_',
] as const;

const ISOLATED_STRIP_SECRET_RE = /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS?)$/i;

/**
 * Builds a subprocess environment for an isolated or managed local agent.
 * Inherits host runtime settings (proxies, CA bundles, PATH, locale, etc.)
 * while blacklisting host credentials, provider overrides, and host XDG/CODEX pointers.
 */
export function buildIsolatedAgentEnv(
  overrides: NodeJS.ProcessEnv = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ISOLATED_STRIP_EXACT.has(upper)) continue;
    if (ISOLATED_STRIP_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    if (ISOLATED_STRIP_SECRET_RE.test(upper)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  ensureLoopbackNoProxy(env);
  return env;
}
