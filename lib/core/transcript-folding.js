function isStepItem(item) {
    return item.kind === 'thinking' || item.kind === 'tool';
}
export function groupTranscriptEntries(transcript, runIsLive) {
    const output = [];
    let buffer = [];
    const flush = (followedBySettlingItem) => {
        if (buffer.length === 0)
            return;
        if (buffer.length === 1) {
            output.push({ kind: 'item', item: buffer[0] });
            buffer = [];
            return;
        }
        let thinkingCount = 0;
        let toolCount = 0;
        let failedToolCount = 0;
        let hasRunning = false;
        for (const item of buffer) {
            if (item.kind === 'thinking') {
                thinkingCount += 1;
                if (item.streaming)
                    hasRunning = true;
            }
            else {
                toolCount += 1;
                if (item.status === 'failed')
                    failedToolCount += 1;
                if (item.status === 'running')
                    hasRunning = true;
            }
        }
        const isActiveTrailing = runIsLive && !followedBySettlingItem;
        const defaultCollapsed = !isActiveTrailing && !hasRunning;
        output.push({
            kind: 'step-group',
            id: `grp-${buffer[0].id}`,
            items: buffer,
            thinkingCount,
            toolCount,
            failedToolCount,
            hasRunning,
            defaultCollapsed,
        });
        buffer = [];
    };
    for (const item of transcript) {
        if (isStepItem(item)) {
            buffer.push(item);
        }
        else {
            flush(item.kind === 'message' || item.kind === 'user');
            output.push({ kind: 'item', item });
        }
    }
    flush(false);
    return output;
}
//# sourceMappingURL=transcript-folding.js.map