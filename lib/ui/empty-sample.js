/** Explain an empty sample using only the selected routes. A catalog failure or missing grant
 * on an unselected route must never be given as the reason the selection did not qualify. */
export function emptySampleReason(rows, ready, empty, undocumented) {
    if (empty)
        return 'poolEmpty';
    if (!ready)
        return 'notVerified';
    const relevant = rows.filter(r => r.reason !== 'notSelectedCandidate' && !r.card.retired);
    if (!relevant.length && undocumented)
        return 'poolUnknownPreview';
    if (relevant.some(r => r.status === 'notVerified'))
        return 'incompletePool';
    const listed = relevant.filter(r => r.status === 'listed');
    if (listed.length && listed.every(r => r.grant === 'profileMissing'))
        return 'profileMissing';
    if (listed.length && listed.every(r => r.grant !== 'profileListed') && listed.some(r => r.grant === 'grantUnknown'))
        return 'grantUnknown';
    if (relevant.length && relevant.every(r => r.status === 'notListed'))
        return 'notListed';
    if (relevant.length && relevant.every(r => r.status === 'effortUnknown'))
        return 'effortUnknown';
    return 'sampleEmpty';
}
//# sourceMappingURL=empty-sample.js.map