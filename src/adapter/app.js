// Wires the SDK ($UD) to the HA client, entity store and action instances (layer 3).
// createApp() takes all dependencies so it can run against a fake $UD in tests.
import { HAClient, defaultClock } from '../ha/client.js';
import { EntityStore } from '../domain/entity-store.js';
import { EntityControlRegistry } from '../domain/entity-control.js';
import { EditSessionBroker } from '../domain/edit-session.js';
import { createI18n } from '../domain/i18n.js';
import { createLogger, installConsoleRedaction } from './logger.js';
import { createPiBridge } from './pi-bridge.js';
import { IconData } from '../domain/icons/icon-data.js';
import { createIconLoader } from './icon-loader.js';

export const PLUGIN_UUID = 'com.ulanzi.ulanzistudio.hadeck';

const ACTION_EVENTS = {
  keydown: 'onKeyDown',
  keyup: 'onKeyUp',
  run: 'onRun',
  dialrotate: 'onDialRotate',
  dialdown: 'onDialDown',
  dialup: 'onDialUp',
};

/** @param {string | undefined} uuid */
function actionSuffix(uuid) {
  const prefix = `${PLUGIN_UUID}.`;
  return typeof uuid === 'string' && uuid.startsWith(prefix) ? uuid.slice(prefix.length) : null;
}

/**
 * @param {{
 *   ud: any,
 *   createSocket: (url: string) => any,
 *   clock?: typeof defaultClock,
 *   locales: Record<string, Record<string, string>>,
 *   language?: string,
 *   actionTypes?: Record<string, (ctx: { context: string, settings: object, app: any }) => any>,
 *   debug?: boolean,
 *   consoleTarget?: any,
 *   setup?: (app: any) => void,
 * }} options
 */
