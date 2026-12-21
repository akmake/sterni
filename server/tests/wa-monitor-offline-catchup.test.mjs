import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { installLegacyOfflineCatchup } from '../services/waMonitorOfflineCatchup.js';
function setup() {
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    const ev = new EventEmitter(), batches = [], acks = [];
    let stale = false;
    const stop = installLegacyOfflineCatchup({ ws, ev,
        sendNode: async (node) => batches.push(node),
        sendMessageAck: async (node) => acks.push(node),
    }, { debounceMs: 4, stale: () => stale });
    return { ws, ev, batches, acks, stop, retire: () => { stale = true; } };
}
const offline = { tag: 'message', attrs: { offline: '2' } };
test('requests one subsequent batch after a burst; repeats only on new offline stanzas', async () => {
    const { ws, batches, stop } = setup();
    ws.emit('CB:ib,,offline_preview');
    ws.emit('frame', { tag: 'message', attrs: {} });
    await wait(15);
    assert.equal(batches.length, 0);
    for (let i = 0; i < 100; i++) ws.emit('frame', offline);
    await wait(15);
    assert.deepEqual(batches, [{ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }]);
    await wait(12);
    assert.equal(batches.length, 1);
    ws.emit('frame', offline);
    await wait(12);
    assert.equal(batches.length, 2);
    stop();
});
for (const terminal of ['end', 'close', 'stale']) test(`does not request after ${terminal}`, async () => {
    const { ws, ev, batches, retire } = setup();
    ws.emit('CB:ib,,offline_preview');
    ws.emit('frame', offline);
    if (terminal === 'end') ws.emit('CB:ib,,offline');
    if (terminal === 'close') ev.emit('connection.update', { connection: 'close' });
    if (terminal === 'stale') retire();
    await wait(15);
    assert.equal(batches.length, 0);
});
test('acknowledges only actual statuses; has no app ingestion path', async () => {
    const { ws, acks } = setup();
    const status = { tag: 'status', attrs: { from: 'status@broadcast', id: 'synthetic' } };
    ws.emit('CB:status', status);
    ws.emit('CB:status', { tag: 'status', attrs: { from: 'irrelevant', id: 'synthetic' } });
    assert.deepEqual(acks, [status]);
});
