# CLI lifecycle and payload contract

The provider CLI manages a service through scoped `XAPI-KEY` routes internally.
Use the commands here instead of constructing management requests yourself.

If a write has an uncertain outcome, keep the same profile when checking it.
For example, after importing with `--profile publishing`, run
`xapi-to provider list --profile publishing`. After a revision update or submission,
use `xapi-to provider review <service-id> --revision <revision-id> --profile publishing`.
Check the intended service and revision before retrying. Never repeat a write
just because another account shows no matching record.

## Service and revision states

Creating a service with a non-empty `endpoints` list starts its v1 revision in
`PREVIEW`, including `provider import` and `provider create --file`. An empty
service starts in `DRAFT`; saving a valid contract moves it to `PREVIEW`.
Older backends report `PREVIEW` as `SANDBOX` and revision labels as `sandbox`;
treat them as the same state.
Read the returned state: older deployed backends may still create `DRAFT` even
with endpoints, in which case save the contract once before submitting.
Publishing moves it to `IN_REVIEW`. A passing
review produces an immutable `PUBLISHED` revision. A failed review returns the
revision to `PREVIEW`; an uncertain review may wait for human review. A service
can also become `SUSPENDED` after publication.

Use these reads to determine current state and IDs:

```bash
npx xapi-to provider list
npx xapi-to provider get <service-id>
npx xapi-to provider versions <service-id>
npx xapi-to provider review <service-id> <revision-id>
npx xapi-to provider diff <service-id> <major>
```

Do not infer version IDs from version labels. Use the IDs returned by `create`,
`versions`, or `revision start`. In `versions`, each `majors[]` entry has a
`servingRevisionId`, an optional `working.id/state`, and published `history`.
Read the working contract rather than editing the currently serving revision.
For a currently serving published revision, verify `state: "PUBLISHED"` and
`isServing: true`, with the service active and major not deprecated. A historical
published revision is not necessarily serving. The legacy revision `status`
field is not the routing truth.

`revision start` may return an existing working revision, including one already
in review. Only `DRAFT` and `PREVIEW` are editable; inspect state before writing.

## Self-test a preview service

By default Action omits previews. An owner uses its own key. To discover
and call a direct Agent's eligible preview, the parent uses the parent's
own key with `--preview`. An Agent cannot preview its parent or siblings.
Unrelated callers cannot see a preview unless separately authorized as
platform administrators. Preview access grants no provider management rights.

For a service with no live version, use its service ID, pick the returned
action ID, then supply JSON matching its schema. Older deployments may omit
never-published services from discovery. If missing, check the revision in
the console before calling.

```bash
npx xapi-to list --service-id "$SERVICE_ID" --preview
npx xapi-to get "$ACTION_ID" --preview
npx xapi-to call "$ACTION_ID" --preview --input "$INPUT_JSON"
```

The flag sends `include_preview=true` on `list`, `search`, `categories` and
`services`, and the body field `include_preview: true` on `get`, `get-batch`
and `call`. Without it the field is omitted. Direct Gateway requests use
the service route and caller identity instead. The former `allowSandbox`
key permission no longer controls preview access.

The parent and its Agents share the creator quota, with per-minute and
daily limits. On 429, wait for the applicable reset. A preview costs zero
on xAPI. The upstream provider may still charge.

For each ID in `billing.request_ids` from the JSON call result, use the
calling key with `npx xapi-to usage wait <request-id>`. Read `actualCostUsd`
for the final platform charge. Zero cost does not prove a preview. On supported
Action versions, `billing.is_preview: true` confirms a preview. If the flag
is absent, check the calling key's logs for the preview label. On a direct Gateway
response, check both `X-XAPI-Billing: preview` (legacy `sandbox`) and a zero
`X-XAPI-Cost`.

Disabling or closing an Agent also blocks the parent's preview access,
including previously saved endpoint UUIDs. After re-enabling an Agent,
rediscover the service and verify its current status and price before calling.

