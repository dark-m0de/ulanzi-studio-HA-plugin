# Contract: Property Inspector ⇄ Main Service Messages

The Property Inspector (PI) never connects to Home Assistant. It uses `$UD.sendToPlugin(payload)`
for requests. The main service replies with `$UD.sendToPropertyInspector(payload, context)`.
These messages are pass-through and are not stored by Ulanzi Studio.

Envelope (both directions):

```json
{ "v": 1, "type": "<message type>", "id": "<request id, echoed in reply>", "payload": { } }
```

Unknown `type`s are ignored. Every request gets exactly one reply with the same `id`,
containing either `payload` or `error: { "key": "<message key>" }`.

## Requests (PI → main service)

| `type` | `payload` | Reply `payload` |
|---|---|---|
| `connection.test` | `{ "haUrl": string, "haToken": string \| null }`. `null` means "use the stored token" | `{ "ok": true, "entityCount": number, "haVersion": string }` or `error.key ∈ error.unreachable \| error.auth \| error.timeout \| error.invalidUrl` |
| `connection.save` | `{ "haUrl": string, "haToken": string \| null }`. `null` keeps the stored token | `{ "saved": true, "confirmed": bool }` or `error.key ∈ error.invalidUrl \| error.auth` (no token stored and none given). The main service stores the credentials with `setGlobalSettings`, reconnects and reads them back; `confirmed` is true only if Studio returns exactly the saved values within 2 s. |
| `connection.status` | `{}` | `{ "status": "unconfigured\|connecting\|connected\|reconnecting\|auth_failed", "hasToken": bool, "haUrl": string }`. While the main service is still loading the connection from Studio, `status` is `connecting`, not `unconfigured`. If the connection has not arrived yet, the request also asks Studio for it with the PI's context. |
| `entities.list` | `{ "domains": string[] \| null, "query": string \| null, "limit": number }` | `{ "entities": [{ "entityId", "friendlyName", "domain", "state" }] }`. Matches on entity ID and friendly name, case-insensitive (FR-013) |
| `entity.capabilities` | `{ "entityId": string }` | `{ "attributes": [{ "id", "unit", "min", "max", "defaultFine", "defaultCoarse" }], "longPressEligible": bool }` (FR-022) |

The test validates the URL and token on a temporary connection. After success the PI sends
`connection.save`. After `error.unreachable` or `error.timeout` the PI offers *Save anyway*
(HA may just be offline), which also sends `connection.save`; after `error.auth` or
`error.invalidUrl` it does not save. The PI never calls `setGlobalSettings` itself; the token
only travels PI → main service.

**Context on global-settings messages.** Ulanzi Studio on Windows ignores `getGlobalSettings` /
`setGlobalSettings` sent by the main service without `key`/`actionid` (the SDK leaves them empty
for the main service), but answers at once when the message carries an action's context (beta
tester log, 2026-12-07; the settings arrive in the `settings` field). Therefore:

- `connection.save` saves with the requesting PI's context, and additionally without one (the
  macOS path, kept until macOS is verified with the context save alone), then reads the
  connection back with the PI's context. With `confirmed: false` the PI shows a warning that the
  connection works until Studio restarts.
- At startup the main service requests the connection without a context on connect and with the
  context of the first added action as soon as Studio sends it; after 5 s it repeats both, after
  15 s it stops loading (status `unconfigured`).

The token is **never** included in any reply.

## Pushes (main service → PI, unsolicited)

| `type` | `payload` | When |
|---|---|---|
| `connection.changed` | same as the `connection.status` reply | the connection status changes while a PI is open |
| `entity.changed` | `{ "entityId", "state", "friendlyName" }` | the bound entity of the open PI changes (live preview) |

## PI behaviour rules

- The connection block (URL, token, test button, status) is shared by all PIs
  (`shared.js`). After saving, the token field shows a masked placeholder. A new value is
  sent only if the user edits the field.
- The form populates from `onAdd`/`onParamFromApp` and saves via `sendParamFromPlugin` on change
  (debounced 300 ms), as the common-html SDK recommends. The connection block is outside this
  form, so the token is never stored in per-action settings.
- The Dynamic Dial PI shows the hint "Use only one Dynamic Dial per device" (FR-032a).
- All visible strings use `data-localize` keys from `en.json`/`de_DE.json`.
