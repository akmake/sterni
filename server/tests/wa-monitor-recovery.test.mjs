// Run with node --test --experimental-test-module-mocks server/tests/wa-monitor-recovery.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, mock, after } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-monitor-recovery-'));
const auth = path.join(dir, 'auth_info_monitor');
const marker = path.join(dir, 'wa-monitor-state', 'requires-qr');
const credential = path.join(auth, 'fixture-creds.json');
const rel = (p) => new URL(p, import.meta.url).href;
const redirect = (p) => path.join(dir, p.split(/[/\\]/).slice(p.includes('wa-monitor-state') ? p.split(/[/\\]/).indexOf('wa-monitor-state') : -1).join('/'));
const sockets = [];
let latest = { isLatest: false, version: [9, 9, 9] };
const saved = [];
mock.module('fs', { defaultExport: {
    readFileSync: fs.readFileSync,
    existsSync: (p) => fs.existsSync(redirect(p)),
    mkdirSync: (p, opts) => fs.mkdirSync(redirect(p), opts),
    writeFileSync: (p, value, opts) => fs.writeFileSync(redirect(p), value, opts),
    rmSync: (p, opts) => fs.rmSync(redirect(p), opts),
    renameSync: (from, to) => fs.renameSync(redirect(from), redirect(to)),
} });
mock.module('@whiskeysockets/baileys', {
    defaultExport: ({ version }) => {
        const socket = { version, ev: new EventEmitter(), ws: Object.assign(new EventEmitter(), { isOpen: true }), end() { this.ws.isOpen = false; } };
        sockets.push(socket);
        return socket;
    },
    namedExports: {
        useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => saved.push(true) }),
        DisconnectReason: { loggedOut: 401, restartRequired: 515 },
        DEFAULT_CONNECTION_CONFIG: { version: [2, 3, 4] },
        fetchLatestBaileysVersion: async () => {
            if (latest instanceof Error) throw latest;
            return latest;
        },
        makeCacheableSignalKeyStore: () => ({}),
        ...Object.fromEntries([
            'downloadMediaMessage', 'normalizeMessageContent', 'getContentType', 'jidNormalizedUser', 'isPnUser',
            'isLidUser', 'isHostedPnUser', 'isHostedLidUser', 'isJidGroup', 'isJidBroadcast', 'isJidNewsletter', 'BufferJSON',
        ].map((name) => [name, () => {}])),
    },
});
for (const m of ['WhatsAppMessage', 'WhatsAppChat', 'WhatsAppMonitorSettings', 'userModel']) {
    mock.module(rel(`../models/${m}.js`), { defaultExport: {} });
}
mock.module(rel('../services/assignmentNotifier.js'), { namedExports: { pushToUser: async () => {} } });
const url = new URL('../services/whatsappMonitorService.js', import.meta.url);
const monitor = await import(url);
const flush = () => new Promise(setImmediate);
const last = () => sockets.at(-1);
const update = (data, socket = last()) => socket.ev.emit('connection.update', data);
const close = (statusCode) => update({ connection: 'close', lastDisconnect: { error: { output: { statusCode } } } });
const emitted = [];
monitor.attachMonitorIo({ to: () => ({ emit: (event, data) => emitted.push({ event, data }) }) });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('monitor recovers indefinitely, handles 515/401, and persists the QR gate', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    await monitor.connectMonitor();
    assert.deepEqual(last().version, [2, 3, 4]);
    fs.writeFileSync(credential, 'synthetic');
    for (let n = 1; n <= 19; n++) {
        close(503);
        assert.equal(monitor.getMonitorStatus().reconnectAttempts, n);
        const previous = last();
        t.mock.timers.tick(5 * 60_000);
        await flush();
        assert.notEqual(last(), previous, `retry ${n} should happen within 5 minutes`);
    }
    latest = { isLatest: true, version: [2, 4, 6] };
    const preceding = last();
    close(515);
    assert.equal(monitor.getMonitorStatus().reconnectAttempts, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.notEqual(last(), preceding);
    assert.deepEqual(last().version, [2, 4, 6]);
    update({ qr: 'stale QR' }, preceding);
    assert.equal(monitor.getMonitorQR(), null);
    update({ connection: 'open' });
    assert.equal(monitor.getMonitorStatus().state, 'connected');
    assert.equal(monitor.getMonitorStatus().reconnectAttempts, 0);

    latest = new Error('lookup down');
    const dead = last();
    dead.ws.isOpen = false;
    t.mock.timers.tick(5 * 60_000);
    await flush();
    assert.notEqual(last(), dead, 'watchdog should catch dead socket without a close event');
    assert.deepEqual(last().version, [2, 4, 6]);
    assert.equal(monitor.getMonitorStatus().reconnectAttempts, 0);
    close(503);
    t.mock.timers.tick(3_000);
    await flush();
    t.mock.timers.tick(1_600);
    await flush();
    update({ connection: 'open' });
    assert.equal(monitor.getMonitorStatus().reconnectAttempts, 0, 'successful connect clears previous failures');

    const beforeLogout = last();
    close(401);
    assert.equal(monitor.getMonitorStatus().state, 'requires_qr');
    assert.equal(emitted.at(-1).data.state, 'requires_qr');
    assert.equal(fs.readFileSync(credential, 'utf8'), 'synthetic');
    assert.match(fs.readFileSync(marker, 'utf8'), /logged_out/);
    t.mock.timers.tick(5 * 60_000);
    await flush();
    assert.equal(last(), beforeLogout);
    // A fresh module instance models a restarted process sharing the same files.
    const restarted = await import(`${url.href}?restart`);
    await restarted.connectMonitor();
    assert.equal(restarted.getMonitorStatus().state, 'requires_qr');
    assert.equal(last(), beforeLogout);
    await restarted.connectMonitor({ manual: true });
    assert.notEqual(last(), beforeLogout);
    assert.equal(fs.existsSync(marker), true, 'marker stays until successful pairing');
    const archive = fs.readdirSync(path.dirname(marker)).find((name) => name.startsWith('previous-auth-'));
    assert.equal(fs.readFileSync(path.join(path.dirname(marker), archive, path.basename(credential)), 'utf8'), 'synthetic');
    update({ connection: 'open' });
    assert.equal(restarted.getMonitorStatus().state, 'connected');
    assert.equal(fs.existsSync(marker), false);
});
