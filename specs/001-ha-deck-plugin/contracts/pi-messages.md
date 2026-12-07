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
| `connection.save` | `{ "haUrl": string, "haToken": string \| null }`. `null` keeps the stored token | `{ "saved": true, "haUrl": string }` (the normalised URL) or `error.key ∈ error.invalidUrl \| error.auth` (no token stored and none given). The main service stores the credentials with `setGlobalSettings` and reconnects. |
| `connection.status` | `{}` | `{ "status": "unconfigured\|connecting\|connected\|reconnecting\|auth_failed", "hasToken": bool, "haUrl": string }` |
| `entities.list` | `{ "domains": string[] \| null, "query": string \| null, "limit": number }` | `{ "entities": [{ "entityId", "friendlyName", "domain", "state" }] }`. Matches on entity ID and friendly name, case-insensitive (FR-013) |
| `entity.capabilities` | `{ "entityId": string }` | `{ "attributes": [{ "id", "unit", "min", "max", "defaultFine", "defaultCoarse" }], "longPressEligible": bool }` (FR-022) |

The test validates the URL and token on a temporary connection. After success the PI sends
`connection.save`. After `error.unreachable` or `error.timeout` the PI offers *Save anyway*
(HA may just be offline), which also sends `connection.save`; after `error.auth` or
`error.invalidUrl` it does not save. The main service saves and applies the credentials, so the
connection does not depend on Studio forwarding global settings. After a successful
`connection.save` with a newly entered token, the PI **also** calls `setGlobalSettings({ haUrl,
haToken })` with the returned `haUrl`: a user report showed that Ulanzi Studio on Windows does not
keep the connection, and the main service's save message carries no `key`/`actionid` while the
PI's always does. Without a new token the PI skips its own save, because it does not know the
stored token and a partial save would erase it. The token is **never** included in any reply.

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