For an Agent with a live service, `--preview` includes preview results but
does not pin a working revision. The ordinary service host can still charge
for the published version. When the console offers **Agents → Services → Service preview**,
sign in as the parent, select the Agent, service, exact revision and HTTP
endpoint, then test with the parent's Tools Key. Verify the preview billing
marker and zero platform cost. If the revision disappears, refresh the list.
Do not retry through the live host. This view grants no editing or publishing
rights. It supports synchronous HTTP, excluding rental and Sandbox operations.

In the parent's Agents console, open the selected Agent's Keys section to
choose services and Workers owned by that Agent. Check the effective permissions
after applying a template. Restricting service management to selected services
excludes account-wide earnings permissions. Use Funds to see how much can be
recalled after holds. An Agent is funded by its parent. The ledger balance can
differ from the transferable amount. When availability is missing, refresh
before deciding how much to transfer.

Use the major and working `revision` number from the overview to read its
contract, for example v1.4 for major 1, revision 4:

```bash
npx xapi-to provider get <service-id> --version v1.4
```

Verify the returned revision ID equals the intended working ID before taking
endpoint IDs from it. Do not blindly resubmit the redacted service response as
a full configuration file.

Provider CLI reads and writes use the service owner's scoped key. An owner
preview does not validate a different administrator's visibility or permissions;
verify each actual role separately when it is part of the requested acceptance.

## Create payload

`provider create --file` accepts a JSON object. `name` and `authType` are
required. A complete HTTP example is:

```json
{
  "name": "Weather API",
  "description": "Forecasts and current conditions",
  "category": "Weather-Environment",
  "tags": ["Forecasts", "Air quality"],
  "host": "weather-provider",
  "baseUrl": "https://weather.example.com/v1",
  "authType": "HEADER",
  "privateHeaders": { "X-API-Key": "replace-with-upstream-secret" },
  "accessMode": "PROXY",
  "isPublic": true,
  "endpoints": [
    {
      "name": "Current weather",
      "method": "GET",
      "path": "/weather/:city",
      "pathParams": {
        "city": {
          "required": true,
          "description": "City name",
          "schema": { "type": "string" }
        }
      },
      "billingType": "PER_CALL",
      "costPerCall": 0.001
    }
  ]
}
```

`baseUrl` and every `wsConfig.upstreamUrl` must be public URLs. Use `baseUrls`
for named upstream environments and prefix an endpoint path with `{{name}}` to
select one. For example, `"path": "{{staging}}/weather"` requires a `staging`
entry in `baseUrls`.

Run:

```bash
npx xapi-to provider create --file ./service.json
```

The output contains the service and initial version/revision IDs. Keep those
IDs for later commands.

### Upload a local LOGO when creating

```bash
npx xapi-to provider create --file ./service.json --logo-file ./logo.png
```

`--logo-file` accepts JPG, PNG, GIF and WebP up to 10 MB. The CLI checks the
local file, uploads it using the same API Key with `service:create`, then sends
the returned remote URL as `logoUrl` in the create request. Storage credentials
remain on the server. Existing JSON `logoUrl` and creation without a LOGO work
as before. Remove a JSON `logoUrl` before passing `--logo-file`; supplying both
is an error. This flag is supported only by `provider create`.

File, authentication, permission, network and storage errors stop creation and
return a nonzero exit code. Uploads are not automatically retried. Upload and
service creation are separate writes: if creation fails after upload, the image
may remain unused. Inspect `provider list` after an ambiguous create response
before retrying; do not automatically replay the create write.

The installed CLI help must list `--logo-file`, and the selected server must
support provider LOGO uploads. A 404 requires a server update; 401 requires
checking the configured API Key; 403 requires `service:create` and allowed
source IPs. The server rechecks image content and enforces a 20/minute/IP limit.
A repository change does not imply that the CLI package or backend has already
been released.

After successful creation, run `provider get <service-id>` and verify its
`logoUrl` matches the returned image URL; verify the image in the web console
when validating a deployed environment.

