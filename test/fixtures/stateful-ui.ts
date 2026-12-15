import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { captureJsx, flattenText, loadUiModule } from './ui-bundle.ts';

export interface RecordedControl {
  tag: string;
  text: string;
  props: Record<string, any>;
}

export async function loadStatefulUiBundle(
  entrySource: string,
  globals: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): Promise<{
  exports: Record<string, any>;
  controls: RecordedControl[];
  clearControls: () => void;
  resetHooks: () => void;
  render: (Component: any, props: Record<string, unknown>) => { html: string; controls: RecordedControl[] };
}> {
  const controls: RecordedControl[] = [];
  const hookStore = new Map<string, {
    states: unknown[];
    refs: Array<{ current: unknown }>;
    memos: Array<{ deps?: readonly unknown[]; value: unknown }>;
    effects: Array<{ deps?: readonly unknown[] }>;
  }>();
  let currentComponentKey = 'root';
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;
  let pendingEffects: Array<() => void> = [];
  const cleanups: Array<() => void> = [];

  const bucket = () => {
    let entry = hookStore.get(currentComponentKey);
    if (!entry) {
      entry = { states: [], refs: [], memos: [], effects: [] };
      hookStore.set(currentComponentKey, entry);
    }
    return entry;
  };

  const record = (type: unknown, props: Record<string, any> | null, children?: unknown) => {
    if (typeof type === 'function' && props?.options) controls.push({tag:'picker', text:'', props});
    if (type === 'section' && props?.onKeyDown) controls.push({tag:'section', text:'', props});
    if ((type === 'button' || type === 'input' || type === 'textarea' || type === 'form' || type === 'select') && props) {
      controls.push({
        tag: type,
        text: flattenText(children !== undefined ? children : props.children).trim(),
        props,
      });
    }
  };

  const statefulReact = {
    ...React,
    createElement(type: any, props: Record<string, any> | null, ...children: unknown[]) {
      record(type, props, children.length === 1 ? children[0] : children);
      return (React.createElement as (...args: unknown[]) => unknown)(type, props, ...children);
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const b = bucket();
      const idx = stateCursor++;
      if (!(idx in b.states)) {
        b.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        b.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(b.states[idx] as T) : next;
      };
      return [b.states[idx] as T, setter];
    },
    useReducer<S, A>(reduce: (state: S, action: A) => S, initial: undefined, init: () => S) {
      const [state, set] = statefulReact.useState(init);
      return [state, (action: A) => set(prev => reduce(prev, action))];
    },
    useRef<T>(initial: T) {
      const b = bucket();
      const idx = refCursor++;
      if (!(idx in b.refs)) b.refs[idx] = { current: initial };
      return b.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const b = bucket();
      const idx = memoCursor++;
      const prev = b.memos[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]))) {
        const value = factory();
        b.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends Function>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const b = bucket();
      const idx = effectCursor++;
      const prev = b.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        b.effects[idx] = { ...(deps ? { deps } : {}) };
        pendingEffects.push(() => {
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        });
      }
    },
    useLayoutEffect() {},
    useId() {
      return `uid-${stateCursor}-${memoCursor}`;
    },
    useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T): T {
      return getSnapshot();
    },
  };

  const exports = await loadUiModule({ source: entrySource }, globals, {
    ...overrides, react: statefulReact, 'react/jsx-runtime': captureJsx(record),
  });

  const expandTree = (node: unknown, path = 'root', slot = 0): unknown => {
    if (Array.isArray(node)) return node.map((child, idx) => expandTree(child, path, idx));
    if (!React.isValidElement(node)) return node;
    const type = node.type as unknown;
    if (type === React.Fragment) {
      const children = (node.props as { children?: unknown } | undefined)?.children;
      const expanded = expandTree(children, `${path}>frag:${slot}`, 0);
      return React.createElement(React.Fragment, { key: node.key ?? slot },
        ...(Array.isArray(expanded) ? expanded : [expanded]) as React.ReactNode[]);
    }
    if (typeof type === 'function') {
      const prevKey = currentComponentKey;
      const prevState = stateCursor;
      const prevRef = refCursor;
      const prevMemo = memoCursor;
      const prevEffect = effectCursor;
      const compName = (type as { name?: string }).name || 'fn';
      currentComponentKey = `${path}>${compName}:${String(node.key ?? slot)}`;
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      const rendered = (type as (props: any) => unknown)(node.props);
      const expanded = expandTree(rendered, currentComponentKey, 0);
      currentComponentKey = prevKey;
      stateCursor = prevState;
      refCursor = prevRef;
      memoCursor = prevMemo;
      effectCursor = prevEffect;
      // Keep the component key when the synthetic renderer inlines a list item.
      return node.key !== null && React.isValidElement(expanded) ? React.cloneElement(expanded, {key:node.key}) : expanded;
    }
    const props = node.props as { children?: unknown } | undefined;
    if (props && 'children' in props && props.children !== undefined) {
      const nextChildren = expandTree(props.children, `${path}>${String(type)}:${slot}`, 0);
      return React.cloneElement(
        node as React.ReactElement<any>,
        undefined,
        ...(Array.isArray(nextChildren) ? nextChildren : [nextChildren]),
      );
    }
    return node;
  };

  const render = (Component: any, props: Record<string, unknown>) => {
    controls.length = 0;
    pendingEffects = [];
    const tree = expandTree(React.createElement(Component, props), typeof Component === 'function' ? (Component.name || 'root') : 'root', 0);
    for (const effect of pendingEffects) effect();
    const html = renderToStaticMarkup(tree as React.ReactElement);
    return { html, controls: [...controls] };
  };

  return {
    exports,
    controls,
    clearControls: () => { controls.length = 0; },
    resetHooks: () => {
      while (cleanups.length) {
        try { cleanups.pop()!(); } catch { /* ignore */ }
      }
      hookStore.clear();
    },
    render,
  };
}
