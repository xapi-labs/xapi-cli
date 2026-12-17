# Persistent Agent template

This template declares all managed resources in `xapi.worker.json`. During
the preview deployment, xAPI plans and provisions them, injects the
resulting bindings, uploads the artifact, and deploys it. Secrets are declared
by name only and must be set separately.

## Routes

- `GET /health` — public readiness check.
- `POST /setup` — initializes D1, KV, and R2 sample records.
- `POST /chat` — calls DeepSeek through `ai.xapi.to` and stores session state.
- `GET /state?session=demo` — reads Durable Object session state.
- `POST /queue` — submits asynchronous work to `TASK_QUEUE`.
- Native `queue(batch, env)` — verifies signed tasks and commits each D1 outcome before ack.
- `POST /queue-consume` — compatibility HTTP callback for previously deployed clients.
- `POST /workflow` — starts `AGENT_WORKFLOW`.
- `POST /workflow-step` — Workflow callback used by the managed runtime.
- `POST /cron` — schedule target; enqueue recurring work here.

Interactive routes require `Authorization: Bearer <APP_TOKEN>`. The generated
code authenticates Queue message bodies and Workflow callbacks with an HMAC envelope derived
from that token (the token itself is never placed in a message) and accepts
`/cron` only from xAPI's verified scheduler path.

## First deployment

Use the same verified CLI build that initialized this project. For a named
profile, set `DEPLOY_PROFILE` in your shell to the name used at init. Unset
`XAPI_KEY` and `XAPI_API_KEY` first. Run `xapi profile show --profile "$DEPLOY_PROFILE"`
and verify the name, source and fingerprint before deploying. Keep the
selector in every command, including Secret setup. Never save the key or
your local profile name in this project. For intentional single-key use
only, omit `--profile "$DEPLOY_PROFILE"` after verifying `xapi config show`.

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

```bash
npm install
xapi workers plan --profile "$DEPLOY_PROFILE" --env preview
xapi workers push --profile "$DEPLOY_PROFILE" --env preview
xapi workers secrets set --profile "$DEPLOY_PROFILE" <worker-id> APP_TOKEN --env preview --from-env APP_TOKEN
xapi workers secrets set --profile "$DEPLOY_PROFILE" <worker-id> MODEL_KEY --env preview --from-env MODEL_KEY
WORKER_URL=https://... APP_TOKEN=... npm run test:remote
```

Create a schedule after deployment:

```bash
xapi workers schedules create --profile "$DEPLOY_PROFILE" <worker-id> \
  --name heartbeat --cron "*/15 * * * *" --env preview --path /cron
```


## Queue acceptance

Run `/setup` before submitting work. Queue sends a signed payload to the native `queue()` handler; the platform does not route `message.body.path` to `fetch()`. The handler verifies the signature, uses the producer's stable `taskId` as D1's event key with `INSERT OR IGNORE`, and acknowledges only after that write succeeds. Invalid signatures and failed writes explicitly request retry. Repeated delivery cannot create another outcome for the same task.

The smoke script submits Queue and Workflow work; its `accepted` result is not proof of task completion. For Queue acceptance, inspect the D1 `agent_events` row with `id = taskId` and `kind = queue`, and correlate the delivery/invocation receipt. For an existing fetch-only Worker, export a native Queue handler and redeploy; changing the producer envelope alone does not make the platform call an HTTP route. No automatic replay or background repair of previously accepted messages is performed.
