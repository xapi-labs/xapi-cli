---
name: xapi-provider
description: Register and operate xAPI provider services through the xapi-to CLI. Use when creating an HTTP, streaming, AI, or WebSocket service; configuring upstream authentication and billing; managing revisions, publishing, rollback, metrics, earnings, or a linked usage Skill. All xAPI management actions use CLI commands with a scoped XAPI key.
---

# xAPI Provider CLI

Use the xAPI CLI for every management action. For profiles, use the same
verified executable in place of `npx xapi-to` throughout the examples.
Do not call xAPI management HTTP endpoints directly. Pass service contracts
and upstream credentials in JSON files with `--file` to keep secrets and
large payloads out of shell history.

## Start here

Check the installed CLI before building a payload.

```bash
npx xapi-to provider --help
npx xapi-to skill --help
```

Create a Developer key in the xAPI Console and select the self-owned services
it can manage. Check visible services with `npx xapi-to provider list --format table`
using the intended profile. Never switch profiles to retry a denied request.

### Local key profiles

Check `xapi-to profile --help` and use the same executable throughout. Older versions can ignore profile selectors. Set `XAPI_PROFILE=publishing` per agent or override it for one command with `--profile publishing`. Unset `XAPI_KEY` and `XAPI_API_KEY` first. Either conflicts with both selectors. Never change the shared default to switch concurrent agents.

- `xapi-to profile add publishing` saves an existing key locally without changing the default. Use the hidden prompt or pipe one key on stdin. Never put a key in arguments or chat.
- `xapi-to profile list` shows names, fingerprints and the saved default. `xapi-to profile show` shows the effective selection. With a one-command override, check `xapi-to profile show --profile publishing`. Before acting, verify the name, source and expected fingerprint. Stop on error or mismatch.
- `xapi-to profile add publishing --replace` updates an existing profile and clears its cached session. Verify the new fingerprint before resuming.
- `xapi-to profile default` reads the shared default. `xapi-to profile default publishing` sets it. `xapi-to profile default --clear` clears only that setting. Explicit selections and environment variables still apply.
- `xapi-to profile remove publishing` deletes the local key and cache without revoking the remote key. Change or clear the saved default first if it names this profile.

Use the exact `--profile` spelling for each command in a multi-step workflow.
If a selector is rejected, correct the spelling and verify the selection
again before publishing. Never retry by dropping the selector.
If a write has an uncertain outcome, keep the same profile when checking it.
For example, after importing with `--profile publishing`, run
`xapi-to provider list --profile publishing`. After a revision update or submission,
use `xapi-to provider review <service-id> --revision <revision-id> --profile publishing`.
Check the intended service and revision before retrying. Never repeat a write
just because another account shows no matching record.

On a 401, run the suggested `config show` command with the original profile
and verify its fingerprint before considering rotation.

### Single-key setup

Never search the filesystem for a credential or reuse a key found in a fixture.
If no key or profile is configured, ask the user to configure one without
echoing it. Use this file-based setup only when no profile is selected.

```bash
read -rsp 'xAPI key: ' XAPI_KEY_INPUT
printf '\n'
printf '%s\n' "$XAPI_KEY_INPUT" | npx xapi-to config set apiKey=-
unset XAPI_KEY_INPUT
```

If the configuration changed, is busy or is read-only, stop and verify
`xapi-to config show` before retrying. Different homes can share the same
configuration file. Keep managed links and active locks intact.

Treat upstream values in `privateHeaders` the same way: receive them from the
user, store them only in the requested contract file, and never print them in a
summary. If the server reports `API_KEY_SCOPE_MISSING`, stop and report the
`requiredPermission` when present. In the Console, `service:publish` is
**Submit API services for review**. For a generic 403, check permissions,
service ownership and range, and the source IP. For a 404, check the resource ID
and its availability to the active key. Do not try unrelated keys.

## Choose the workflow

- New service or contract shape: read
  [lifecycle management](reference/lifecycle-management.md), then start from a
  file in [`templates/`](templates/).
