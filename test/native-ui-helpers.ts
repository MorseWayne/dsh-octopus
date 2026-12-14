import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgyInstallTaskSnapshot, StatusSnapshot } from '../src/core/agy-types.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

const req = createRequire(import.meta.url);
const jsx = req('react/jsx-runtime') as {
  jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => React.ReactElement;
  jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => React.ReactElement;
};
const repoRoot = new URL('..', import.meta.url);

interface CapturedControl {
  tag: unknown;
  props: Record<string, unknown>;
}

export function createNativeUiLoader(navigation?: typeof import('../src/ui/octopus-navigation.ts')) {
  const navigationImports = navigation ? ['./octopus-navigation.ts', '../octopus-navigation.ts'] : [];
  const bundles = new Map<string, Promise<string>>();

  return async function loadNativeUiModule(relPath: string) {
    const entry = fileURLToPath(new URL(relPath, repoRoot));
    let bundle = bundles.get(entry);
    if (!bundle) {
      bundle = build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', ...navigationImports],
        define: { 'import.meta.url': JSON.stringify(entry) },
      }).then(result => result.outputFiles[0]!.text);
      bundles.set(entry, bundle);
    }

    const code = await bundle;
    const controls: CapturedControl[] = [];

    const wrappedReact = {
      ...React,
      createElement(tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
        const nextProps: Record<string, unknown> = props ? { ...props } : {};
        if (nextProps.children === undefined && children.length > 0) {
          nextProps.children = children.length === 1 ? children[0] : children;
        }
        controls.push({ tag, props: nextProps });
        return (React.createElement as (...args: unknown[]) => React.ReactElement)(tag, props, ...children);
      },
    };

    const wrapJsx = (orig: typeof jsx.jsx) => (type: unknown, props: Record<string, unknown>, key?: unknown) => {
      controls.push({ tag: type, props });
      return orig(type, props, key);
    };

    const customReq = (id: string) => {
      if (id === 'react') return wrappedReact;
      if (id === 'react/jsx-runtime') return { ...jsx, jsx: wrapJsx(jsx.jsx), jsxs: wrapJsx(jsx.jsxs) };
      if (navigation && navigationImports.includes(id)) return navigation;
      return req(id);
    };

    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function('require', 'module', 'exports', code);
    fn(customReq, mod, mod.exports);

    return {
      exports: mod.exports,
      controls,
      render(element: React.ReactElement): string {
        controls.length = 0;
        return renderToStaticMarkup(element);
      },
    };
  };
}

export function makeT(locale: 'en' | 'zh' | typeof en | typeof zh): Translate {
  const dict = typeof locale === 'string' ? (locale === 'zh' ? zh : en) : locale;
  return (key, params) => {
    let text: string = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

export function makeAgySnapshot(
  overrides: Partial<StatusSnapshot> = {},
  installTaskCompletion: Pick<AgyInstallTaskSnapshot, 'finishedAt'> = {},
): StatusSnapshot {
  return {
    providerId: 'antigravity-acp',
    enabled: true,
    connected: false,
    agentName: null,
    agentVersion: null,
    tierName: null,
    activeSessions: 0,
    sessions: [],
    mcpBridgeActive: false,
    usageTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
    },
    accounts: [],
    models: [],
    reviewProviders: [],
    config: {
      agyBin: '',
      workspaceRoot: '',
      defaultModel: '',
      defaultEffort: '',
      mcpBridge: true,
      sessionIdleTtlMs: 1_800_000,
      requestTimeoutMs: 600_000,
      geoFenceMode: 'block',
    },
    environment: {
      platform: 'linux',
      agyFound: true,
      agyBinPath: '/usr/local/bin/agy',
      agyVersion: '0.4.2',
      manualInstallCommand: 'npm i -g agy',
      installTask: {
        state: 'idle',
        action: 'install',
        message: '',
        logs: [],
        startedAt: 0,
        ...installTaskCompletion,
        manualCommand: 'npm i -g agy',
      },
    },
    lastError: null,
    updatedAt: 1000,
    ...overrides,
  };
}
