# Application access and first deployment

## Toolchain and CLI build

Use Node.js 22.12.0 or newer for this template's current Wrangler toolchain.
Check `node --version` before `npm install`. The xAPI CLI's own lower Node
minimum does not guarantee that the generated project's development tools run.

Use the same xAPI CLI build that initialized this project. Published-build
examples below use `npx xapi-to`; no global `xapi` command is required.
For an unreleased local checkout, replace `npx xapi-to` with
`node /absolute/path/to/xapi-cli/dist/index.js`. A local package version is not
proof that these template changes are already on npm. Do not regenerate this
project with an older release that lacks APP_TOKEN authentication.

## Application access

`GET /health` is public. `POST /chat` requires
`Authorization: Bearer <APP_TOKEN>` before any model request is sent.
Missing APP_TOKEN returns 503; a missing or incorrect authorization header
returns 401. MODEL_KEY is a separate, server-only model credential.
Never put your deployment XAPI_KEY or MODEL_KEY in a browser request.

New Agent/Chat projects default to a preview daily Worker budget of $0.25.
Model calls have their own charges against MODEL_KEY, outside that Worker budget.
Use a separate runtime Key with a spending limit configured in the xAPI Console;
this does not imply a restriction to AI-only services. Production has no default
daily limit. Choose a production budget before promotion.
Explicit `--preview-budget USD|none` overrides the new-project default.

Use the same verified CLI build that initialized this project. For a named
profile, set `DEPLOY_PROFILE` in your shell to the name used at init. Unset
`XAPI_KEY` and `XAPI_API_KEY` first. Run `npx xapi-to profile show --profile "$DEPLOY_PROFILE"`
and verify the name, source and fingerprint before deploying. Keep the
selector in every command, including Secret setup. Never save the key or
your local profile name in this project. For intentional single-key use
only, omit `--profile "$DEPLOY_PROFILE"` after verifying `npx xapi-to config show`.

Standalone Action examples from `get --code` or `call --code` need a private
`XAPI_KEY` in a separate process with `XAPI_PROFILE` unset. Keep deployment
credentials out of Worker source and public variables. A profile-bound example
checks the key fingerprint before sending a request. Regenerate it after rotation.

Use separate project copies for parallel builds. If a Worker build is busy,
wait and rerun the plan with the same profile. Do not run external builds in
this directory at the same time. A read-only project root needs writable
build outputs and temporary storage for the shared lock.
Use the same CLI version across agents and leave the active build lock in place.

If another agent edits this project, review
xapi.worker.json before retrying a conflict. If creation returned a workerId, verify
it with the same profile and reconcile the project link. Do not create another Worker.

Load APP_TOKEN and MODEL_KEY into your secure environment without printing them,
then create/link the project once:

```bash
node --version
npm install
npx xapi-to workers create --profile "$DEPLOY_PROFILE" --config xapi.worker.json
# Use the returned Worker ID below.
npx xapi-to workers secrets set --profile "$DEPLOY_PROFILE" <worker-id> APP_TOKEN --env preview --from-env APP_TOKEN
npx xapi-to workers secrets set --profile "$DEPLOY_PROFILE" <worker-id> MODEL_KEY --env preview --from-env MODEL_KEY
npx xapi-to workers plan --profile "$DEPLOY_PROFILE" --env preview
npx xapi-to workers push --profile "$DEPLOY_PROFILE" --env preview
```

Check /health, then send a small message with APP_TOKEN to verify the business
route. For local Wrangler development, put the two runtime values in the
ignored .dev.vars file before running npm run dev. Preview and production Secrets
are separate; configure the intended production values before promotion.