- Upstream authentication: read [authentication](reference/auth-types.md).
- Use xAPI user identity to enforce resource ownership or audit which API key
  called. Configure the working revision with `provider version update
  <service-id> <working-version-id> --forward-caller-identity on`. Follow the
  [caller identity setup](reference/auth-types.md#forward-xapi-caller-identifiers)
  for the upstream credential, the two request headers, and verification.
- Fixed, token, resource, or zero-price billing: read
  [billing](reference/billing-modes.md) and
  [free access](reference/free-api-access.md).
- AI models, typed Decisions, token accounting or upstream-cost billing: read
  [AI services](reference/ai-spec-and-models.md).
- HTTP/2 upstreams or transport metadata in OpenAPI contracts: read
  [HTTP transport](reference/http-transport.md). CLI import/update already
  passes the configuration; no HTTP/2 CLI flag is needed.
- Tripo model generation, texture or conversion: read
  [Tripo asynchronous tasks](reference/tripo-async.md). Verify the target backend
  has the adapter and migration before registering a private draft.
- WebSocket endpoints: read
  [WebSocket endpoints](reference/websocket-endpoints.md).
- OAuth user-context endpoints: read
  [OAuth user context](reference/oauth-user-context.md).
- Relay or aggregator onboarding: read
  [relay onboarding](reference/onboarding-openai-relay.md).
- Importing raw OpenAPI JSON/YAML: read the OpenAPI import section of the
  [validation checklist](reference/validation-checklist.md) for explicit missing
  price choices, including `--default-price 0` for intentionally free calls.
- Public endpoint hints for consuming agents: use operation-level
  `x-xapi-agent-notes`; see
  [lifecycle management](reference/lifecycle-management.md#provider-authored-agent-notes).
- Before any create or publish: apply the
  [validation checklist](reference/validation-checklist.md).

For a local service LOGO, use `provider create --file ./service.json --logo-file
./logo.png` after checking command help. Read the local LOGO section in
[lifecycle management](reference/lifecycle-management.md) for limits, scope,
conflict rules and upload failure handling.

## Standard lifecycle

Prepare `service.json`, then create and inspect the draft:

```bash
npx xapi-to provider create --file ./service.json
npx xapi-to provider list
npx xapi-to provider get <service-id>
npx xapi-to provider versions <service-id>
```

Use the returned version ID for contract changes. PATCH merges supplied fields;
`--replace` sends a full replacement. Preserve each endpoint's `endpointKey`
across working-revision clones and use the working endpoint ID for partial
patches; see the lifecycle reference for exact matching rules:

```bash
npx xapi-to provider version update \
  <service-id> <version-id> --file ./contract.patch.json
npx xapi-to provider diff <service-id> <major>
```

Submit only after inspecting the diff. Publishing can change live behavior and
the CLI deliberately does not retry an ambiguous write. A passing review can
automatically publish and switch the serving revision; submission is not a
dry run:

```bash
npx xapi-to provider publish \
  <service-id> <revision-id> --changelog-file ./CHANGELOG.md
npx xapi-to provider review <service-id> <revision-id>
npx xapi-to provider versions <service-id>
```

For a published major, create a working revision before editing it. Create a new
major only when the public contract needs a major-version boundary:

```bash
npx xapi-to provider revision start <service-id> <major>
npx xapi-to provider major create <service-id>
```

To delist one endpoint, set `delisted: true` on it in a working revision and
publish. `x-xapi-delisted: true` in OpenAPI only applies to endpoints an import
creates; re-importing keeps an existing endpoint's state, so use the patch below.
If delisting is the revision's only change, it skips the upstream review test;
other pending edits in the same working revision are still reviewed. Callers
then get `410 EndpointDelisted` (host calls and Actions), and the endpoint
leaves docs, Marketplace and Tools. Set it back to `false` and
publish to restore it; delete the endpoint instead only to remove it for good.
For TIME_RENTAL, delist only the CREATE endpoint: submission rejects a delisted
TERMINATE or STATUS endpoint because open rentals could no longer be stopped.
SANDBOX endpoints cannot be delisted one by one (submission returns
`SANDBOX_ENDPOINT_DELISTED`); remove a size from `sandboxConfig.offerings` instead.
With merge mode, the patch carries only the endpoint ID from the working
revision (`currentVersion.endpoints` after `provider get`):

```bash
echo '{"endpoints":[{"id":"ENDPOINT_ID","delisted":true}]}' > delist.json
npx xapi-to provider update <service-id> --revision <working-revision-id> --file delist.json
```

The old names `hidden` / `x-xapi-hidden` are rejected with HTTP 400; use
`delisted` / `x-xapi-delisted`.

## Marketplace content and usage Skill

Update service-card content separately from the version contract:

```bash
npx xapi-to provider update <service-id> \
  --description "Short marketplace summary" \
  --about-file ./ABOUT.md \
  --website https://example.com
```

Generate, submit, wait for, link, and fingerprint a service-specific usage
Skill entirely through the CLI:

```bash
npx xapi-to provider skill scaffold \
  <service-id> --output ./my-service/SKILL.md
npx xapi-to skill submit --dir ./my-service
npx xapi-to skill wait <submission-id> --timeout 10m
npx xapi-to provider skill link <service-id> <skill-id>
npx xapi-to provider skill fingerprint \
  <service-id> --skill-version-id <skill-version-id>
npx xapi-to provider skill context <service-id>
```

The scaffold command refuses to overwrite an existing file unless `--force` is
explicit. Check its public URL, HTTP method, body and media types against the
serving contract before submitting; generated text can require correction.
On updated backends, scaffolds include discovery/get commands and bounded input
schemas. Fill and validate input.json before executing a generated call; the
schema block is not a ready-to-send payload. Non-JSON and WebSocket endpoints
use their documented direct-proxy or WebSocket instructions. If get exposes
responseContract, distinguish supplied examples from a declared success schema;
older servers may omit this optional metadata.
Response schemas may preserve `$ref`; details and exports include the required
definitions. Multiple examples share their response schema rather than copying it.
Link only a Skill owned by the same provider. If `skill context`
reports contract drift, update and resubmit the Skill before recording a new
fingerprint. `drift: false` does not prove schemas, media types or transport
are unchanged; the current fingerprint tracks host, major and endpoint keys.
Use `provider skill unlink <service-id>` to remove the association.

## Observe, recover, and earn

```bash
npx xapi-to provider metrics --days 30
npx xapi-to provider metrics <service-id> --days 7
npx xapi-to usage wait <request-id> --timeout 1m
```

`provider events` is deprecated: the platform no longer records new agent
events, and previously recorded events are being removed. Use
`provider metrics` for service health and `usage wait` for a single call's
finalized result.

To see what happened to one service — review
submissions and outcomes, platform actions such as a pause or rollback, and its
creation, newest first — read its timeline:

```bash
npx xapi-to provider timeline <service-id> --limit 50
npx xapi-to provider timeline <service-id> \
  --before '<nextBefore>' --before-id '<nextBeforeId>'
```

Page with both `nextBefore` and `nextBeforeId` from the previous response,
unchanged: a review and its outcome can share one timestamp. Actors are reported
only as `provider`, `platform` or `system`.

After a 409, verify the same service and profile. Choose the intended live
major before changing the default. Keep the original `--profile` on both
`default-major` and `deprecate`, or keep the same process-level `XAPI_PROFILE`.
For example, after a one-command override with `--profile publishing`, use
`xapi-to provider default-major <service-id> <major> --profile publishing`.

Inspect the target before changing live routing.

```bash
npx xapi-to provider rollback \
  <service-id> <major> --revision <published-revision-id> \
  --reason-file ./ROLLBACK_REASON.md
npx xapi-to provider default-major <service-id> <major>
npx xapi-to provider deprecate <service-id> <major>
npx xapi-to provider restore <service-id> <major>
```

`deprecate` on the default major is refused with `409
DEFAULT_MAJOR_HAS_LIVE_MAJORS` while another major is live: run `default-major`
to a live major first. Deprecating the only live major pauses the whole service.
A deprecated major answers `410 MajorVersionDelisted` to `X-Xapi-Version` calls.

Do not automatically retry an ambiguous rollback response. Read `versions` and
`review` first. Deletion requires both `service:delete` and the explicit service
name or ID:

```bash
npx xapi-to provider delete <service-id> --confirm <service-name-or-id>
```

Provider earnings use the same configured key:

```bash
npx xapi-to earnings
npx xapi-to earnings list --status SETTLED
npx xapi-to earnings transfer 1 --idempotency-key <stable-operation-key>
```

Transfer is one-way. Confirm the amount and settled balance first. Retry only
with the same idempotency key and amount.

Before submitting, or after a `REVIEW_INTERRUPTED` notification, read
[submission readiness and review recovery](reference/submission-readiness-and-review-recovery.md).
The readiness HTTP route needs `service:read` plus ownership; it does not submit
or prove upstream health. Dedicated CLI readiness support is still pending.

## Scope map

| CLI operation | Required scope |
|---|---|
| `provider create` | `service:create` |
| `provider list/get/versions/review/diff/timeline`, `provider skill context/scaffold` | `service:read` |
| `provider update`, `provider version update`, Skill link/unlink/fingerprint | `service:update` |
| `provider major create`, `provider revision start` | `version:create` |
| `provider submit`, `provider publish` | `service:publish` |
| rollback/default-major/deprecate/restore | `service:rollback` |
| metrics/events | `observability:read` |
| `skill spec/status/wait` | `skill:read` |
| `skill submit` | `skill:submit` |
| earnings summary/list or transfer | `earnings:read` / `earnings:transfer` |
| `provider delete` | `service:delete` |

Scope and ownership are independent. A key with a scope cannot manage another
provider's service or Skill.

An owner can also limit a key to selected services. That key lists only those
services, gets `404 API service not found` for any other service, and adds each
service it creates to its own selection.

A missing permission returns `403` with `code: API_KEY_SCOPE_MISSING`,
`requiredPermission`, and `grantedBy` (the console permission groups that
include it). Report `requiredPermission` to the user. For an Agent subaccount,
the parent uses a full account login and opens **Agents → Keys** for that
Agent to change permissions, service selection, IP allowlist or spending
limit. For a standalone account, the owner manages its keys in the console.
Both require a full account login. An API key session cannot make these
changes. Parent preview access does not grant publishing rights. The console's
Developer template covers the operations above except rollback and deletion.