export function createApp({ ud, createSocket, clock = defaultClock, locales, language, actionTypes = {}, debug = false, consoleTarget = console, setup }) {
  const logger = createLogger({ sink: (message, level) => ud.logMessage(message, level), debug });
  const uninstallConsole = consoleTarget ? installConsoleRedaction(logger, consoleTarget) : () => {};

  ud.connect(PLUGIN_UUID);

  const i18n = createI18n({ locales, language: language ?? ud.language });
  const store = new EntityStore();
  const client = new HAClient({ createSocket, clock, logger });
  const piBridge = createPiBridge({ ud, logger });
  // Shared per-entity dial state: one throttle per entity, optimistic values (data-model §8).
  const controls = new EntityControlRegistry({
    clock,
    send: (call) => client.callService(call),
    onError: (err, call) =>
      logger.warn(`service call ${call.domain}.${call.service} failed (${err?.key ?? 'error'}${err?.haCode ? `: ${err.haCode}` : ''})`),
  });
  // Long-press edit mode: at most one session at a time (data-model §6).
  const editSession = new EditSessionBroker({ clock, getEntity: (id) => store.get(id) });
  // HA icon definitions for keys (feature 003); reloaded on every connection.
  const iconData = new IconData();
  const iconLoader = createIconLoader({ client, iconData, logger });
  // Edit-mode transitions with their reason (no entity IDs) help diagnose device reports.
  // With selected values (feature 004) only the position is logged, e.g. "(2/4)".
  editSession.onChange(({ session, reason }) => {
    if (!session) {
      logger.info(`edit mode ended (${reason})`);
      return;
    }
    const position = session.targets.length ? ` (${session.targetIndex + 1}/${session.targets.length})` : '';
    const what = { switched_value: 'switched value', switched_target: 'switched target' }[reason] ?? reason;
    logger.info(`edit mode ${what}${position}`);
  });
  /** @type {Map<string, { type: string, instance: any }>} */
  const registry = new Map();
  const statusListeners = new Set();
  /** Called on every key/dial input, before the event is dispatched (wakes the device display). */
  const inputListeners = new Set();

  const app = {
    ud,
    client,
    store,
    logger,
    piBridge,
    registry,
    controls,
    editSession,
    iconData,
    iconLoader,
    clock,
    createSocket,
    t: i18n.t,
    language: i18n.language,
    /** @type {{ haUrl?: string, haToken?: string }} */
    globalSettings: {},
    /** Applies new connection settings (from Studio or a PI save). */
    applyGlobalSettings(settings) {
      app.globalSettings = { haUrl: settings?.haUrl ?? '', haToken: settings?.haToken ?? '' };
      logger.setSecret(app.globalSettings.haToken);
      client.configure(app.globalSettings.haUrl, app.globalSettings.haToken);
    },
    /** @param {(status: string) => void} fn */
    onStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    /** @param {() => void} fn */
    onUserInput(fn) {
      inputListeners.add(fn);
      return () => inputListeners.delete(fn);
    },
    dispose() {
      clock.clearTimeout(globalSettingsTimer);
      for (const { instance } of registry.values()) safeCall(instance, 'dispose');
      registry.clear();
      client.dispose();
      uninstallConsole();
    },
  };

  function safeCall(instance, method, ...args) {
    const fn = instance?.[method];
    if (typeof fn !== 'function') return;
    try {
      const result = fn.apply(instance, args);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => logger.error(`action ${method} failed: ${err?.stack ?? err}`));
      }
    } catch (err) {
      logger.error(`action ${method} failed: ${err?.stack ?? err}`);
    }
  }

  function create(message, settings) {
    const type = actionSuffix(message.uuid);
    const factory = type ? actionTypes[type] : null;
    if (!factory) {
      logger.warn(`unknown action type: ${message.uuid}`);
      return null;
    }
    try {
      const instance = factory({ context: message.context, settings: settings ?? {}, app }) ?? {};
      registry.set(message.context, { type, instance });
      return instance;
    } catch (err) {
      logger.error(`creating action ${type} failed: ${err?.stack ?? err}`);
      return null;
    }
  }

  function updateSettings(message, settings) {
    const entry = registry.get(message.context);
    if (entry) safeCall(entry.instance, 'onSettings', settings ?? {});
    else create(message, settings);
  }

  // --- Studio events ---------------------------------------------------------------------

  // Global settings do not come back on every platform: on a Windows report, Studio did not
  // answer the main service's request within 5 s. Steps while nothing has arrived:
  //   0 s  request as the main service
  //   5 s  request again as the main service
  //  10 s  request with the context of an action (key/actionid set, like a PI request); if no
  //       action has been added yet, this happens on the first `add`.
  // Logged as warnings because Ulanzi Studio only keeps warnings and errors; never the values.
  const GLOBAL_SETTINGS_RETRY_MS = 5000;
  let globalSettingsReceived = false;
  let globalSettingsTimer = null;
  let contextRequestDue = false;
  let contextRequestSent = false;
  /** @type {{ context: string, type: string | null } | null} */
  let firstAction = null;

  function requestGlobalSettingsViaAction() {
    if (globalSettingsReceived || !contextRequestDue || contextRequestSent || !firstAction) return;
    contextRequestSent = true;
    logger.warn(`still no global settings, requesting them via a ${firstAction.type ?? 'unknown'} action`);
    ud.getGlobalSettings(firstAction.context);
  }

  ud.onConnected(() => {
    logger.info('connected to Ulanzi Studio');
    ud.getGlobalSettings();
    clock.clearTimeout(globalSettingsTimer);
    globalSettingsTimer = clock.setTimeout(() => {
      globalSettingsTimer = null;
      if (globalSettingsReceived) return;
      logger.warn('no global settings from Ulanzi Studio yet, requesting again');
      ud.getGlobalSettings();
      globalSettingsTimer = clock.setTimeout(() => {
        globalSettingsTimer = null;
        contextRequestDue = true;
        requestGlobalSettingsViaAction();
      }, GLOBAL_SETTINGS_RETRY_MS);
    }, GLOBAL_SETTINGS_RETRY_MS);
  });
  ud.onDidReceiveGlobalSettings((message) => {
    // The SDK does not document the field; other Ulanzi plugins read `payload` or `param`.
    const field = ['settings', 'payload', 'param'].find((name) => message?.[name] && typeof message[name] === 'object') ?? 'none';
    const settings = field === 'none' ? {} : message[field];
    globalSettingsReceived = true;
    logger.warn(`global settings received (field: ${field}, url: ${settings?.haUrl ? 'set' : 'missing'}, token: ${settings?.haToken ? 'set' : 'missing'})`);
    app.applyGlobalSettings(settings);
  });

  ud.onAdd((message) => {
    if (!firstAction && message?.context) {
      firstAction = { context: message.context, type: actionSuffix(message.uuid) };
      requestGlobalSettingsViaAction();
    }
    if (registry.has(message.context)) updateSettings(message, message.param);
    else create(message, message.param);
  });
  ud.onParamFromApp((message) => updateSettings(message, message.param));
  ud.onParamFromPlugin((message) => updateSettings(message, message.param));
  ud.onDidReceiveSettings((message) => updateSettings(message, message.settings ?? message.param));
  ud.onClear((message) => {
    for (const item of message?.param ?? []) {
      const entry = registry.get(item.context);
      if (entry) safeCall(entry.instance, 'dispose');
      registry.delete(item.context);
      piBridge.forget(item.context);
    }
  });
  ud.onSetActive((message) => {
    const entry = registry.get(message.context);
    if (entry) safeCall(entry.instance, 'onSetActive', Boolean(message.active));
  });

  // The SDK registration method has the same name as the instance handler (e.g. onKeyDown).
  for (const method of Object.values(ACTION_EVENTS)) {
    ud[method]((message) => {
      for (const fn of [...inputListeners]) {
        try {
          fn();
        } catch (err) {
          logger.error(`input listener failed: ${err?.stack ?? err}`);
        }
      }
      const entry = registry.get(message.context);
      if (entry) safeCall(entry.instance, method, message);
    });
  }

  ud.onSendToPlugin((message) => piBridge.handle(message));

  // --- HA client events ------------------------------------------------------------------

  client.addEventListener('states_loaded', (e) => {
    store.load(e.detail.states);
    iconLoader.load();
    const bound = [...registry.values()].map(({ instance }) => instance?.entityId).filter((id) => typeof id === 'string' && id);
    iconLoader.ensurePlatformsFor(bound).catch(() => {});
  });
  client.addEventListener('state_changed', (e) => store.applyStateChanged(e.detail.entityId, e.detail.newState));
  // One toast per authentication failure (FR-005); re-armed once the connection works again
  // or new credentials are tried.
  let authToastShown = false;
  client.addEventListener('status', (e) => {
    const { status } = e.detail;
    // Nothing queued while offline is replayed after reconnect (edge case in spec).
    if (status !== 'connected') {
      controls.cancelPending();
      editSession.connectionLost();
      iconLoader.clear();
    }
    if (status === 'auth_failed' && !authToastShown) {
      authToastShown = true;
      ud.toast(i18n.t('error.auth'));
    } else if (status === 'connecting' || status === 'connected') {
      authToastShown = false;
    }
    for (const fn of statusListeners) {
      try {
        fn(status);
      } catch (err) {
        logger.error(`status listener failed: ${err?.stack ?? err}`);
      }
    }
    for (const { instance } of registry.values()) safeCall(instance, 'onConnectionStatus', status);
  });

  // Key actions re-render when HA icon data arrives or changes (feature 003, research R-09).
  const KEY_TYPES = new Set(['toggle', 'scene', 'sensor', 'service']);
  iconData.subscribe(() => {
    for (const { type, instance } of registry.values()) if (KEY_TYPES.has(type)) safeCall(instance, 'render');
  });

  setup?.(app);
  logger.info('HA Deck main service started');
  return app;
}
