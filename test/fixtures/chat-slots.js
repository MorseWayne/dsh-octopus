// Browser-only probe installed in a disposable profile, outside the Octopus bundle.
window.__ModuleLoader__.load({ id: 'octopus-test-slots', factory(require) {
  const React = require('react');
  const h = React.createElement;
  const key = 'octopus-test-notice';
  function match(e) {
    if (e.type !== 'user/message' || e.surfaceOp !== 'append') return null;
    const { source, content, id } = e.data;
    if (!id || source?.kind !== 'octopus-local-result' || source.form !== 'notice' || content?.length !== 1) return null;
    try {
      const body = JSON.parse(content[0].text);
      return body.runId === source.runId && body.turn === source.turn && ['question', 'result', 'stall'].includes(body.type)
        ? { id, role: 'start', exclusive: true } : null;
    } catch { return null; }
  }
  return { inject: ['slots', 'uiConversation', 'sessions', 'sessionPanelActivities', 'sidebarRight', 'sidebarRightTabs'], apply(ctx) {
    ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key },
      ({ node }) => h('span', { 'data-test-notice': node.data.type }, node.data.type)));
    ctx.uiConversation.events.register({ kind: key, target: 'chat', match,
      start: (_, m) => ({ seq: m.event.seq, type: JSON.parse(m.event.data.content[0].text).type }),
      update: c => c.state,
      buildViewNode: c => c.state && ({ id: c.id, key: c.key, kind: key, data: c.state, target: 'chat',
        anchorSeq: c.state.seq, location: c.start?.location ?? { kind: 'unresolved' }, groupTree: 'input', visibility: 'visible' }),
    });
    const id = 'octopus-test-section';
    const items = [{ id: 'test', text: 'Native duplicate', status: 'running', time: null }];
    ctx.sessionPanelActivities.register({ id, title: () => 'Test', observe: () => ({
      getSnapshot: () => items, subscribe: () => () => {},
    }) });
    const bindings = new WeakMap();
    let count = 0;
    const inject = sessionId => {
      const binding = ctx.sessions.binding(sessionId);
      if (!bindings.has(binding)) bindings.set(binding, ++count);
      return { token: bindings.get(binding) };
    };
    for (const name of ['conversation.input.dock', 'conversation.session.panel.section']) {
      ctx.slots.inject(name, () => ctx.slots.register({ name, id, inject, label: () => 'Probe' }, ({ token, presentation }) =>
        h('div', { 'data-test-seat': presentation ?? 'dock' }, String(token))));
    }
    const kind = 'octopus-test-tab';
    ctx.sidebarRightTabs.register({ id: kind, kind, title: () => 'Test' });
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: kind },
      ({ useTabInfo }) => {
        const { tab } = useTabInfo();
        return h('button', { 'data-test-tab': tab.id, onClick: () => tab.actions.close() }, tab.navigation.params.run);
      }));
    window.openTestTask = run => ctx.sidebarRight.openContent(kind, { run }, { key: kind, destination: 'sidebar' });
  } };
} });
