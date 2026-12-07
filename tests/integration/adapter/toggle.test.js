import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../support/app-harness.js';
import { rawState } from '../../support/fixtures/index.js';
import { waitFor, settle } from '../../support/wait.js';
import { mdiLightbulb, mdiToggleSwitchVariant, mdiToggleSwitchVariantOff } from '@mdi/js';

// Feature 003: toggle keys show the HA icon by default; on/off is visible through the icon.
const isOn = (svg) => svg.includes(`d="${mdiToggleSwitchVariant}"`);
const isOff = (svg) => svg.includes(`d="${mdiToggleSwitchVariantOff}"`);

let h;
afterEach(async () => {
  await h?.close();
  h = null;
});

/** Decodes the last icon sent for a context. */
function lastIcon(ud, context) {
  const call = ud.lastCall('setBaseDataIcon', context);
  return call ? Buffer.from(call.args[1], 'base64').toString('utf8') : '';
}

function addToggle(entityId, key = '0_0', extra = {}) {
  return h.ud.emitAction('add', 'toggle', { key, param: { entityId, ...extra } });
}

function press(context, { key = '0_0' } = {}) {
  h.ud.emitAction('keydown', 'toggle', { key });
  h.ud.emitAction('keyup', 'toggle', { key });
  return context;
}

test('onAdd renders the current state of the entity', async () => {
  h = await createHarness();
  const ctx = addToggle('light.living_room');
  const svg = lastIcon(h.ud, ctx);
  assert.ok(svg.includes(`d="${mdiLightbulb}"`), 'HA light icon (feature 003)');
  assert.match(svg, />Living Room</);
  assert.match(svg, />40%</);
  assert.equal(h.ud.lastCall('setBaseDataIcon', ctx).args[2], '');
});

test('a short press sends <domain>.toggle; onRun is ignored (no double toggle)', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  press(ctx);
  h.ud.emitAction('run', 'toggle', {});
  await waitFor(() => h.server.messages('call_service').length >= 1);
  await settle(30);
  const calls = h.server.messages('call_service');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].domain, 'switch');
  assert.equal(calls[0].service, 'toggle');
  assert.deepEqual(calls[0].target, { entity_id: 'switch.coffee' });
});

test('a switch with longPress: edit falls back to toggling (Story 4 scenario 5)', async () => {
  h = await createHarness();
  addToggle('switch.coffee', '0_0', { longPress: 'edit' });
  h.ud.emitAction('keydown', 'toggle', {});
  h.clock.tick(500);
  h.ud.emitAction('keyup', 'toggle', {});
  await waitFor(() => h.server.messages('call_service').length === 1);
});

test('state_changed re-renders the key', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  assert.ok(isOff(lastIcon(h.ud, ctx)));
  h.server.emitStateChanged('switch.coffee', { ...rawState('switch.coffee'), state: 'on' });
  await waitFor(() => isOn(lastIcon(h.ud, ctx)), { message: 'icon shows On' });
});

test('a failed call shows an alert and logs a warning without entity ids (FR-040)', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  h.server.failNextCall('service_validation_error', 'nope');
  press(ctx);
  await waitFor(() => h.ud.callsOf('showAlert', ctx).length === 1, { message: 'alert' });
  const warns = h.ud.callsOf('logMessage').filter((c) => c.args[1] === 'warn' && !String(c.args[0]).includes('global settings received'));
  assert.equal(warns.length, 1);
  assert.doesNotMatch(warns[0].args[0], /switch\.coffee/);
});

test('pressing while disconnected or with a missing entity shows an alert and sends nothing', async () => {
  h = await createHarness();
  const missing = addToggle('light.deleted', '0_1');
  press(missing, { key: '0_1' });
  assert.equal(h.ud.callsOf('showAlert', missing).length, 1);
  const ctx = addToggle('switch.coffee');
  await h.server.stop();
  await waitFor(() => h.app.client.status === 'reconnecting');
  press(ctx);
  assert.equal(h.ud.callsOf('showAlert', ctx).length, 1);
  assert.equal(h.server.messages('call_service').length, 0);
});

test('two keys bound to the same entity both update', async () => {
  h = await createHarness();
  const a = addToggle('switch.coffee', '0_0');
  const b = addToggle('switch.coffee', '0_1');
  h.server.emitStateChanged('switch.coffee', { ...rawState('switch.coffee'), state: 'on' });
  await waitFor(() => isOn(lastIcon(h.ud, a)) && isOn(lastIcon(h.ud, b)), { message: 'both keys on' });
});

test('keys render the disconnected style while HA is unreachable and recover afterwards', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  await h.server.restart();
  await waitFor(() => />Offline</.test(lastIcon(h.ud, ctx)), { message: 'offline icon' });
  h.clock.tick(1_000);
  await waitFor(() => isOff(lastIcon(h.ud, ctx)) && !/>Offline</.test(lastIcon(h.ud, ctx)), { message: 'recovered icon' });
});

