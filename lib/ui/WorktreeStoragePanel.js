import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { cleanupWorktrees, fetchWorktreeStorage, reconcileWorktrees } from "./local-agent-runs-client.js";
import { openWorkbench } from "./octopus-navigation.js";
import { classificationLabels, formatStorageBytes, groupWorktreeStorageItems, matchesStorageFilter, needsDeleteConfirmation, storageFilters, } from "./worktree-storage.js";
export function WorktreeStoragePanel({ t, sessionsById }) {
    const [snapshot, setSnapshot] = React.useState();
    const [filter, setFilter] = React.useState('all');
    const [selected, setSelected] = React.useState([]);
    const [confirm, setConfirm] = React.useState(false);
    const [busy, setBusy] = React.useState();
    const [notice, setNotice] = React.useState('');
    const [skipped, setSkipped] = React.useState([]);
    const [error, setError] = React.useState('');
    React.useEffect(() => {
        let active = true;
        setBusy('loading');
        void fetchWorktreeStorage().then(result => {
            if (!active)
                return;
            if (result.ok)
                setSnapshot(result.snapshot);
            else
                setError(result.error);
            setBusy(undefined);
        });
        return () => { active = false; };
    }, []);
    const act = async (mode) => {
        setBusy(mode);
        setConfirm(false);
        setError('');
        setNotice('');
        setSkipped([]);
        if (mode === 'reconcile') {
            const result = await reconcileWorktrees({ autoClean: true });
            if (result.ok) {
                setSnapshot(result.snapshot);
                setSelected([]);
                setNotice(t('wtReconcileResult', { count: result.reconciled, cleaned: result.cleaned.length }));
                const reloaded = await fetchWorktreeStorage();
                if (reloaded.ok)
                    setSnapshot(reloaded.snapshot);
                else
                    setError(reloaded.error);
            }
            else
                setError(result.error);
        }
        else {
            const result = await cleanupWorktrees(mode === 'safe' ? { mode } : { mode, ids: selected });
            if (result.ok) {
                setSnapshot(result.snapshot);
                setSelected([]);
                setNotice(t('wtCleanupResult', { count: result.cleaned.length, size: formatStorageBytes(result.freedBytes) }));
                setSkipped(result.skipped);
            }
            else
                setError(result.error);
        }
        setBusy(undefined);
    };
    const rows = snapshot?.items.filter(item => matchesStorageFilter(item, filter)) ?? [];
    const groups = React.useMemo(() => groupWorktreeStorageItems(rows, sessionsById, t('language')), [rows, sessionsById, t]);
    const deleteSelected = () => {
        if (snapshot?.items.some(item => selected.includes(item.id) && needsDeleteConfirmation(item)))
            setConfirm(true);
        else
            void act('selected');
    };
    return _jsxs("section", { className: "oct-storage", "aria-busy": !!busy, children: [_jsxs("header", { className: "oct-storage-head", children: [_jsx("h2", { children: t('wtWorktrees') }), _jsxs("div", { className: "oct-storage-actions", children: [_jsx("button", { type: "button", disabled: !!busy, onClick: () => void act('reconcile'), children: t(busy === 'reconcile' ? 'localAgentsRefreshing' : 'wtRefresh') }), _jsx("button", { type: "button", className: "oct-storage-clean", disabled: !!busy || !snapshot?.safeCleanCount, onClick: () => void act('safe'), children: t('wtCleanSafe') }), _jsx("button", { type: "button", className: "oct-storage-delete", disabled: !!busy || !selected.length, onClick: deleteSelected, children: t('wtDeleteSelected', { count: selected.length }) })] })] }), snapshot && _jsx("dl", { className: "oct-storage-stats", children: [
                    ['wtTotal', snapshot.totalCount, formatStorageBytes(snapshot.totalBytes)],
                    ['wtSafe', snapshot.safeCleanCount, formatStorageBytes(snapshot.safeCleanBytes)],
                    ['wtChanges', snapshot.pendingCount], ['wtOrphans', snapshot.orphanCount], ['wtLive', snapshot.liveCount],
                ].map(([label, count, size]) => _jsxs("div", { children: [_jsx("dt", { children: t(label) }), _jsxs("dd", { children: [count, " ", size && _jsx("small", { children: size })] })] }, label)) }), confirm && _jsxs("div", { className: "oct-storage-confirm", role: "group", "aria-label": t('octopusDeleteAction'), children: [_jsx("p", { children: t('wtDeleteConfirm', { count: selected.length }) }), _jsxs("div", { className: "oct-storage-actions", children: [_jsx("button", { type: "button", onClick: () => setConfirm(false), children: t('localAgentsWorktreeCancel') }), _jsx("button", { type: "button", className: "oct-danger", onClick: () => void act('selected'), children: t('octopusDeleteAction') })] })] }), error && _jsx("p", { role: "alert", children: error }), notice && _jsxs("div", { className: "oct-storage-notice", role: "status", children: [notice, skipped.length > 0 && _jsxs("details", { children: [_jsx("summary", { children: t('wtSkipped', { count: skipped.length }) }), _jsx("ul", { children: skipped.map(item => _jsxs("li", { children: [_jsx("code", { children: item.id }), " \u00B7 ", item.reason] }, item.id)) })] })] }), busy === 'loading' && _jsx("p", { role: "status", children: t('localAgentsRefreshing') }), snapshot && _jsxs(_Fragment, { children: [_jsx("div", { className: "oct-filters oct-storage-filters", children: Object.keys(storageFilters).map(key => _jsx("button", { type: "button", "aria-pressed": filter === key, disabled: !!busy, onClick: () => {
                                setFilter(key);
                                setSelected([]);
                                setConfirm(false);
                            }, children: t(storageFilters[key]) }, key)) }), rows.length === 0 && _jsx("p", { children: t('wtEmptyList') }), _jsx("div", { className: "oct-storage-groups", children: groups.map(group => {
                            const selectableIds = group.items.filter(item => item.classification !== 'live').map(item => item.id);
                            const allGroupSelected = selectableIds.length > 0 && selectableIds.every(id => selected.includes(id));
                            const toggleGroup = (checked) => {
                                setConfirm(false);
                                setSelected(prev => {
                                    const set = new Set(prev);
                                    for (const id of selectableIds) {
                                        if (checked)
                                            set.add(id);
                                        else
                                            set.delete(id);
                                    }
                                    return [...set];
                                });
                            };
                            return _jsxs("section", { className: "oct-storage-group", "data-kind": group.kind, children: [_jsxs("header", { className: "oct-storage-group-head", children: [_jsxs("label", { className: "oct-storage-group-label", children: [_jsx("input", { type: "checkbox", checked: allGroupSelected, disabled: !!busy || selectableIds.length === 0, "aria-label": group.title, onChange: event => toggleGroup(event.currentTarget.checked) }), _jsx("strong", { title: group.title, children: group.title })] }), _jsxs("span", { className: "oct-storage-group-meta", children: [group.items.length, " \u00B7 ", formatStorageBytes(group.totalBytes)] })] }), _jsx("ul", { className: "oct-storage-rows", children: group.items.map(item => {
                                            const title = item.runDescription || item.dirName;
                                            const detail = [item.repoName, item.branch, item.runDescription && item.dirName, item.detail].filter(Boolean).join(' · ');
                                            return _jsxs("li", { children: [_jsx("input", { type: "checkbox", checked: selected.includes(item.id), disabled: !!busy || item.classification === 'live', "aria-label": item.runDescription || item.dirName, onChange: event => {
                                                            const checked = event.currentTarget.checked;
                                                            setConfirm(false);
                                                            setSelected(ids => checked ? [...ids, item.id] : ids.filter(id => id !== item.id));
                                                        } }), _jsxs("div", { className: "oct-storage-info", children: [_jsxs("div", { className: "oct-storage-title", children: [_jsx("strong", { title: title, children: title }), _jsx("span", { className: "oct-storage-badge", "data-cls": item.classification, children: t(classificationLabels[item.classification]) })] }), _jsx("div", { className: "oct-storage-detail", title: detail, children: detail })] }), _jsxs("div", { className: "oct-storage-meta", children: [formatStorageBytes(item.sizeBytes), _jsx("time", { dateTime: new Date(item.updatedAt).toISOString(), children: new Date(item.updatedAt).toLocaleString(t('language')) })] }), item.runId && _jsx("button", { type: "button", onClick: () => openWorkbench('tasks', item.runId), children: t('wtOpenRun') })] }, item.id);
                                        }) })] }, group.key);
                        }) })] })] });
}
//# sourceMappingURL=WorktreeStoragePanel.js.map