# Managed Sandbox Compute Guide

Use xAPI Sandbox when a user or AI agent needs an isolated cloud computer for
code execution, file processing, CI reproduction, a temporary Web/API preview,
GPU work, or a resumable multi-step job. It is a billable lifecycle service,
not an ordinary per-call action, so cleanup and audit are part of task success.

## Contents

- [Product boundary](#product-boundary)
- [Choose the shortest safe lifecycle](#choose-the-shortest-safe-lifecycle)
- [Authentication and gateway selection](#authentication-and-gateway-selection)
- [Inspect offerings and quote first](#inspect-offerings-and-quote-first)
- [One-shot execution](#one-shot-execution)
- [Multi-step client lifecycle](#multi-step-client-lifecycle)
- [Files and artifacts](#files-and-artifacts)
- [Web preview and background processes](#web-preview-and-background-processes)
- [Suspend and resume](#suspend-and-resume)
- [GPU jobs](#gpu-jobs)
- [Parallel isolated instances](#parallel-isolated-instances)
- [OpenAI SandboxAgent integration example](#openai-sandboxagent-integration-example)
- [Audit, history, and billing](#audit-history-and-billing)
- [Run the real Playground recipe acceptance suite](#run-the-real-playground-recipe-acceptance-suite)
- [Failure and interruption recovery](#failure-and-interruption-recovery)
- [AI operating rules](#ai-operating-rules)

## Product boundary

xAPI is the Sandbox resource and capability provider. The CLI is a thin client
for discovery, quote, lifecycle, exec, files, ports, provider extensions,
history, audit, and billing. It does not implement prompts, model loops, memory,
multi-agent orchestration, job DAGs, queues, or human approval workflows.

Agent, CI, browser, and data examples in this guide are client-side recipes that
compose Sandbox primitives. They are not additional Gateway workflow APIs.
Provider-native features remain valid Sandbox extensions when the live Offering
declares their schemas, limits, state effects, and billing behavior.

## Choose the shortest safe lifecycle

| Need                           | Preferred command              | Cleanup behavior         |
| ------------------------------ | ------------------------------ | ------------------------ |
| Run one command and get stdout | `sandbox run`                  | Terminates automatically |
| Several exec/file calls        | `create` + primitives          | Agent must terminate     |
| Inspect price/capabilities     | `offerings`, `quote`           | No instance created      |
| Publish a temporary port       | `port` after starting a server | Terminate afterward      |
| Pause a reusable workspace     | `suspend`                      | Storage may keep billing |
| Capture a point-in-time image  | `snapshot`                     | Auto-cleaned on terminate where supported |
| Inspect prior work/cost        | `history`, `get`, `audit`      | Read-only                |

Prefer `sandbox run` whenever the task fits one remote shell command. A shorter
lifecycle reduces orphan risk and returns one machine-readable JSON result.

## Authentication and gateway selection

Use the same [local profile](agents.md) for the entire Sandbox lifecycle,
including cleanup. Unset `XAPI_KEY` and `XAPI_API_KEY` before selecting a
profile. Either direct key conflicts with both selectors. The `--profile`
flag overrides `XAPI_PROFILE`. With neither selector, the CLI checks
`XAPI_KEY`, `XAPI_API_KEY`, the saved default, then `~/.xapi/config.json`.
Verify the expected name, source and fingerprint with `profile show`.
For the multi-command examples below, keep `XAPI_PROFILE` exported in the
same shell through cleanup or pass the same `--profile` to every command.
An override on create alone does not carry over to the next invocation.

The standalone `demo:sandbox` uses `XAPI_SANDBOX_KEY` or `XAPI_TEST_API_KEY`
for Sandbox requests, including its CLI child. Its model section requires
`XAPI_AI_KEY` when a profile is selected or a saved default exists. The
SDK example uses the CLI selection rules for its general key and accepts
dedicated Sandbox and AI keys for the respective services.
Do not print, interpolate into a URL, or pass the key inside the remote command.
The CLI sends Sandbox credentials only to `*.xapi.to` or localhost.

Production uses `sandbox.xapi.to`. The test service is selected explicitly:

```bash
export XAPI_SANDBOX_HOST=sandbox.test.xapi.to
```

Omit `--provider` (or use `--provider auto`) for lowest-price compatible
selection. Pin only when the task or test requires a particular provider:

```bash
npx xapi-to sandbox offerings --provider cf-edge --format table
npx xapi-to sandbox quote --provider daytona --capabilities exec,files
```

Provider pinning derives a controlled hostname such as
`cf-edge.sandbox.test.xapi.to`; it does not accept arbitrary provider URLs.
For production, canonical `--provider daytona` and `--provider e2b` are mapped
to the deployed `daytona-sandbox.sandbox.xapi.to` and
`e2b-sandbox.sandbox.xapi.to` aliases; their test hosts remain
`daytona.sandbox.test.xapi.to` and `e2b.sandbox.test.xapi.to`.
With automatic selection, if the first provider cannot create the machine, xAPI
confirms nothing was left behind and moves the same instance to the next matching
provider. The instance ID stays the same and the price may change, up to the
given price ceiling (or twice the first price when none is set). Read the final
provider and price from the instance. Creates pinned to a provider, offering or
quote never move.

Available providers and capabilities can change, so inspect `offerings` rather
than assuming a static capability matrix.

## Inspect offerings and quote first

`offerings` shows provider-declared resources, capabilities, lifecycle support,
and hourly estimates. `quote` applies requirements without creating or billing
an instance:

```bash
npx xapi-to sandbox offerings --format table

npx xapi-to sandbox quote \
  --capabilities exec,files \
  --cpu 2 \
  --memory 4 \
  --min-runtime 24h \
  --max-hourly-usd 0.20 \
  --format pretty
```

Use `--format table` for a compact comparison and JSON when a complete quote ID
or nested rate card must be copied. Table truncation is marked with `…`.

Use `--requirements '<json>'` for fields that do not have a shortcut. Treat
`--max-hourly-usd` as a hard guardrail chosen before creation. A quote is
short-lived; create promptly or quote again.

## One-shot execution

`sandbox run` performs quote → create → wait for `RUNNING` → exec → terminate →
read final cost. Its default price ceiling is `$0.20/hour` for CPU runs; when
requesting a GPU (`--gpu-count`, `--gpu-model`, `--capabilities gpu`, or
`--provider runpod`), the `$0.20/hour` default is omitted unless you pass
`--max-hourly-usd` explicitly:

```bash
npx xapi-to sandbox run \
  --capabilities exec \
  --env '{"APP_ENV":"ci"}' \
  --command 'python3 -c "print(sum(range(1000)))"' \
  --format pretty
```

Positional arguments after a bare `--` are POSIX shell-quoted automatically:

```bash
npx xapi-to sandbox run -- python3 -c "print(6 * 7)"
```

Read these output fields first:

- `provider`: the resolved provider name that actually ran the command;
- `result.exitCode`, `result.stdout`, `result.stderr`: remote result (also printed below the summary table under `--format table`);
- `cleanup.operationStatus`, `cleanup.state`: teardown result;
- `finalState`: should be `TERMINATED` (or provider-terminal `FAILED`);
- `totalCost`: service-calculated cost, not a client estimate;
- `limits`: the server-side limits the instance ran under.

`offering` is just the offering's name; add `--verbose` for the full offering
(resources and rate card).

Server-side limits remain active if the CLI is killed or loses its network:

- `--max-lifetime 10m`: expiration requests termination after the scheduler's
  next check. `sandbox run` sets a lifetime by default (twice the wait and
  command timeouts, plus 10 minutes).
- `--max-total-usd 0.05`: limits consumer budget admission and settlement, and
  triggers termination as the limit approaches. It must cover the first billing
  window plus the shutdown reserve; otherwise create fails with the minimum.
  The maximum is `999999.99999999` USD (at most six integer digits and eight
  decimal places); larger or more precise values are rejected with HTTP 400.

Budget checks include pending holds. USD holds round up to eight decimal places
(minimum `0.00000001` USD for a positive charge); final usage charges round half
up to eight decimal places, releasing the unused hold. For example, an operation
priced at `0.000000004` USD reserves `0.00000001` USD and settles at `0` USD.
With a `0.00000001` USD budget, only one such hold can be pending at a time.

Termination is asynchronous. Scheduler delay, provider shutdown and resource
release can continue after a limit triggers; the policy does not strictly cap
provider infrastructure costs. Inspect observed terminal state and finalized
billing rather than assuming the resource stopped exactly at expiration.

`sandbox create` takes the same two flags. Without them, a created instance
runs until it is terminated or the balance runs out.

A remote non-zero exit code becomes the local CLI exit code after cleanup, so
shells and AI runners can detect failure without parsing stdout.

`--keep` suppresses automatic termination. Use it only after the user explicitly
asks to retain the instance and understands that billing continues.

## Multi-step client lifecycle

Use granular commands when a client must alternate between files and commands.
Capture the instance ID without logging credentials:

```bash
box_json="$(npx xapi-to sandbox create \
  --capabilities exec,files \
  --idempotency-key "job-${JOB_ID}" \
  --wait)"
box_id="$(printf '%s' "$box_json" | jq -r '.id')"

npx xapi-to sandbox wait "$box_id" --state RUNNING --wait-timeout 5m

cleanup() {
  npx xapi-to sandbox terminate "$box_id" --wait-timeout 5m || true
}
trap cleanup EXIT INT TERM

npx xapi-to sandbox file write "$box_id" task.md --file ./task.md
npx xapi-to sandbox exec "$box_id" --command 'npm test' --timeout 120
npx xapi-to sandbox file read "$box_id" report.json --output ./report.json
```

A foreground command may run 60 seconds by default and up to 3600 with
`--timeout`. A timeout returns exit code 124. RunPod stops every foreground
command after 25 seconds. Use `--background` for longer work on any provider.
Pass variables with `--env '{"NAME":"value"}'`.

Use a stable business `--idempotency-key` when the caller might repeat create
after a lost response. Keep the same limits on a retried create: changing limits
with the same key returns HTTP 409; numerically equivalent USD strings are
accepted. Do not blindly repeat mutations with a new key: the first request may
already have created a billable instance.

The CLI rejects unknown Sandbox flags before making a request. Exact
`--offering-id` selection cannot be combined with `--max-hourly-usd`; select by
requirements under a ceiling or create from a previously checked quote instead.
Successful create output returns `clientIdempotencyKey`. If `create --wait`
fails after acceptance, retain the structured `instanceId`, `observedState`,
`clientIdempotencyKey`, and recovery commands from stderr, then inspect and
terminate the instance as appropriate.

## Files and artifacts

Write inline text or a local file:

```bash
npx xapi-to sandbox file write <id> instructions.txt --content 'Run tests.'
npx xapi-to sandbox file write <id> input.csv --file ./input.csv
```

Read and list artifacts:

```bash
npx xapi-to sandbox file list <id> --path . --depth 3
npx xapi-to sandbox file read <id> output.json
npx xapi-to sandbox file read <id> output.zip --output ./output.zip
```

Local `--output` uses create-new semantics and refuses to overwrite an existing
file unless `--force` is passed. The CLI base64-encodes local input bytes so
binary files survive transfer. For multi-file projects, pack a tarball locally,
upload it with one `file write`, and unpack with `exec` rather than uploading
files one by one.

## Web preview and background processes

Background commands work the same way on every provider. Do not use `nohup`, `&`
or a provider extension for this. When you need a browser-openable link without
custom auth headers, request `ports.public` (otherwise a cheaper provider such
as Daytona may be chosen whose preview URL requires a custom token header):

```bash
box_json="$(npx xapi-to sandbox create --capabilities exec,ports.public --wait)"
box_id="$(printf '%s' "$box_json" | jq -r '.id')"

cleanup() { npx xapi-to sandbox terminate "$box_id" || true; }
trap cleanup EXIT INT TERM

started="$(npx xapi-to sandbox exec "$box_id" --background --command \
  'python3 -m http.server 8080 --bind 0.0.0.0')"
command_id="$(printf '%s' "$started" | jq -r '.background.commandId')"
npx xapi-to sandbox port "$box_id" 8080

npx xapi-to sandbox ps "$box_id"                    # every background command
npx xapi-to sandbox logs "$box_id" "$command_id"    # status, exit code, output
npx xapi-to sandbox kill "$box_id" "$command_id"    # stops child processes too
```

For a long job, `logs --wait` polls until it ends and exits with its exit code.
Status is `RUNNING`, `EXITED`, `KILLED`, or `LOST` when the machine restarted
and the process is gone. Logs keep the last 64 KiB of each stream; write larger
output to a file. A background command has no time limit unless `--timeout` is set.

A returned command ID is only launch acknowledgement. Poll the public URL with
bounded retries and verify an expected marker. If the port response contains
`headers`, include them in external requests; they can carry a provider preview
token.

Pin `cf-edge` only when the user explicitly wants
Cloudflare. For a one-day workspace, require `--min-runtime 24h` and explicitly
enable `cloudflare.set_keep_alive`; the runtime requirement filters offerings,
while keepAlive prevents the default ten-minute idle reset:

```bash
box_json="$(npx xapi-to sandbox create \
  --provider cf-edge \
  --capabilities exec,files,ports,lifecycle.keep_alive \
  --min-runtime 24h \
  --wait)"
box_id="$(printf '%s' "$box_json" | jq -r '.id')"
port=8080

cleanup() { npx xapi-to sandbox terminate "$box_id" --provider cf-edge || true; }
trap cleanup EXIT INT TERM

npx xapi-to sandbox file write "$box_id" index.html \
  --provider cf-edge \
  --content '<!doctype html><h1>xAPI preview</h1>'

npx xapi-to sandbox extension "$box_id" cloudflare.set_keep_alive \
  --provider cf-edge --input '{"keepAlive":true}'

npx xapi-to sandbox exec "$box_id" --provider cf-edge --background --command \
  "python3 -m http.server $port --directory /workspace"

npx xapi-to sandbox port "$box_id" "$port" --provider cf-edge
```

Validate that the returned public URL serves the expected marker before calling
the workflow successful. Quick Tunnel DNS/TLS readiness can be intermittent, so
use bounded retries (for example, one request every two seconds for up to two
minutes). If it still fails, verify localhost again, record the URL/error, and
terminate instead of leaving the instance billing. The URL stops working after
termination. Quick Tunnels are for previews; use a stable, supported named
tunnel or application deployment for production traffic.

Every provider has its own native features. List what this Sandbox offers, with
a description, input schema and price for each, before calling one:

```bash
npx xapi-to sandbox offerings <offering-id>   # before creating
npx xapi-to sandbox extension <id>            # on a running Sandbox
npx xapi-to sandbox extension <id> <extension-id> --input '<json>'
```

A call that misses a required field is rejected before it reaches the provider,
and the error includes the schema.

Cloudflare extensions also expose process readiness checks, persistent
shell sessions, stateful Python/JavaScript/TypeScript code contexts, Git
checkout, file-change cursors, bucket mounts, and R2 backup/restore. Inspect
the extension list before calling them. A default idle reset starts a
fresh container and does not retain files, processes, sessions, or interpreter
state. `keepAlive` removes that idle cutoff but does not guarantee that platform
maintenance can never restart the host. Use R2 backup or external storage for
state that must survive restarts, disable keepAlive in `finally`, and terminate.

If the Offering declares `cloudflare.browser.*`, Cloudflare Browser Run can be
used through the same generic extension command. Prefer a Quick Action for
read-only page understanding before paying for a multi-step browser session:

```bash
npx xapi-to sandbox extension "$box_id" cloudflare.browser.snapshot \
  --provider cf-edge \
  --input '{"url":"https://example.com/","formats":["screenshot","markdown","accessibilityTree"]}'

npx xapi-to sandbox extension "$box_id" cloudflare.browser.automate \
  --provider cf-edge \
  --input '{"url":"https://demo.playwright.dev/todomvc/","actions":[{"type":"fill","selector":".new-todo","value":"xAPI task"},{"type":"press","selector":".new-todo","key":"Enter"}],"extract":[{"name":"todos","selector":".todo-list li label","all":true}],"screenshot":{"type":"png","fullPage":true}}'
```

Browser Run and the Sandbox container do not share a filesystem. Write the
returned page data into the sandbox through `sandbox file write` if a later
container command must analyze it. Browser operations have separate operation
prices; inspect the quote instead of assuming the container hourly cap includes
them. The current automation extension is one-shot and closes the browser.
Persistent CDP/Live View/HITL are not supported until xAPI owns and authorizes
the session and proxies its WebSocket without exposing Cloudflare credentials.

## Suspend and resume

Check offering lifecycle fields first because not every provider supports an
explicit suspend operation:

```bash
npx xapi-to sandbox offerings --format pretty
npx xapi-to sandbox suspend <id>
npx xapi-to sandbox get <id>
npx xapi-to sandbox resume <id>
npx xapi-to sandbox snapshot <id>
```

Use `sandbox snapshot <id>` only on offerings that declare `capabilities.snapshot`
(shown in `sandbox offerings --format table`). Providers with automatic cleanup
remove owned snapshots when the instance is terminated.

The CLI waits for `SUSPENDED` and `RUNNING` by default. Files may persist while
memory/processes do not; rely on the selected offering's declared lifecycle
semantics. Suspension can reduce compute cost but storage may still accrue cost.
If `lifecycle.suspension.supported` is false (as with a current cf-edge
offering), do not call suspend/resume; terminate and create a new instance.

## GPU jobs

Request GPU resources with `--gpu-count 1` and `--capabilities exec` instead of
assuming a provider or model. The current RunPod RTX 4090 offering supports
standard `exec`, `files`, and `ports`, and ships with CUDA (`nvcc`) and a
minimal Python environment (without `torch` preinstalled — check `offerings`
for `tools` before running). Use `sandbox run` for short GPU jobs so the
machine is always terminated automatically, or inspect `runpod.connection_info`
when you need SSH details:

```bash
npx xapi-to sandbox quote \
  --gpu-count 1 \
  --capabilities exec,tool:nvcc \
  --max-hourly-usd 1.50

npx xapi-to sandbox run \
  --gpu-count 1 \
  --capabilities exec \
  --max-hourly-usd 1.50 \
  --command 'nvidia-smi'

npx xapi-to sandbox extension <id> runpod.connection_info \
  --input '{}'
```

GPU work is usually more expensive. Quote first, set a deliberate ceiling, use
a command timeout, and terminate immediately after artifacts are retrieved.
RunPod foreground `exec` stops after 25 seconds; use `--background` for longer
GPU tasks.

## Parallel isolated instances

Give each concurrent worker or agent a separate instance. Do not share a mutable
workspace when the goal is isolation. Use unique idempotency keys and record every instance ID.
Run cleanup for all IDs even if one agent fails; then verify `sandbox list` has
no active instance from the job.

Limit concurrency based on budget. Parallel creation multiplies reservation and
running cost, even when the individual hourly quote is small.

## OpenAI SandboxAgent integration example

The OpenAI Agents SDK keeps the model provider and sandbox provider separate.
Use the SDK's OpenAI-compatible model provider for DeepSeek through
`https://ai.xapi.to/v1`, and the xAPI adapter for Sandbox compute:

The Agents SDK owns the model loop, tool choice, prompt, and conversation state.
xAPI owns only the Sandbox resource, execution, lifecycle, audit, and billing.

```ts
import { OpenAIProvider, Runner } from "@openai/agents";
import { Manifest, SandboxAgent, shell } from "@openai/agents/sandbox";
import { XapiAgentsSandboxClient } from "xapi-to/openai-sandbox";

const sandboxApiKey = process.env.XAPI_SANDBOX_KEY;
const aiApiKey = process.env.XAPI_AI_KEY;
if (!sandboxApiKey) throw new Error("XAPI_SANDBOX_KEY is required");
if (!aiApiKey) throw new Error("XAPI_AI_KEY is required");

const sandbox = new XapiAgentsSandboxClient({
  apiKey: sandboxApiKey,
  sandboxHost: "sandbox.test.xapi.to",
  provider: "daytona",
  model: "deepseek-v4-pro",
});
const modelProvider = new OpenAIProvider({
  apiKey: aiApiKey,
  baseURL: "https://ai.xapi.to/v1",
  useResponses: false,
  strictFeatureValidation: true,
});
const runner = new Runner({ modelProvider, tracingDisabled: true });
const agent = new SandboxAgent({
  name: "xAPI DeepSeek sandbox agent",
  model: "deepseek-v4-pro",
  defaultManifest: new Manifest({ root: sandbox.workspaceRoot }),
  capabilities: [shell()],
  instructions: "Use shell to complete and verify the task.",
});

try {
  const result = await runner.run(
    agent,
    "Write SDK_OK=42 to result.txt and read it.",
    {
      maxTurns: 8,
      sandbox: { client: sandbox },
    },
  );
  console.log(result.finalOutput);
} finally {
  await sandbox.lastSession?.close();
}
```

Use `useResponses: false` because `ai.xapi.to` currently implements the OpenAI
Chat Completions-compatible protocol. Disable tracing unless a separate OpenAI
telemetry credential is configured; do not send an xAPI key to OpenAI tracing.
Keep `XAPI_AI_KEY` and `XAPI_SANDBOX_KEY` separate for a mixed environment:
the former is sent only to production `ai.xapi.to`, while the latter is sent
only to `sandbox.test.xapi.to`. A production key with both permissions may be
injected into both variables, but a Sandbox test key must not be assumed to
have production AI Gateway access.
The current adapter honestly supports an empty Manifest and Shell capability.
It rejects Manifest file/mount/environment materialization until those mappings
are implemented and tested.

Run the real SDK + DeepSeek + Daytona acceptance test from the CLI repository:

```bash
XAPI_SANDBOX_KEY='<sandbox-test-key>' \
XAPI_AI_KEY='<ai-production-key>' \
npm run test:sandbox:openai -- \
  --host sandbox.test.xapi.to \
  --provider daytona \
  --model deepseek-v4-pro
```

The script writes a redacted report, audits operations/events/usage/billing,
terminates its instance, and fails if any active test instance remains.

## Audit, history, and billing

Inspect current state and service-calculated total:

```bash
npx xapi-to sandbox get <id> --format pretty
```

Read individual audit streams:

```bash
npx xapi-to sandbox audit <id> --kind operations
npx xapi-to sandbox audit <id> --kind events
npx xapi-to sandbox audit <id> --kind usageSegments
npx xapi-to sandbox audit <id> --kind billingPeriods
npx xapi-to sandbox history --state HISTORY --page-size 100
```

`history` is a separate paginated endpoint for prior instances; it is not an
`audit --kind`. Filter it with `--search`, `--from`, and `--to` when reconciling
a specific agent run.

For acceptance, verify:

1. create/exec/file/port/terminate operations have terminal success statuses;
2. state events reach `TERMINATED`;
3. no usage segment or billing period remains open;
4. `totalCost` agrees with settled billing periods;
5. `sandbox list` shows no active instance from the test.

Use the returned billing data rather than recomputing cost from wall-clock time.

## Run the real Playground recipe acceptance suite

From an xapi-cli development checkout, run the same nine client recipes shown
in the Web Playground. The suite uses normal CLI configuration, never accepts a
key on argv, records audit/billing evidence, terminates every tracked instance
in `finally`, and fails if any instance created after its baseline remains
ACTIVE (unrelated pre-existing account instances are still reported):

```bash
npm run test:sandbox:playground -- --host sandbox.test.xapi.to

# Focus a rerun or avoid the higher-cost GPU reservation
npm run test:sandbox:playground -- --host sandbox.test.xapi.to --only 8,9
npm run test:sandbox:playground -- --host sandbox.test.xapi.to --skip-gpu
```

The JSON report path is printed at completion. A provider capacity or HTTP 402
balance error is an external test precondition failure, not proof that the
scenario works; retain the error and a previous successful provider-specific
report separately. For Cloudflare, success requires an external HTTP 200 with
the expected page marker, not merely a returned Quick Tunnel hostname.

## Failure and interruption recovery

`sandbox run` handles ordinary exceptions, remote non-zero exits, `SIGINT`, and
`SIGTERM` by attempting termination before it exits. `SIGKILL`, machine loss, or
a network partition cannot run local cleanup.

After an uncertain interruption, use the recovery commands from stderr
with the same verified CLI. Retain the original `--profile`, `--host` and
`--provider` when present. Without a recorded instance ID, use the supplied
history command and reconcile against the original request before retrying.
If you have to reconstruct the commands, check the original key fingerprint
and routing first. For example, with the original profile and gateway
exported in the shell, use the following checks.

```bash
npx xapi-to sandbox list --format table
npx xapi-to sandbox get <suspected-id>
npx xapi-to sandbox terminate <suspected-id> --wait-timeout 5m
```

If terminate returns a state-change conflict, inspect state and retry after the
in-flight transition finishes. Do not treat an accepted operation response as
completion; wait for the instance's observed terminal state.

On updated backends, instance detail and history include `terminationReason`
when the cause is known. The CLI shows it in instance/run tables and in a wait
error when an instance stops before the requested state. Report that reason
alongside the observed state and billing evidence; do not infer a budget or
runtime limit merely from `TERMINATED`. A missing/null reason means unknown or
an older backend, not a successful user-requested cleanup.

## AI operating rules

When exposing Sandbox to an AI agent:

1. Inject the xAPI key in the tool execution layer; never place it in prompts,
   files, environment dumps, remote commands, logs, or model-visible output.
2. Start with `offerings`/`quote` when selection or budget is uncertain.
3. Prefer `sandbox run` for one-shot work and granular primitives only when the
   task needs persistent state across calls.
4. Set capabilities and a price ceiling narrowly enough for the task.
5. Use `--background` for servers and long jobs on any provider, follow them
   with `ps`, `logs` and `kill`, and verify the listening port independently.
6. Treat instance IDs as cleanup obligations and keep them in structured state.
7. Put termination in `finally`; on interruption, enumerate and reconcile any
   uncertain instances.
8. Report stdout, exit code, final state, cost, and cleanup outcome separately.
9. Never claim success from page/API structure alone—execute the relevant path,
   verify its artifact or public URL, then check audit and residual instances.