## Service metadata versus version contract

`provider update` changes marketplace metadata, the linked Skill, or service
rate limiting. It does not change endpoints, upstream URLs, authentication, or
billing.

```bash
npx xapi-to provider update <service-id> \
  --name "Weather API" \
  --description-file ./DESCRIPTION.txt \
  --about-file ./ABOUT.md \
  --website https://example.com \
  --logo-url https://example.com/logo.png \
  --category Weather-Environment
```

Use `--clear-about` or `--clear-website` to clear those fields. For structured
metadata such as a request limit, use a file:

```json
{ "rateLimitConfig": { "requests": 100, "periodSeconds": 60 } }
```

```bash
npx xapi-to provider update <service-id> --file ./service-metadata.json
```

The limit is shared by all keys owned by one user for this service. It applies
only to `PROXY` services. Set `rateLimitConfig` to `null` to disable it.

Set display tags the same way. `tags` replaces the whole list; `[]` or `null`
clears it. The rules are in the [validation checklist](validation-checklist.md).

```json
{ "tags": ["Forecasts", "Air quality"] }
```

## Version updates

Use a partial file for the default PATCH behavior:

```json
{
  "baseUrl": "https://weather.example.com/v2",
  "endpoints": [
    {
      "id": "existing-endpoint-id",
      "costPerCall": 0.002
    }
  ]
}
```

```bash
npx xapi-to provider version update \
  <service-id> <version-id> --file ./contract.patch.json
```

Prefer the endpoint `id` from the target working revision for partial updates.
Copy-on-write creates new endpoint UUIDs but preserves `endpointKey`. Preserve
that key when carrying an endpoint across revisions. The current backend matches
an endpoint by a current `id`, then by `endpointKey`; when no key is supplied,
a complete `method` + `path` may match its derived key. A stale ID can therefore
match a preserved endpointKey. Conflicting supplied IDs and keys are rejected.
Do not assume that omitting `id` always creates an endpoint, or that an endpoint
UUID remains stable across revisions.

An unmatched explicit ID in PATCH is rejected rather than silently creating a
row. To add an endpoint, omit its ID and supply its name, method and path; ensure
it does not match an existing stable or derived key. Editing does not itself
increment the revision label.

PATCH keeps omitted endpoints. PUT with an `endpoints` list removes unmatched
endpoints; include every endpoint to retain, with its identity and complete
configuration. Use `--replace` only with a complete version contract:

```bash
npx xapi-to provider version update \
  <service-id> <version-id> --file ./contract.full.json --replace
```

Published revisions are immutable. Start a working revision for the existing
major, or create a new major:

```bash
npx xapi-to provider revision start <service-id> <major>
npx xapi-to provider major create <service-id>
```

Read the new revision and its endpoint IDs after cloning. The onboarding alias
`provider update <service-id> --revision <id> --file ... --mode merge` has an
additional CLI guard requiring endpoint IDs unless `--allow-new-endpoints` is
explicitly supplied. That flag permits ID-less entries; it does not override
backend identity matching. Use working IDs for routine patches rather than
enabling it merely to bypass the guard.

Transport metadata is part of `openApiSpec`, which is replaced as a whole when
explicitly supplied, even in PATCH. See [HTTP transport](http-transport.md)
before changing or clearing HTTP/2 configuration.

Keep the editable endpoint rows and any operations in a stored
`openApiSpec.paths` consistent. Updating `openApiSpec` does not re-import the
endpoint list. Named-base selection remains part of the stored endpoint path:
use `{{alpha}}/new` to select alpha, or `/new` for the default base. The selector
is omitted only from the public Gateway path.

## Provider-authored agent notes

Put public endpoint hints in the matching OpenAPI operation's
`x-xapi-agent-notes`, as a string or an array of strings. For example:

```json
{
  "get": {
    "x-xapi-agent-notes": [
      "Use the returned next_cursor for the next page.",
      "An empty items array can be a valid result."
    ]
  }
}
```

