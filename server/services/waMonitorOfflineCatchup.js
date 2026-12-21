// Compatibility shim for Baileys 7.0.0-rc.9. Keep this monitor-only.
// Upstream handles these natively in #2958 (status ACK) and #3014 (offline batches).
export function installLegacyOfflineCatchup(sock, { count = () => {}, stale = () => false, debounceMs = 250 } = {}) {
    let active = false;
    let requesting = false;
    let frames = 0;
    let timer;
    const clear = () => { clearTimeout(timer); timer = undefined; };
    const stop = () => { active = false; frames = 0; clear(); };
    const schedule = () => {
        clear();
        if (!active || !frames || stale()) return;
        timer = setTimeout(async () => {
            timer = undefined;
            if (!active || stale() || !sock.ws.isOpen || !frames || requesting) return;
            frames = 0;
            requesting = true;
            try {
                // The library asks for the first batch. Ask for subsequent batches only
                // after receiving offline stanzas, until the upstream end marker.
                await sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] });
                count('offlineBatchRequested');
            } catch {
                // Retry with a pause if the current connection is still open.
                count('offlineBatchRequestError');
                if (active && !stale() && sock.ws.isOpen) frames++;
            } finally {
                requesting = false;
                if (frames && active && !stale() && sock.ws.isOpen) schedule();
            }
        }, debounceMs);
        timer.unref();
    };
    sock.ws.on('CB:ib,,offline_preview', () => { stop(); active = !stale(); });
    sock.ws.on('CB:ib,,offline', stop);
    sock.ev.on('connection.update', ({ connection }) => { if (connection === 'close') stop(); });
    sock.ws.on('frame', (node) => {
        if (!active || stale() || node?.attrs?.offline === undefined) return;
        frames++;
        schedule();
    });
    // The phone monitor never ingests stories. Acknowledge them without decoding or storing them.
    sock.ws.on('CB:status', (node) => {
        if (stale() || node?.attrs?.from !== 'status@broadcast' || !node?.attrs?.id) return;
        sock.sendMessageAck(node).then(() => count('statusAcked'), () => count('statusAckError'));
    });
    return stop;
}
