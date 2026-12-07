import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createApp } from '../../../src/adapter/app.js';
import { FakeUD } from '../../support/fake-ud.js';
import { startFakeHA } from '../../support/fake-ha-server.js';
import { createManualClock } from '../../support/manual-clock.js';
import { waitFor } from '../../support/wait.js';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function setup({ actionTypes } = {}) {
  const server = await startFakeHA();
  const ud = new FakeUD();
  const clock = createManualClock();
  const app = createApp({
    ud,
    createSocket: (u) => new WebSocket(u),
    clock,
    locales: { en: {}, de_DE: {} },
    actionTypes,
    consoleTarget: null,
  });
  cleanups.push(() => server.close(), () => app.dispose());
  return { server, ud, clock, app };
}

test('connect uses the plugin UUID and onConnected requests global settings', async () => {
  const { ud } = await setup();
  assert.equal(ud.uuid, 'com.ulanzi.ulanzistudio.hadeck');
  ud.emit('connected', {});
  assert.equal(ud.callsOf('getGlobalSettings').length, 1);
});

test('without actions, global settings are requested again after 5 s and loading ends after 15 s', async () => {
  const { ud, clock, app } = await setup();
  ud.emit('connected', {});
  assert.equal(app.connectionStatus, 'connecting');
  clock.tick(4999);
  assert.equal(ud.callsOf('getGlobalSettings').length, 1);
  clock.tick(1);
  assert.equal(ud.callsOf('getGlobalSettings').length, 2);
  clock.tick(9999);
  assert.equal(app.connectionStatus, 'connecting');
  clock.tick(1);
  assert.equal(app.connectionStatus, 'unconfigured');
  const log = JSON.stringify(ud.callsOf('logMessage').map((c) => c.args));
  assert.match(log, /no global settings received from Ulanzi Studio/);
  clock.tick(60_000);
  assert.equal(ud.callsOf('getGlobalSettings').length, 2);
});

test('the first added action requests global settings with its context right away', async () => {
  const actionTypes = { toggle: () => ({}) };
  const { ud, clock } = await setup({ actionTypes });
  ud.emit('connected', {});
  const context = ud.emitAction('add', 'toggle', { key: '0_0', param: {} });
  ud.emitAction('add', 'toggle', { key: '1_0', param: {} });
  const calls = ud.callsOf('getGlobalSettings');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0], undefined);
  assert.equal(calls[1].args[0], context);
  // The 5 s retry repeats both requests.
  clock.tick(5000);
  assert.deepEqual(ud.callsOf('getGlobalSettings').slice(2).map((c) => c.args[0]), [undefined, context]);
});

test('with a Studio that only answers context requests, settings arrive without waiting', async () => {
  const actionTypes = { toggle: () => ({}) };
  const { ud, clock, app, server } = await setup({ actionTypes });
  ud.simulateGlobalSettingsStore({ haUrl: server.url, haToken: 'valid-token' });
  ud.emit('connected', {});
  ud.emitAction('add', 'toggle', { key: '0_0', param: {} });
  await waitFor(() => app.client.status === 'connected', { message: 'connected without retry' });
  clock.tick(60_000);
  assert.equal(ud.callsOf('getGlobalSettings').length, 2);
  const warns = ud.callsOf('logMessage').filter((c) => c.args[1] === 'warn').map((c) => c.args[0]);
  assert.ok(!warns.some((w) => /no global settings/.test(w)));
});

test('loading ends and the status is pushed when settings without a URL arrive', async () => {
  const { ud, app } = await setup();
  const statuses = [];
  app.onStatus((s) => statuses.push(s));
  ud.emit('connected', {});
  ud.emit('didReceiveGlobalSettings', { settings: {} });
  assert.equal(app.connectionStatus, 'unconfigured');
  assert.ok(statuses.includes('unconfigured'));
});

test('no second request when global settings arrive in time; the log never shows the values', async () => {
  const { ud, clock } = await setup();
  ud.emit('connected', {});
  ud.emit('didReceiveGlobalSettings', { settings: { haUrl: 'http://127.0.0.1:1', haToken: 'secret-token-123' } });
  clock.tick(10_000);
  assert.equal(ud.callsOf('getGlobalSettings').length, 1);
  const log = JSON.stringify(ud.callsOf('logMessage').map((c) => c.args));
  assert.match(log, /global settings received \(field: settings, url: set, token: set\)/);
  assert.doesNotMatch(log, /secret-token-123|127\.0\.0\.1:1/);
  // Warning level: Ulanzi Studio drops info lines from its log file.
  const received = ud.callsOf('logMessage').find((c) => String(c.args[0]).includes('global settings received'));
  assert.equal(received.args[1], 'warn');
});