test('changed settings rebind the key to another entity', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  h.ud.emitAction('paramfromplugin', 'toggle', { param: { entityId: 'light.living_room', label: 'Sofa' } });
  assert.match(lastIcon(h.ud, ctx), />Sofa</);
  h.server.emitStateChanged('switch.coffee', { ...rawState('switch.coffee'), state: 'on' });
  await settle(30);
  assert.match(lastIcon(h.ud, ctx), />Sofa</, 'old entity no longer drives this key');
});

test('identical renders are not re-sent, but setActive(true) forces a render', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  const count = () => h.ud.callsOf('setBaseDataIcon', ctx).length;
  const before = count();
  h.server.emitStateChanged('light.desk', rawState('light.desk'));
  h.ud.emitAction('setactive', 'toggle', { active: false });
  await settle(30);
  assert.equal(count(), before);
  h.ud.emitAction('setactive', 'toggle', { active: true });
  assert.equal(count(), before + 1);
});

const longPress = (key = '0_0', ms = 500) => {
  h.ud.emitAction('keydown', 'toggle', { key });
  h.clock.tick(ms);
  h.ud.emitAction('keyup', 'toggle', { key });
};

test('longPress: disabled → a long press acts as a short press (FR-037)', async () => {
  h = await createHarness();
  addToggle('light.living_room', '0_0', { longPress: 'disabled' });
  longPress();
  await waitFor(() => h.server.messages('call_service').length === 1);
  assert.equal(h.server.messages('call_service')[0].service, 'toggle');
});

test('longPress: entity → toggles longPressEntityId instead of the key entity', async () => {
  h = await createHarness();
  addToggle('light.living_room', '0_0', { longPress: 'entity', longPressEntityId: 'switch.coffee' });
  longPress();
  await waitFor(() => h.server.messages('call_service').length === 1);
  const call = h.server.messages('call_service')[0];
  assert.equal(`${call.domain}.${call.service}`, 'switch.toggle');
  assert.deepEqual(call.target, { entity_id: 'switch.coffee' });
});

test('longPress: service → calls longPressService (object or flat form fields)', async () => {
  h = await createHarness();
  addToggle('light.living_room', '0_0', {
    longPress: 'service',
    longPressService: { domain: 'scene', service: 'turn_on', target: { entity_id: 'scene.evening' }, data: {} },
  });
  addToggle('light.living_room', '0_1', {
    longPress: 'service',
    longPressDomain: 'light',
    longPressServiceName: 'turn_on',
    longPressTarget: 'light.desk',
    longPressData: '{"brightness_pct": 100}',
  });
  longPress('0_0');
  longPress('0_1');
  await waitFor(() => h.server.messages('call_service').length === 2);
  const [a, b] = h.server.messages('call_service');
  assert.deepEqual([a.domain, a.service, a.target], ['scene', 'turn_on', { entity_id: 'scene.evening' }]);
  assert.deepEqual([b.domain, b.service, b.target, b.service_data], ['light', 'turn_on', { entity_id: 'light.desk' }, { brightness_pct: 100 }]);
});

test('an invalid long-press service shows an alert and sends nothing', async () => {
  h = await createHarness();
  const ctx = addToggle('light.living_room', '0_0', { longPress: 'service', longPressDomain: 'light', longPressServiceName: 'turn_on', longPressData: '{oops' });
  longPress();
  assert.equal(h.ud.callsOf('showAlert', ctx).length, 1);
  await settle(30);
  assert.equal(h.server.messages('call_service').length, 0);
});

test('a custom longPressMs is respected', async () => {
  h = await createHarness();
  addToggle('light.living_room', '0_0', { longPress: 'disabled', longPressMs: 1200 });
  h.ud.emitAction('keydown', 'toggle', {});
  h.clock.tick(1000);
  h.ud.emitAction('keyup', 'toggle', {});
  await waitFor(() => h.server.messages('call_service').length === 1, { message: 'short press at 1000 ms' });
  assert.equal(h.ud.callsOf('toast').length, 0);
});

// --- Feature 003, US2: icon settings apply immediately (T035) -----------------------------------

import { mdiCoffeeMaker } from '@mdi/js';

test('icon override, colours and show icon apply on a settings change without reconnect', async () => {
  h = await createHarness();
  const ctx = addToggle('switch.coffee');
  const connects = h.server.messages('auth').length;
  h.ud.emitAction('didReceiveSettings', 'toggle', { settings: { entityId: 'switch.coffee', icon: 'mdi:coffee-maker', offColor: '#00ff00' } });
  let svg = lastIcon(h.ud, ctx);
  assert.ok(svg.includes(`d="${mdiCoffeeMaker}"`), 'override icon');
  assert.match(svg, /fill="#00ff00"/);
  h.ud.emitAction('didReceiveSettings', 'toggle', { settings: { entityId: 'switch.coffee', offText: 'AUS', showIcon: false } });
  svg = lastIcon(h.ud, ctx);
  assert.doesNotMatch(svg, /<path/);
  assert.match(svg, />AUS</);
  assert.equal(h.server.messages('auth').length, connects, 'no reconnect');
});
