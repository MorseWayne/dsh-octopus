const labels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };
export function sortedEfforts(ids) {
    const unique = new Set(ids.filter(id => id.trim() !== ''));
    return [...Object.keys(labels).filter(id => unique.delete(id)), ...unique];
}
export function effortLabel(id) {
    return Object.hasOwn(labels, id) ? labels[id] : id;
}
/** Never inherit the last turn's override when the user goes back to Default. */
export function defaultEffort(model, configured) {
    if (!model)
        return undefined;
    return [configured, model.nativeEffort, 'high', 'medium', 'low', ...model.efforts].find((id) => Boolean(id && model.efforts.includes(id)));
}
//# sourceMappingURL=agy-effort.js.map