for (const field of ['payload', 'param']) {
  test(`global settings delivered in "${field}" configure the HA client`, async () => {
    const { ud, server, app } = await setup();
    ud.emit('didReceiveGlobalSettings', { [field]: { haUrl: server.url, haToken: 'valid-token' } });
    await waitFor(() => app.client.status === 'connected', { message: 'connected' });
    const log = JSON.stringify(ud.callsOf('logMessage').map((c) => c.args));
    assert.match(log, new RegExp(`field: ${field}, url: set, token: set`));
  });
}

test('global settings configure and connect the HA client', async () => {
  const { ud, server, app } = await setup();
  ud.emit('didReceiveGlobalSettings', { settings: { haUrl: server.url, haToken: 'valid-token' } });
  await waitFor(() => app.client.status === 'connected', { message: 'connected' });
  assert.equal(app.store.all().length, 15);
});

test('onAdd/onClear create and dispose action instances through the registry', async () => {
  const created = [];
  const disposed = [];
  const actionTypes = {
    probe: (ctx) => {
      created.push(ctx);
      return { dispose: () => disposed.push(ctx.context) };
    },
  };
  const { ud, app } = await setup({ actionTypes });
  const context = ud.emitAction('add', 'probe', { key: '1_0', param: { entityId: 'switch.coffee' } });
  assert.equal(created.length, 1);
  assert.equal(created[0].context, context);
  assert.deepEqual(created[0].settings, { entityId: 'switch.coffee' });
  assert.equal(app.registry.size, 1);
  ud.emitClear([{ action: 'probe', key: '1_0' }]);
  assert.deepEqual(disposed, [context]);
  assert.equal(app.registry.size, 0);
});

test('settings updates reach the instance via paramfromapp / paramfromplugin / didReceiveSettings', async () => {
  const updates = [];
  const actionTypes = { probe: () => ({ onSettings: (s) => updates.push(s) }) };
  const { ud } = await setup({ actionTypes });
  ud.emitAction('add', 'probe', { param: {} });
  ud.emitAction('paramfromapp', 'probe', { param: { a: 1 } });
  ud.emitAction('paramfromplugin', 'probe', { param: { a: 2 } });
  ud.emitAction('didReceiveSettings', 'probe', { settings: { a: 3 } });
  assert.deepEqual(updates, [{ a: 1 }, { a: 2 }, { a: 3 }]);
});

test('events are routed to the matching instance only', async () => {
  const hits = [];
  const actionTypes = {
    probe: ({ context }) => ({ onKeyDown: () => hits.push(context) }),
  };
  const { ud } = await setup({ actionTypes });
  const a = ud.emitAction('add', 'probe', { key: '0_0', param: {} });
  ud.emitAction('add', 'probe', { key: '0_1', param: {} });
  ud.emitAction('keydown', 'probe', { key: '0_0' });
  assert.deepEqual(hits, [a]);
});

test('an exception in one action is logged and does not affect other actions (Principle IV)', async () => {
  const ok = [];
  const actionTypes = {
    broken: () => ({
      onKeyDown: () => {
        throw new Error('boom');
      },
    }),
    probe: ({ context }) => ({ onKeyDown: () => ok.push(context) }),
  };
  const { ud } = await setup({ actionTypes });
  ud.emitAction('add', 'broken', { key: '0_0', param: {} });
  const good = ud.emitAction('add', 'probe', { key: '0_1', param: {} });
  assert.doesNotThrow(() => ud.emitAction('keydown', 'broken', { key: '0_0' }));
  ud.emitAction('keydown', 'probe', { key: '0_1' });
  assert.deepEqual(ok, [good]);
  const errors = ud.callsOf('logMessage').filter((c) => c.args[1] === 'error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].args[0], /boom/);
});

test('logMessage at info/warn/error contains no entity IDs, states or token (Principle V)', async () => {
  const actionTypes = { probe: () => ({}) };
  const { ud, server, app } = await setup({ actionTypes });
  ud.emit('didReceiveGlobalSettings', { settings: { haUrl: server.url, haToken: 'valid-token' } });
  await waitFor(() => app.client.status === 'connected');
  ud.emitAction('add', 'probe', { param: { entityId: 'switch.coffee' } });
  server.emitStateChanged('switch.coffee', { entity_id: 'switch.coffee', state: 'on', attributes: {} });
  await server.restart();
  const text = ud
    .callsOf('logMessage')
    .filter((c) => c.args[1] !== 'debug')
    .map((c) => c.args[0])
    .join('\n');
  assert.doesNotMatch(text, /switch\.coffee|valid-token/);
});
