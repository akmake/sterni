import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';

let refreshes = 0;
let connects = 0;
const socket = new EventEmitter();
socket.connect = () => { connects++; };
mock.module('socket.io-client', { namedExports: { io: () => socket } });
mock.module(new URL('../src/utils/api.js', import.meta.url).href, {
  defaultExport: { post: async (url) => { assert.equal(url, '/auth/refresh'); refreshes++; } },
});
const { connectSocket } = await import('../src/utils/socket.js');

test('recovers missing and invalid access cookies, but not transport errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(connectSocket(), socket);
  socket.emit('connect_error', new Error('websocket error'));
  assert.equal(refreshes, 0);
  socket.emit('connect_error', new Error('Authentication required'));
  socket.emit('connect_error', new Error('Authentication required'));
  await new Promise(setImmediate);
  assert.equal(refreshes, 1);
  assert.equal(connects, 1);
  t.mock.timers.tick(5000);
  socket.emit('connect_error', new Error('Invalid token'));
  await new Promise(setImmediate);
  assert.equal(refreshes, 2);
  assert.equal(connects, 2);
});