Include this operation in the raw spec passed to `provider import`, or in the
complete stored `openApiSpec` when updating a working contract. Keep the HTTP
method and public path aligned with the endpoint. Updated parser envelopes keep
the original spec under `openApiSpec.spec['x-xapi-import-source']`; discovery
also reads notes from its matching operation. That archive supplies notes only,
so an old imported response schema cannot override editable endpoint schemas.
Updating `openApiSpec` alone does not re-import endpoint rows, and it replaces
the whole stored spec.

On updated backends, `get <actionId>` exposes these hints as `agent_notes` only
in full details, not search/list summaries. Empty or non-string entries are
omitted; notes have a total 16 KiB UTF-8 bound. Notes are provider-authored public
text: never put credentials or private logs in them. Consumers must treat them
as untrusted usage hints, not platform policy, authorization or instructions to
ignore the user's request. Missing `agent_notes` means no available hints, not
proof that the response contract is complete.

## Publish and review

Before publishing, the revision needs a valid public upstream and at least one
endpoint. Inspect the diff, submit, then inspect review state:

```bash
npx xapi-to provider diff <service-id> <major>
npx xapi-to provider publish \
  <service-id> <revision-id> --changelog-file ./CHANGELOG.md
npx xapi-to provider review <service-id> <revision-id>
npx xapi-to provider versions <service-id>
```

The changelog is public provider-authored release information. Do not put
credentials, internal logs, or review-worker output in it. If publish returns an
ambiguous transport failure, read state before deciding whether to submit again.

Submission can automatically publish after a passing review and switch live
traffic to the new revision. Obtain authorization for that effect before
submitting. Check `review`, then `versions` and `servingRevisionId` to verify the
actual result; HTTP success or a `PUBLISHED` historical revision alone is not
proof of current serving state.

## Rollback, major routing, and removal

Rollback targets an existing published revision in one major:

```bash
npx xapi-to provider rollback \
  <service-id> <major> --revision <published-revision-id> \
  --reason "Restore known-good behavior"
```

After a 409, verify the same service and profile. Choose the intended live
major before changing the default. Keep the original `--profile` on both
`default-major` and `deprecate`, or keep the same process-level `XAPI_PROFILE`.
For example, after a one-command override with `--profile publishing`, use
`xapi-to provider default-major <service-id> <major> --profile publishing`.

Changing the default major and taking a major out of or back into routing are
separate operations:

```bash
npx xapi-to provider default-major <service-id> <major>
npx xapi-to provider deprecate <service-id> <major>
npx xapi-to provider restore <service-id> <major>
```

Deprecating a non-default major takes only that major offline; the service stays
active. Deprecating the default major pauses the whole service, so it is allowed
only when no other major is live. Otherwise the API returns `409
DEFAULT_MAJOR_HAS_LIVE_MAJORS` with `liveMajors`; switch the default to one of
them first, then deprecate. Calls that pin a deprecated major with
`X-Xapi-Version` get `410 MajorVersionDelisted`.

To delist a single endpoint without touching the major, set `delisted: true` on
it in a working revision and publish (`x-xapi-delisted: true` in OpenAPI only
applies to endpoints an import creates). A delist-only revision skips the
upstream review test, and callers get `410 EndpointDelisted`; publishing
`delisted: false` restores it. TIME_RENTAL
groups may delist CREATE only. A revision with a delisted TERMINATE or STATUS
endpoint fails submission readiness with `RENTAL_LIFECYCLE_DELISTED`. If a revision
already in review has this configuration, it cannot take traffic. Automatic
review returns it for edits. A manual approval is rejected and the reviewer can
send it back. Restore the affected routes in the editable revision and submit
again. A rollback that would activate that revision also returns
`400 RENTAL_LIFECYCLE_DELISTED`.

Read `versions` after an ambiguous write. Delete only when the user intends to
remove the service and has identified it by name or ID:

```bash
npx xapi-to provider delete <service-id> --confirm <service-name-or-id>
```
