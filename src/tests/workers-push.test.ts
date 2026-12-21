import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError, RequestTimeoutError, WorkerObjectUploadError } from "../client.ts";
import {WorkerArtifactObjectUploadError} from '../workers-direct-upload.ts';
import {
  type PushClient,
  WorkerPushError,
  pushWorkerProject,
  ensureManagedResources,
  createLinkedWorkerProject,
} from "../workers-push.ts";
import {
  WORKER_PROJECT_SCHEMA_URL,
  loadWorkerProject,
} from "../workers-project.ts";
import {attachWorkerNativeMetadata,loadWorkerArtifact,workerArtifactDirectUpload} from '../workers-artifact.ts';
import {cleanupNativeWorkerUpload,cleanupNativeWorkerUploadChildren,nativeWorkerUpload} from './workers-direct-upload-native.ts';
afterAll(cleanupNativeWorkerUpload);

const roots: string[] = [];
const workerId = "22222222-2222-4222-8222-222222222222";
const originalXapiKey = process.env.XAPI_KEY;

test("overlapping creates preserve the winning link and return the other ID for recovery", async () => {
  const cwd = fixture();
  const options = { cwd, configPath: "xapi.worker.json", clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" } };
  const remote = fakePlatform();
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const otherId = "11111111-1111-4111-8111-111111111111";
  const first = createLinkedWorkerProject({ ...options, client: {
    ...remote.client,
    createWorker: async () => {
      pending.resolve();
      await release.promise;
      return { id: otherId };
    },
  } });
  await pending.promise;
  try {
    const winner = await createLinkedWorkerProject({ ...options, client: remote.client });
    expect(winner.id).toBe(workerId);
  } finally { release.resolve(); }
  await expect(first).rejects.toMatchObject({ recovery: { workerId: otherId } });
  expect(loadWorkerProject(cwd).config.workerId).toBe(workerId);
});

test("create --config links a fresh Secret project without a build, resources, upload or deploy; replays reuse the ID", async () => {
  const root = fixture({ secrets: ["MODEL_KEY"] });
  const platform = fakePlatform();
  const options = { cwd: root, configPath: "xapi.worker.json", clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: platform.client };
  const result = await createLinkedWorkerProject(options);
  expect(result.id).toBe(workerId);
  expect(loadWorkerProject(root).config.workerId).toBe(workerId);
  expect(result.project).toMatchObject({ linked: true, created: true });
  const second = await createLinkedWorkerProject(options);
  expect(second.project).toMatchObject({ linked: true, created: false });
  expect(platform.calls).toMatchObject({ createWorker: 1, createResource: 0, uploadArtifact: 0, deploy: 0 });
});

test("config-only creation never adopts a Worker visible before a failed create", async () => {
  const root = fixture({ secrets: ["MODEL_KEY"] });
  const config = loadWorkerProject(root).config;
  const failure = new HttpError(503, "creation result unavailable");
  await expect(createLinkedWorkerProject({ cwd: root, configPath: "xapi.worker.json",
    clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: {
      getWorker: async () => { throw new Error("Unexpected read"); },
      createWorker: async () => { throw failure; },
      listWorkers: async () => [{ id: workerId, name: config.worker.name, slug: config.worker.slug }],
    } })).rejects.toBe(failure);
  expect(loadWorkerProject(root).config.workerId).toBeUndefined();
});

test("config-only creation reconciles the new record without adopting an older same-name Worker", async () => {
  const root = fixture({ secrets: ["MODEL_KEY"] });
  const config = loadWorkerProject(root).config;
  const newId = "44444444-4444-4444-8444-444444444444";
  let accepted = false;
  const existing = { id: workerId, name: config.worker.name, slug: config.worker.slug };
  const result = await createLinkedWorkerProject({ cwd: root, configPath: "xapi.worker.json",
    clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: {
      getWorker: async () => { throw new Error("Unexpected read"); },
      createWorker: async () => { accepted = true; throw new HttpError(503, "lost creation response"); },
      listWorkers: async () => accepted ? [existing, { ...existing, id: newId }] : [existing],
    } });
  expect(result.id).toBe(newId);
  expect(loadWorkerProject(root).config.workerId).toBe(newId);
});

test("config-only creation still succeeds when its optional prior-list read fails", async () => {
  const root = fixture();
  let createCalls = 0;
  const result = await createLinkedWorkerProject({ cwd: root, configPath: "xapi.worker.json",
    clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: {
      getWorker: async () => { throw new Error("Unexpected read"); },
      createWorker: async () => { createCalls++; return { id: workerId }; },
      listWorkers: async () => { throw new HttpError(503, "list unavailable"); },
    } });
  expect(createCalls).toBe(1);
  expect(result.id).toBe(workerId);
  expect(loadWorkerProject(root).config.workerId).toBe(workerId);
});

test("config-only creation leaves an uncertain result unlinked when the prior-list read failed", async () => {
  const root = fixture();
  const failure = new HttpError(503, "creation result unavailable");
  let listCalls = 0;
  await expect(createLinkedWorkerProject({ cwd: root, configPath: "xapi.worker.json",
    clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: {
      getWorker: async () => { throw new Error("Unexpected read"); },
      createWorker: async () => { throw failure; },
      listWorkers: async () => { listCalls++; throw new HttpError(503, "list unavailable"); },
    } })).rejects.toBe(failure);
  expect(listCalls).toBe(1);
  expect(loadWorkerProject(root).config.workerId).toBeUndefined();
});

for (const type of ["kv_namespace", "d1_database", "r2_bucket", "durable_object", "queue", "workflow", "assets"]) {
  test(`required Secret collision with ${type} stops preview before any remote write`, async () => {
    const bindingName = "COLLISION";
    const resource = { type, bindingName, ...(["durable_object", "workflow"].includes(type) ? { className: "Example" } : {}) };
    const root = fixture({ resources: type === "assets" ? [] : [resource] });
    writeFileSync(join(root, "wrangler.jsonc"), JSON.stringify({
      compatibility_date: "2026-08-26",
      env: { preview: { secrets: { required: [bindingName] },
        ...(type === "assets" ? { assets: { directory: "dist/client", binding: bindingName } } : {}) } },
    }));
    const platform = fakePlatform({ secrets: [bindingName] });
    await expect(pushWorkerProject({
      cwd: root, environment: "preview", confirm: async () => true,
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: platform.client,
      runBuild: async () => {
        mkdirSync(join(root, "dist/client"), { recursive: true });
        writeFileSync(join(root, "dist/client/index.html"), "fixture");
        writeFileSync(join(root, "dist/worker.mjs"), "export class Example {} export default {fetch(){return new Response('ok')}};");
      },
      fetchPublic: (async () => Response.json({ ok: true })) as unknown as typeof fetch,
      sleep: async () => undefined,
    })).rejects.toMatchObject({ message: `Duplicate Worker binding: ${bindingName}`, recovery: { remoteChangesApplied: false } });
    expect(platform.calls).toEqual({ createWorker: 0, updateBudget: 0, createResource: 0, uploadArtifact: 0, deploy: 0 });
  });
}

afterEach(async () => {
  await cleanupNativeWorkerUploadChildren();
  if (originalXapiKey === undefined) delete process.env.XAPI_KEY;
  else process.env.XAPI_KEY = originalXapiKey;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(
  options: {
    linked?: boolean;
    secrets?: string[];
    resources?: Array<Record<string, string>>;
    buildCommand?: string;
  } = {},
): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "xapi-push-")));
  roots.push(root);
  writeFileSync(
    join(root, "wrangler.jsonc"),
    JSON.stringify({
      name: "push-agent",
      main: "src/index.ts",
      compatibility_date: "2026-08-26",
      compatibility_flags: ["nodejs_compat"],
    }),
  );
  writeFileSync(
    join(root, "xapi.worker.json"),
    JSON.stringify(
      {
        $schema: WORKER_PROJECT_SCHEMA_URL,
        version: 1,
        ...(options.linked ? { workerId } : {}),
        worker: { name: "Push Agent", slug: "push-agent", template: "agent" },
        wrangler: "wrangler.jsonc",
        build: {
          command: options.buildCommand || "fake-build",
          output: "dist/worker.mjs",
        },
        environments: {
          preview: {
            dailyBudgetUsd: 0.25,
            healthCheck: "/health",
            resources: options.resources || [],
            secrets: options.secrets || [],
          },
          production: {
            dailyBudgetUsd: 2,
            healthCheck: "/health",
            resources: [],
            secrets: [],
          },
        },
      },
      null,
      2,
    ),
  );
  return root;
}

function fakePlatform(
  options: {
    exists?: boolean;
    secrets?: string[];
    failUncertainWrites?: boolean;
  } = {},
) {
  const state: {
    worker?: Record<string, unknown>;
    resources: Array<Record<string, unknown>>;
    secrets: Array<Record<string, unknown>>;
    artifacts: Array<Record<string, unknown>>;
    deployments: Array<Record<string, unknown>>;
    deploymentReads: number;
  } = {
    resources: [],
    secrets: (options.secrets || []).map((bindingName) => ({
      bindingName,
      version: 1,
    })),
    artifacts: [],
    deployments: [],
    deploymentReads: 0,
  };
  const calls = {
    createWorker: 0,
    updateBudget: 0,
    createResource: 0,
    uploadArtifact: 0,
    deploy: 0,
  };
  const snapshot = () => {
    if (!state.worker) throw new Error("Worker does not exist");
    if (state.deployments.length) {
      state.deploymentReads += 1;
      if (state.deploymentReads >= 2 && state.deployments[0].status === "DEPLOYING") {
        state.deployments[0].status = "ACTIVE";
      }
    }
    return {
      ...state.worker,
      environments: [
        {
          id: "env-preview",
          name: "PREVIEW",
          activeDeploymentId: state.deployments.find(item => item.status === "ACTIVE")?.id,
          dailyBudgetUsd: 0.25,
          publicUrl: "https://push-agent.example.test/w/agent/preview",
        },
        {
          id: "env-production",
          name: "PRODUCTION",
          dailyBudgetUsd: 2,
          publicUrl: "https://push-agent-prod.example.test",
        },
      ],
      artifacts: state.artifacts,
      deployments: [...state.deployments].reverse(),
    };
  };
  if (options.exists) {
    state.worker = { id: workerId, name: "Push Agent", slug: "push-agent" };
  }
  let failCreate = !!options.failUncertainWrites;
  let failResource = !!options.failUncertainWrites;
  let failArtifact = !!options.failUncertainWrites;
  let failDeploy = !!options.failUncertainWrites;
  const client: PushClient = {
    listWorkers: async () => (state.worker ? [snapshot()] : []),
    getWorker: async () => snapshot(),
    getWorkerVariableState: async (_options, _id, environment) => ({
      environment,
      activeDeploymentId: state.deployments.find(item => item.status === "ACTIVE")?.id || null,
      exists: state.deployments.some(item => item.status === "ACTIVE"),
      variables: [],
    }),
    createWorker: async () => {
      calls.createWorker += 1;
      state.worker = {
        id: workerId,
        name: "Push Agent",
        slug: "push-agent",
      };
      if (failCreate) {
        failCreate = false;
        throw new RequestTimeoutError(30_000);
      }
      return snapshot();
    },
    updateWorkerEnvironment: async () => {
      calls.updateBudget += 1;
      return { dailyBudgetUsd: 0.25 };
    },
    listWorkerResources: async () => state.resources,
    createWorkerResource: async (_api, _id, _environment, input) => {
      calls.createResource += 1;
      state.resources.push({
        ...input,
        id: `resource-${calls.createResource}`,
        type: input.type.toUpperCase(),
        status: "ACTIVE",
        config: { requestedLocation: input.location, readReplication: input.readReplication },
      });
      if (failResource) {
        failResource = false;
        throw new RequestTimeoutError(30_000);
      }
      return state.resources.at(-1);
    },
    listWorkerSecrets: async () => state.secrets,
    listWorkerDomains: async () => [],
    workerBillingQuery: async () => ({
      snapshotId: "snapshot-1",
      dataQuality: "COMPLETE",
      data: { lifecycleState: "RUNNING", dailyBudgetUsd: 0.25 },
    }),
    listWorkerArtifacts: async () => state.artifacts,
    uploadWorkerArtifact: async (_api, _id, input) => {
      calls.uploadArtifact += 1;
      const artifactBytes = "bundle" in input
        ? Buffer.from(
            JSON.stringify({
              version: 1,
              mainModule: input.bundle.mainModule,
              modules: [...input.bundle.modules]
                .sort((a: any, b: any) => a.path.localeCompare(b.path))
                .map((module: any) => ({
                  path: module.path,
                  contentBase64:
                    module.encoding === "base64"
                      ? module.content
                      : Buffer.from(module.content, "utf8").toString("base64"),
                  contentType: module.contentType,
                })),
            }),
            "utf8",
          )
        : Buffer.from(input.moduleCode, "utf8");
      const artifact = {
        id: "artifact-1",
        idempotencyKey: input.idempotencyKey,
        contentSha256: createHash("sha256").update(artifactBytes).digest("hex"),
        sizeBytes: artifactBytes.length,
      };
      state.artifacts.push(artifact);
      if (failArtifact) {
        failArtifact = false;
        throw new RequestTimeoutError(60_000);
      }
      return artifact;
    },
    deployWorker: async (_api, _id, input) => {
      calls.deploy += 1;
      const deployment = {
        resourceIds: input.resourceIds,
        id: "deployment-1",
        idempotencyKey: input.idempotencyKey,
        artifactId: input.artifactId,
        environmentId: "env-preview",
        status: "DEPLOYING",
      };
      state.deployments.push(deployment);
      if (failDeploy) {
        failDeploy = false;
        throw new RequestTimeoutError(60_000);
      }
      return deployment;
    },
  };
  return { client, state, calls };
}

describe("workers push preview", () => {
  test('preserves object upload diagnostics in push without replaying the upload or deploying',async()=>{
    const root=fixture({linked:true}),platform=fakePlatform({exists:true});
    platform.client.uploadWorkerArtifact=async()=>{
      platform.calls.uploadArtifact++;
      throw new WorkerArtifactObjectUploadError(workerId,'safe-owned-upload',new WorkerObjectUploadError({
        failureType:'transport_error',code:'UND_ERR_SOCKET',phase:'awaiting_response',objectSizeBytes:1024,
        bodySentBytes:1024,elapsedMs:250,idleMs:50}));
    };
    const failure=await pushWorkerProject({cwd:root,environment:'preview',clientOptions:{apiHost:'localhost:3003',apiKey:'test-key'},
      client:platform.client,confirm:async()=>true,runBuild:async()=>{
        mkdirSync(join(root,'dist'),{recursive:true});writeFileSync(join(root,'dist/worker.mjs'),'export default {fetch(){return new Response("ok")}}');
      },sleep:async()=>undefined}).catch(error=>error);
    expect(failure).toBeInstanceOf(WorkerPushError);
    expect(failure.recovery).toMatchObject({uploadId:'safe-owned-upload',failureType:'transport_error',
      code:'UND_ERR_SOCKET',objectSizeBytes:1024,bodySentBytes:1024,resourcesPreserved:true});
    expect(platform.calls.uploadArtifact).toBe(1);expect(platform.calls.deploy).toBe(0);
  });
  test("ordinary push after a matching successful rollback retains the current activation without a deployment write", async () => {
    const root = fixture({ resources: [{ type: "kv_namespace", bindingName: "STATE" }] });
    const platform = fakePlatform();
    const fetchPublic = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    const options = { cwd: root, environment: "preview" as const,
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" }, client: platform.client,
      confirm: async () => true, fetchPublic, sleep: async () => undefined,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "dist/worker.mjs"), "export default {fetch(){return new Response('ok')}};");
      } };
    const first = await pushWorkerProject(options);
    const target = platform.state.deployments[0];
    const rollback = { ...target, id: "rollback-current", status: "ACTIVE", idempotencyKey: "rollback:successful",
      providerResult: { rollbackTargetDeploymentId: first.deployment.id } };
    platform.state.deployments.unshift(rollback);
    const plans: unknown[] = [];
    const result = await pushWorkerProject({ ...options, onPlan: plan => plans.push(plan) });
    expect(result.deployment.id).toBe(rollback.id);
    expect(platform.calls).toEqual({ createWorker: 1, updateBudget: 0, createResource: 1, uploadArtifact: 1, deploy: 1 });
    expect(platform.state.deployments).toHaveLength(2);
    expect(plans).toContainEqual(expect.objectContaining({ actions: expect.arrayContaining([
      expect.objectContaining({ kind: "deployment", operation: "NO_CHANGE", key: rollback.id }),
    ]) }));
  });

  test("push creates and binds D1 without touching missing migrations or the migration API", async () => {
    const root = fixture({ resources: [{ type: "d1_database", bindingName: "DB" }] });
    const config = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
    config.d1_databases = [{ binding: "DB", migrations_dir: "absent-sql", migrations_pattern: "**/*.sql" }];
    writeFileSync(join(root, "wrangler.jsonc"), JSON.stringify(config));
    const platform = fakePlatform();
    let sqlCalls = 0;
    Object.assign(platform.client, { applyWorkerD1Migration: async () => {
      sqlCalls++; throw new HttpError(409, "d1_migration_result_unconfirmed");
    } });
    const result = await pushWorkerProject({
      cwd: root, environment: "preview", clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client, confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "dist/worker.mjs"), "export default {fetch(){return new Response('ok')}};");
      },
      fetchPublic: (async () => Response.json({ ok: true })) as unknown as typeof fetch, sleep: async () => undefined,
    });
    expect(result.status).toBe("ACTIVE");
    expect(sqlCalls).toBe(0);
    expect(platform.calls.createResource).toBe(1);
    expect(platform.state.deployments[0].resourceIds).toEqual(["resource-1"]);
  });

  test('returns the uploaded artifact identity after native metadata changes its hash and size',async()=>{
    const root=fixture({linked:true}),platform=fakePlatform({exists:true});
    const metadata={observability:{enabled:true,head_sampling_rate:0.25}};
    const wranglerPath=join(root,'wrangler.jsonc'),wrangler=JSON.parse(readFileSync(wranglerPath,'utf8'));
    writeFileSync(wranglerPath,JSON.stringify({...wrangler,...metadata}));
    let uploaded:{id:string;contentSha256:string;sizeBytes:number}|undefined;
    let baseIdentity:{contentSha256:string;sizeBytes:number}|undefined;
    platform.client.uploadWorkerArtifact=async(_options,_workerId,input)=>{
      const base=loadWorkerArtifact(join(root,'dist/worker.mjs'));
      baseIdentity=base;
      const expected=attachWorkerNativeMetadata(base,metadata);
      expect('bundle' in input).toBe(true);
      expect(input).toMatchObject(expected.upload);
      expect(expected.contentSha256).not.toBe(base.contentSha256);
      expect(expected.sizeBytes).not.toBe(base.sizeBytes);
      uploaded={id:'native-artifact',contentSha256:expected.contentSha256,sizeBytes:expected.sizeBytes};
      platform.state.artifacts.push({...uploaded,idempotencyKey:input.idempotencyKey});
      platform.calls.uploadArtifact++;
      return uploaded;
    };
    const result=await pushWorkerProject({cwd:root,environment:'preview',clientOptions:{apiHost:'localhost:3003',apiKey:'test-key'},client:platform.client,
      confirm:async()=>true,runBuild:async()=>{mkdirSync(join(root,'dist'),{recursive:true});writeFileSync(join(root,'dist/worker.mjs'),"export default {fetch(){return new Response('ok')}};");},
      fetchPublic:(async()=>Response.json({ok:true})) as unknown as typeof fetch,sleep:async()=>undefined});
    expect(result.status).toBe('ACTIVE');
    expect(result.artifact).toEqual(uploaded!);
    expect(result.artifact.contentSha256).not.toBe(baseIdentity!.contentSha256);
    expect(result.artifact.sizeBytes).not.toBe(baseIdentity!.sizeBytes);
    expect(platform.state.deployments[0].artifactId).toBe(uploaded!.id);
    expect(platform.calls.uploadArtifact).toBe(1);expect(platform.calls.deploy).toBe(1);
  });
  test('records configured required Secret names in deployment input',async()=>{
    const root=fixture({secrets:['APP_TOKEN']}),platform=fakePlatform({secrets:['APP_TOKEN']});
    const deploy=platform.client.deployWorker.bind(platform.client);let required:unknown;
    platform.client.deployWorker=async(...args)=>{required=args[2].requiredSecrets;return deploy(...args);};
    await pushWorkerProject({cwd:root,environment:'preview',clientOptions:{apiHost:'localhost:3003',apiKey:'test-key'},client:platform.client,
      confirm:async()=>true,runBuild:async()=>{mkdirSync(join(root,'dist'),{recursive:true});writeFileSync(join(root,'dist/worker.mjs'),"export default {fetch(){return new Response('ok')}};");},
      fetchPublic:(async()=>Response.json({ok:true})) as unknown as typeof fetch,sleep:async()=>undefined});
    expect(required).toEqual(['APP_TOKEN']);
  });
  test("passes only the explicit retention quote version to resource creation and deployment", async () => {
    const root=fixture({resources:[{type:"kv_namespace",bindingName:"STATE"}]});
    const platform=fakePlatform();
    const resources:unknown[]=[];const deployments:unknown[]=[];
    const create=platform.client.createWorkerResource.bind(platform.client);
    const deploy=platform.client.deployWorker.bind(platform.client);
    platform.client.createWorkerResource=async(...args)=>{resources.push(args[3].retentionPriceVersion);return create(...args)};
    platform.client.deployWorker=async(...args)=>{deployments.push(args[2].retentionPriceVersion);return deploy(...args)};
    await pushWorkerProject({cwd:root,environment:"preview",clientOptions:{apiHost:"localhost:3003",apiKey:"test-key"},client:platform.client,retentionPriceVersion:"accepted-v1",confirm:async()=>true,runBuild:async()=>{mkdirSync(join(root,"dist"),{recursive:true});writeFileSync(join(root,"dist/worker.mjs"),"export default {fetch(){return new Response('ok')}};");},fetchPublic:(async()=>Response.json({ok:true})) as unknown as unknown as typeof fetch,sleep:async()=>undefined});
    expect(resources).toEqual(["accepted-v1"]);
    expect(deployments).toEqual(["accepted-v1"]);
  });
  test("passes D1 location and replication from the project without inventing defaults", async () => {
    const root = fixture({
      resources: [
        {
          type: "d1_database",
          bindingName: "DB",
          location: "apac",
          readReplication: "disabled",
        },
      ],
    });
    const platform = fakePlatform();
    const inputs: Array<Record<string, unknown>> = [];
    const create = platform.client.createWorkerResource.bind(platform.client);
    platform.client.createWorkerResource = async (...args) => {
      inputs.push(args[3]);
      return create(...args);
    };
    await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(
          join(root, "dist/worker.mjs"),
          "export default {fetch(){return new Response('ok')}};",
        );
      },
      fetchPublic: (async () =>
        Response.json({ ok: true })) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(inputs).toEqual([
      {
        type: "d1_database",
        bindingName: "DB",
        location: "apac",
        readReplication: "disabled",
      },
    ]);
  });
  test("recovers uncertain writes, hides credentials from build, waits ACTIVE, and is repeatable", async () => {
    const root = fixture({
      resources: [{ type: "kv_namespace", bindingName: "STATE" }],
      buildCommand: "node build.mjs # " + "native build option ".repeat(500),
    });
    writeFileSync(
      join(root, "build.mjs"),
      `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/worker.mjs", "export default { async fetch() { return new Response('ok') } };\\n");
writeFileSync("observed-key.txt", process.env.XAPI_KEY || "");
`,
    );
    process.env.XAPI_KEY = "must-not-reach-build";
    const platform = fakePlatform({ failUncertainWrites: true });
    const publicRequests: Array<{ url: string; headers: Headers }> = [];
    const fetchPublic = (async (input, init) => {
      publicRequests.push({
        url: String(input),
        headers: new Headers(init?.headers),
      });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const planViews: unknown[] = [];
    const first = await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      onPlan: (plan) => planViews.push(plan),
      fetchPublic,
      sleep: async () => undefined,
    });
    expect(first.status).toBe("ACTIVE");
    expect(first.worker).toEqual({
      id: workerId,
      created: true,
      configLinked: true,
    });
    expect(loadWorkerProject(root).config.workerId).toBe(workerId);
    expect(readFileSync(join(root, "observed-key.txt"), "utf8")).toBe("");
    expect(first.resources.created).toEqual(["STATE"]);
    expect(first.deployment.status).toBe("ACTIVE");
    expect(first.inspection.mode).toBe("READ_ONLY");
    expect(first.inspection.environment.status).toBe("ACTIVE");
    expect(first.commands.inspect).toContain(`inspect ${workerId}`);
    expect(first.health.url).toBe(
      "https://push-agent.example.test/w/agent/preview/health",
    );
    expect(publicRequests[0].headers.has("XAPI-KEY")).toBe(false);
    expect(publicRequests[0].headers.has("Authorization")).toBe(false);
    expect(platform.calls).toEqual({
      createWorker: 1,
      updateBudget: 0,
      createResource: 1,
      uploadArtifact: 1,
      deploy: 1,
    });

    const second = await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      fetchPublic,
      sleep: async () => undefined,
    });
    expect(second.status).toBe("ACTIVE");
    expect(second.worker.created).toBe(false);
    expect(second.resources).toEqual({ created: [], unchanged: ["STATE"] });
    expect(platform.calls).toEqual({
      createWorker: 1,
      updateBudget: 0,
      createResource: 1,
      uploadArtifact: 1,
      deploy: 1,
    });
    expect(planViews).toHaveLength(1);
  });

  test("interactive bootstrap validates the build before saving prerequisites, then stops for a missing Secret", async () => {
    const root = fixture({ secrets: ["MODEL_KEY"] });
    const platform = fakePlatform();
    let buildCalls = 0;
    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => true,
        runBuild: async () => {
          buildCalls += 1;
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      });
    } catch (error) {
      caught = error as WorkerPushError;
    }
    expect(caught).toBeInstanceOf(WorkerPushError);
    expect(caught?.message).toContain("required Secrets are missing");
    expect(caught?.recovery.missingSecrets).toEqual(["MODEL_KEY"]);
    expect(JSON.stringify(caught?.recovery)).toContain(
      `secrets set ${workerId} MODEL_KEY`,
    );
    expect(buildCalls).toBe(1);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
    expect(loadWorkerProject(root).config.workerId).toBe(workerId);
    expect(caught?.recovery.batchCommand).toBe(
      `xapi workers secrets apply ${workerId} --env preview --env-file .env.worker`,
    );
    platform.state.secrets.push({ bindingName: "MODEL_KEY", version: 1 });
    const resumed = await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      nonInteractive: true,
      runBuild: async () => undefined,
      fetchPublic: (async () => Response.json({ ok: true })) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(resumed.status).toBe("ACTIVE");
    expect(platform.calls.createWorker).toBe(1);
    expect(platform.calls.uploadArtifact).toBe(1);
    expect(platform.calls.deploy).toBe(1);
  });

  test("updates a project without deleting or silently binding unrelated remote-only resources", async () => {
    const root = fixture({ linked: true });
    const platform = fakePlatform({ exists: true });
    platform.state.resources.push({
      id: "resource-old-db",
      bindingName: "OLD_DB",
      type: "D1_DATABASE",
      status: "ACTIVE",
    });
    let confirmations = 0;
    let deployedBindings: string[] | undefined;
    const deploy = platform.client.deployWorker;
    platform.client.deployWorker = async (...args) => { deployedBindings = args[2].resourceIds as string[]; return deploy(...args); };
    await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => {
          confirmations += 1;
          return true;
        },
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
        fetchPublic: (async () => Response.json({ ok: true })) as unknown as unknown as typeof fetch,
        sleep: async () => undefined,
    });
    expect(confirmations).toBe(1);
    expect(platform.state.resources).toHaveLength(1);
    expect(platform.state.resources[0].id).toBe("resource-old-db");
    expect(platform.state.deployments[0].resourceIds).toEqual([]);
    expect(platform.calls.deploy).toBe(1);
  });

  test.each(["build", "confirmation"])("rejects JSON edits during %s before remote mutations", async (phase) => {
    const root = fixture({ linked: true });
    const platform = fakePlatform({ exists: true });
    const edit = () => {
      const path = join(root, "xapi.worker.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.environments.preview.dailyBudgetUsd = 0.5;
      writeFileSync(path, JSON.stringify(config));
    };
    await expect(pushWorkerProject({
      cwd: root, environment: "preview",
      clientOptions: {apiHost:"localhost:3003", apiKey:"test-key"}, client: platform.client,
      runBuild: async () => {
        mkdirSync(join(root,"dist"), {recursive:true});
        writeFileSync(join(root,"dist/worker.mjs"), "export default {fetch(){return new Response('ok')}}");
        if (phase === "build") edit();
      },
      confirm: async () => { if (phase === "confirmation") edit(); return true; },
    })).rejects.toThrow("configuration changed");
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
    expect(platform.calls.createWorker).toBe(0);
  });

  test("rejects a deployment published while the user reviewed the plan before resource writes", async () => {
    const root = fixture({linked:true, resources:[{type:"kv_namespace",bindingName:"STATE"}]});
    const platform = fakePlatform({exists:true});
    await expect(pushWorkerProject({
      cwd:root, environment:"preview", client:platform.client,
      clientOptions:{apiHost:"localhost:3003",apiKey:"test-key"},
      runBuild:async()=>{
        mkdirSync(join(root,"dist"),{recursive:true});
        writeFileSync(join(root,"dist/worker.mjs"),"export default {fetch(){return new Response('ok')}}");
      },
      confirm:async()=>{
        platform.state.deployments.push({id:"newer-deployment",status:"ACTIVE",environment:"preview"});
        return true;
      },
    })).rejects.toThrow("changed");
    expect(platform.calls.createResource).toBe(0);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });

  test("non-interactive mode fails a missing-Secret plan before any mutation", async () => {
    const root = fixture({ secrets: ["MODEL_KEY"] });
    const platform = fakePlatform();
    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        nonInteractive: true,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      });
    } catch (error) { caught = error as WorkerPushError; }
    expect(caught?.message).toContain("requires Secret setup");
    expect(caught?.recovery.missingSecrets).toEqual(["MODEL_KEY"]);
    expect(caught?.recovery.setup).toEqual({command:"xapi",args:["workers","create","--config",join(root,"xapi.worker.json")]});
    expect(platform.calls.createWorker).toBe(0);
    expect(loadWorkerProject(root).config.workerId).toBeUndefined();
  });

  test("a declined interactive plan performs no mutation", async () => {
    const root = fixture();
    const platform = fakePlatform();
    await expect(
      pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => false,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      }),
    ).rejects.toThrow("cancelled");
    expect(platform.calls.createWorker).toBe(0);
    expect(loadWorkerProject(root).config.workerId).toBeUndefined();
  });

  test("does not overwrite a concurrently edited project after remote creation", async () => {
    const root = fixture();
    const platform = fakePlatform();
    const originalCreate = platform.client.createWorker.bind(platform.client);
    platform.client.createWorker = async (...args) => {
      const created = await originalCreate(...args);
      const path = join(root, "xapi.worker.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.worker.description = "concurrent edit";
      writeFileSync(path, JSON.stringify(config, null, 2));
      return created;
    };
    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => true,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      });
    } catch (error) {
      caught = error as WorkerPushError;
    }
    expect(caught?.message).toContain("changed concurrently");
    expect(caught?.recovery.workerId).toBe(workerId);
    const config = JSON.parse(
      readFileSync(join(root, "xapi.worker.json"), "utf8"),
    );
    expect(config.worker.description).toBe("concurrent edit");
    expect(config.workerId).toBeUndefined();
  });

  test("accepts the named default export emitted by esbuild", async () => {
    const root = fixture({ linked: true });
    const platform = fakePlatform({ exists: true });
    const result = await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(
          join(root, "dist/worker.mjs"),
          `const index_default = { async fetch() { return new Response("ok") } };\nexport { index_default as default };\n`,
        );
      },
      fetchPublic: (async () =>
        Response.json({ ok: true })) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(result.status).toBe("ACTIVE");
    expect(platform.calls.uploadArtifact).toBe(1);
    expect(platform.calls.deploy).toBe(1);
  });

  test("applies declared environment placement before preview deployment", async () => {
    const root = fixture({ linked: true });
    const path = join(root, "xapi.worker.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.environments.preview.defaultResourceLocation = "apac";
    config.environments.preview.placementMode = "smart";
    writeFileSync(path, JSON.stringify(config));
    const platform = fakePlatform({ exists: true });
    let update: Record<string, unknown> | undefined;
    platform.client.updateWorkerEnvironment = async (_options, _id, _environment, input) => {
      update = input;
      return input;
    };
    await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "dist/worker.mjs"), "export default {};");
      },
      fetchPublic: (async () =>
        Response.json({ ok: true })) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(update).toEqual({
      dailyBudgetUsd: 0.25,
      defaultResourceLocation: "apac",
      placementMode: "smart",
    });
  });

  test("lost Artifact and deployment responses reconcile existing receipts without repeating either write", async () => {
    const root = fixture({ linked: true });
    const platform = fakePlatform({ exists: true });
    const upload = platform.client.uploadWorkerArtifact.bind(platform.client);
    const deploy = platform.client.deployWorker.bind(platform.client);
    let uploadAttempts = 0;
    let deployAttempts = 0;
    platform.client.uploadWorkerArtifact = async (...args) => {
      uploadAttempts += 1;
      const result = await upload(...args);
      if (uploadAttempts === 1) throw new HttpError(500, "lost artifact response");
      return result;
    };
    platform.client.deployWorker = async (...args) => {
      deployAttempts += 1;
      const result = await deploy(...args);
      if (deployAttempts === 1) throw new HttpError(500, "lost deployment response");
      return result;
    };
    const options = {
      cwd: root,
      environment: "preview" as const,
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(
          join(root, "dist/worker.mjs"),
          `export default { async fetch() { return new Response("ok") } };\n`,
        );
      },
      fetchPublic: (async () =>
        Response.json({ ok: true })) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    };
    expect((await pushWorkerProject(options)).status).toBe("ACTIVE");
    expect(deployAttempts).toBe(1);
    const result = await pushWorkerProject(options);
    expect(result.status).toBe("ACTIVE");
    expect(uploadAttempts).toBe(1);
    expect(deployAttempts).toBe(1);
    expect(platform.calls.uploadArtifact).toBe(1);
    expect(platform.calls.deploy).toBe(1);
  });

  test.each(["legacy-race", "pending", "old-api", "delayed-ready"] as const)("recovers owned immutable confirmation safely: %s", async mode => {
    const root=fixture({linked:true});
    const configPath=join(root,'xapi.worker.json');
    const config=JSON.parse(readFileSync(configPath,'utf8'));
    config.build={command:'fake-build',output:'dist',main:'worker.mjs'};
    writeFileSync(configPath,JSON.stringify(config));
    const platform=fakePlatform({exists:true});
    let prepared:ReturnType<typeof workerArtifactDirectUpload>;
    let immutable:{id:string;workerId:string;idempotencyKey:string;contentSha256:string;sizeBytes:number};
    let host='';let prepares=0,confirms=0,puts=0,statusReads=0;
    let confirming=false;
    let releaseCommit!:()=>void;
    const commitBarrier=new Promise<void>(resolve=>{releaseCommit=resolve;});
    let confirmation:Promise<void>|undefined;
    const keys:string[]=[];
    const json=(value:unknown)=>Response.json(value);
    const page=(cursor:number)=>{
      const files=[...prepared.files].slice(cursor,cursor+128).map(([sha256,bytes])=>({sha256,size:bytes.length,
        url:host+'/object/'+sha256,headers:{'x-amz-checksum-sha256':Buffer.from(sha256,'hex').toString('base64')}}));
      return {uploadId:'same-owned-session',expiresAt:new Date(Date.now()+900000).toISOString(),files,
        nextCursor:cursor+files.length<prepared.files.size?cursor+files.length:null};
    };
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
      const path=new URL(req.url).pathname+new URL(req.url).search;
      const body=Buffer.from(await req.arrayBuffer());
      if(path.startsWith('/object/')) {
        puts++;const sha256=path.split('/').at(-1)!;
        expect(req.headers.get('xapi-key')??undefined).toBeUndefined();
        expect(body.equals(prepared.files.get(sha256)!)).toBe(true);return new Response();
      }
      if(path.endsWith('/status')) {
        statusReads++;
        if(mode==='old-api'){return new Response(null,{status:404});}
        if(mode==='delayed-ready'&&statusReads===2){releaseCommit();await confirmation;}
        return json({uploadId:'same-owned-session',status:confirming?'UPLOADING':'READY',
          ...(!confirming?{artifact:immutable}:{})});
      }
      if(path.endsWith('/confirm')) {
        confirms++;confirming=true;
        confirmation=commitBarrier.then(()=>{platform.state.artifacts.push(immutable);confirming=false;});
        return new Response('simulated lost confirmation response',{status:502});
      }
      if(req.method==='POST') {
        prepares++;keys.push(JSON.parse(body.toString()).idempotencyKey);
        if(prepares===2)expect(confirming).toBe(true);
        return json(page(0));
      }
      const cursor=Number(new URL(path,host).searchParams.get('cursor'));
      if(mode==='legacy-race'&&prepares===2&&cursor===128) {
        // First confirmation's transaction wins after prepare reused the session.
        releaseCommit();await confirmation;
        return json({...page(cursor),files:[],nextCursor:null});
      }
      return json(page(cursor));
    }});
    host='http://127.0.0.1:'+server.port;
    platform.client.uploadWorkerArtifact=async(_options,_id,input)=>{
      platform.calls.uploadArtifact++;prepared=workerArtifactDirectUpload(input);
      immutable={id:'first-confirmation-artifact',workerId,idempotencyKey:input.idempotencyKey,...prepared.identity};
      const apiUrl=host+'/api/v1/workers/'+workerId+'/artifact-uploads';
      const headers={'XAPI-KEY':'test-key','Content-Type':'application/json'};
      if(mode==='legacy-race'&&platform.calls.uploadArtifact===1) {
        // Preserve the old client's protocol behavior to reproduce its retry race.
        let oldPage=await (await fetch(apiUrl,{method:'POST',headers,body:JSON.stringify(prepared.input)})).json() as ReturnType<typeof page>;
        while(true) {
          for(const file of oldPage.files)await fetch(file.url,{method:'PUT',body:new Uint8Array(prepared.files.get(file.sha256)!),headers:file.headers});
          if(oldPage.nextCursor===null)break;
          oldPage=await (await fetch(apiUrl+'/same-owned-session?cursor='+oldPage.nextCursor,{headers})).json() as ReturnType<typeof page>;
        }
        const response=await fetch(apiUrl+'/same-owned-session/confirm',{method:'POST',headers});
        throw new HttpError(response.status,'simulated legacy confirmation transport failure');
      }
      return nativeWorkerUpload(input,apiUrl,headers);
    };
    try {
      const pushOptions={cwd:root,environment:'preview' as const,
        clientOptions:{apiHost:'localhost:3003',apiKey:'test-key'},client:platform.client,confirm:async()=>true,
        runBuild:async()=>{
          mkdirSync(join(root,'dist'),{recursive:true});
          writeFileSync(join(root,'dist/worker.mjs'),'export default {fetch(){return new Response("ok")}}');
          for(let i=0;i<256;i++)writeFileSync(join(root,`dist/chunk-${i}.txt`),`distinct ${i}`);
        },fetchPublic:(async()=>new Response('ok')) as unknown as typeof fetch,sleep:async()=>undefined};
      if(mode==='pending'||mode==='old-api') {
        const failure=await pushWorkerProject(pushOptions).catch(error=>error as WorkerPushError);
        expect(failure).toBeInstanceOf(WorkerPushError);
        expect((failure as WorkerPushError).recovery).toMatchObject({errorCode:'worker_artifact_confirmation_pending',
          uploadId:'same-owned-session',status:mode==='pending'?'UPLOADING':'UNAVAILABLE',firstFailure:{type:'HttpError',status:502}});
        expect({prepares,confirms,puts,statusReads}).toEqual({prepares:1,confirms:1,puts:257,statusReads:mode==='pending'?5:1});
        expect(platform.calls.uploadArtifact).toBe(1);expect(platform.calls.deploy).toBe(0);
        expect(platform.state.artifacts).toHaveLength(0);
        releaseCommit();await confirmation;
      }
      const result=await pushWorkerProject(pushOptions);
      expect(result.artifact).toEqual({id:immutable!.id,contentSha256:immutable!.contentSha256,sizeBytes:immutable!.sizeBytes});
      expect(prepared!.files.size).toBe(257);
      expect({prepares,confirms,puts,statusReads}).toEqual(mode==='legacy-race'
        ?{prepares:2,confirms:1,puts:385,statusReads:1}
        :(mode==='pending'||mode==='old-api')?{prepares:1,confirms:1,puts:257,statusReads:mode==='pending'?5:1}:{prepares:1,confirms:1,puts:257,statusReads:2});
      if(mode==='legacy-race')expect(keys[0]).toBe(keys[1]);
      expect(platform.state.artifacts).toHaveLength(1);
      expect(platform.calls.deploy).toBe(1);expect(platform.state.deployments[0].artifactId).toBe(immutable!.id);
    } finally {
      releaseCommit();
      server.stop(true);
    }
  },30_000);

  test("a new explicit push follows native confirmation without replaying the failed operation", async () => {
    const root = fixture({linked:true});
    const platform = fakePlatform({exists:true});
    const options = {cwd:root,environment:'preview' as const,
      clientOptions:{apiHost:'localhost:3003',apiKey:'test-key'},client:platform.client,
      confirm:async()=>true,runBuild:async()=>{
        mkdirSync(join(root,'dist'),{recursive:true});
        writeFileSync(join(root,'dist/worker.mjs'),"export default {fetch(){return new Response('ok')}};");
      },fetchPublic:(async()=>Response.json({ok:true})) as unknown as typeof fetch,sleep:async()=>undefined};
    await pushWorkerProject(options);
    const original=platform.state.deployments[0];
    original.status='FAILED';
    original.outcome={operationId:'old-operation',providerEffect:'UNCONFIRMED'};
    let observed=false;
    const get=platform.client.getWorker.bind(platform.client);
    platform.client.getWorker=async(...args)=>{
      if(platform.calls.deploy===1)platform.state.deploymentReads=-100;
      return get(...args);
    };
    platform.client.recoverWorkerControlOperation=async(_options,_worker,id)=>{
      expect(id).toBe('old-operation');observed=true;
      original.outcome={operationId:'old-operation',providerEffect:'ALL_WRITES_CONFIRMED',observation:{status:'MATCH'}};
      return {};
    };
    const deploy=platform.client.deployWorker.bind(platform.client);
    platform.client.deployWorker=async(...args)=>{
      expect(observed).toBe(true);
      const result=await deploy(...args);
      (result as Record<string,unknown>).id='deployment-new';
      platform.state.deployments.unshift(platform.state.deployments.pop()!);
      platform.state.deploymentReads=0;
      return result;
    };
    const next=await pushWorkerProject(options);
    expect(next.status).toBe('ACTIVE');
    expect(platform.calls.deploy).toBe(2);
    expect(platform.calls.uploadArtifact).toBe(1);
    expect(platform.state.deployments[0].idempotencyKey).not.toBe(original.idempotencyKey);
    expect(original.status).toBe('FAILED');
  });

  test("reports the failed build command and recovery when its executable is missing", async () => {
    const root = fixture({
      linked: true,
      buildCommand: "missing-package-manager-that-does-not-exist run build",
    });
    const platform = fakePlatform({ exists: true });
    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => true,
      });
    } catch (error) {
      caught = error as WorkerPushError;
    }
    expect(caught?.message).toContain("required executable was not found");
    expect(caught?.recovery.buildCommand).toBe(
      "missing-package-manager-that-does-not-exist run build",
    );
    expect(caught?.recovery.next).toContain("Install the package manager");
    expect(caught?.recovery.remoteChangesApplied).toBe(false);
    expect(platform.calls.createWorker).toBe(0);
    expect(platform.calls.createResource).toBe(0);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });

  test("rejects a single-file output with an unresolved import before upload", async () => {
    const root = fixture({ linked: true });
    const platform = fakePlatform({ exists: true });
    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => true,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            `import helper from "./chunk.mjs"; export default helper;`,
          );
        },
      });
    } catch (error) {
      caught = error as WorkerPushError;
    }
    expect(caught).toBeInstanceOf(WorkerPushError);
    expect(caught?.message).toContain("imports that are not in the Artifact");
    expect(caught?.recovery).toEqual(
      expect.objectContaining({ remoteChangesApplied: false }),
    );
    expect(platform.calls.createWorker).toBe(0);
    expect(platform.calls.createResource).toBe(0);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });

  test("diagnoses a stale control-plane ingress when bundle upload returns 413", async () => {
    const root = fixture({ linked: true });
    const configPath = join(root, "xapi.worker.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.build = { command: "fake-build", output: "dist", main: "worker.mjs" };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const platform = fakePlatform({ exists: true });
    platform.client.uploadWorkerArtifact = async () => {
      throw new HttpError(413, "Request Entity Too Large");
    };

    let caught: WorkerPushError | undefined;
    try {
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
        client: platform.client,
        confirm: async () => true,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            'import "./chunk.mjs"; export default {};',
          );
          writeFileSync(join(root, "dist/chunk.mjs"), "export {};");
        },
      });
    } catch (error) {
      caught = error as WorkerPushError;
    }

    expect(caught?.message).toContain("complete-project upload");
    expect(caught?.recovery).toEqual(
      expect.objectContaining({
        workerId,
        resourcesPreserved: true,
        errorCode: "worker_artifact_ingress_too_small",
        expectedIngressLimitMiB: 128,
      }),
    );
    expect(platform.calls.deploy).toBe(0);
  });

  test("uploads a code-split directory as one immutable Artifact", async () => {
    const root = fixture({ linked: true });
    const configPath = join(root, "xapi.worker.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.build = {
      command: "fake-build",
      output: "dist",
      main: "worker.mjs",
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const platform = fakePlatform({ exists: true });
    let uploadInput: Record<string, unknown> | undefined;
    const upload = platform.client.uploadWorkerArtifact;
    platform.client.uploadWorkerArtifact = async (...args) => {
      uploadInput = args[2];
      return upload(...args);
    };

    const result = await pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(
          join(root, "dist/worker.mjs"),
          `import { message } from "./chunk.mjs"; export default { fetch() { return new Response(message) } };`,
        );
        writeFileSync(
          join(root, "dist/chunk.mjs"),
          `export const message = "ok";`,
        );
      },
      fetchPublic: (async () => new Response("ok")) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    expect(result.status).toBe("ACTIVE");
    expect(uploadInput).not.toHaveProperty("moduleCode");
    expect(uploadInput?.bundle).toEqual(
      expect.objectContaining({
        version: 1,
        mainModule: "worker.mjs",
        modules: expect.arrayContaining([
          expect.objectContaining({ path: "worker.mjs" }),
          expect.objectContaining({ path: "chunk.mjs" }),
        ]),
      }),
    );
    expect(platform.calls.uploadArtifact).toBe(1);
    expect(platform.calls.deploy).toBe(1);
  });
});

describe("deployment quote preflight", () => {
  function setup(linked = false) {
    const root = fixture({ linked, resources: [{ type: "kv_namespace", bindingName: "STATE" }] });
    const platform = fakePlatform({ exists: linked });
    const quotePaths: string[] = [];
    platform.client.workerRetention = async (_options, _id, environment, path = "") => {
      expect(environment).toBe("preview");
      quotePaths.push(path);
      return path ? { priceVersion: "price-v2", freezeUsd: "0.10" } : { enabled: true, holds: [] };
    };
    const options = {
      cwd: root, environment: "preview" as const,
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client, confirm: async () => true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "dist/worker.mjs"), "export default {fetch(){return new Response('ok')}};");
      },
      fetchPublic: (async () => {
        return Response.json({ ok: true });
      }) as unknown as unknown as typeof fetch,
      sleep: async () => undefined,
    };
    return { root, platform, quotePaths, options };
  }

  test("first deployment and new resources do not require selecting a retention product", async () => {
    const { root, platform, quotePaths, options } = setup();
    const first = await pushWorkerProject(options);
    expect(first.status).toBe("ACTIVE");
    expect(quotePaths).toEqual([]);
    expect(platform.calls.createResource).toBe(1);
    expect(platform.calls.deploy).toBe(1);
    expect(loadWorkerProject(root).config.workerId).toBe(workerId);
    expect((await pushWorkerProject(options)).status).toBe("ACTIVE");
    expect(platform.calls.deploy).toBe(1);
    expect(quotePaths).toEqual([]);
  });

  test("an informational quote outage cannot gate deployment", async () => {
    const { platform, options } = setup();
    platform.client.workerRetention = async () => { throw new HttpError(503,"quote unavailable"); };
    expect((await pushWorkerProject(options)).status).toBe("ACTIVE");
  });

  test("server insufficient funds propagate after its atomic admission without write replay", async () => {
    const { platform, quotePaths, options } = setup();
    let attempts = 0;
    platform.client.createWorkerResource = async () => {
      attempts++;
      throw new HttpError(402,"insufficient_account_balance");
    };
    await expect(pushWorkerProject(options)).rejects.toThrow("insufficient_account_balance");
    expect(attempts).toBe(1);
    expect(quotePaths).toEqual([]);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });

  test("explicit server quote rejection propagates without automatically accepting or retrying", async () => {
    const { platform, options } = setup();
    let attempts = 0;
    platform.client.createWorkerResource = async (_options, _id, _env, input) => {
      attempts++;
      expect(input.retentionPriceVersion).toBe("price-v2");
      throw new HttpError(409, "retention_quote_acceptance_required");
    };
    await expect(pushWorkerProject({ ...options, retentionPriceVersion: "price-v2" })).rejects.toThrow("retention_quote_acceptance_required");
    expect(attempts).toBe(1);
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });

  test("explicit push after a safe deployment quote failure reuses the artifact but sends a stable new attempt", async () => {
    const { platform, options } = setup();
    const posts: Record<string, unknown>[] = [];
    platform.client.deployWorker = async (_options, _id, input) => {
      posts.push(input);
      platform.calls.deploy++;
      const failed = posts.length === 1;
      const receipt = { ...input, id: failed ? "failed-deployment" : "retry-deployment", environmentId: "env-preview",
        status: failed ? "FAILED" : "ACTIVE", providerResult: { controlOperationId: "failed-operation" },
        ...(failed ? { errorCode: "worker_control_cancelled_before_dispatch", outcome: {
          operationId: "failed-operation", execution: "FAILED", providerEffect: "NOT_DISPATCHED",
          steps: [{ id: "upload", state: "SKIPPED", evidence: null }], supersededBy: null, observation: null,
        } } : {}) };
      platform.state.deployments.push(receipt);
      if (failed) throw new HttpError(409, "retention_quote_acceptance_required");
      return receipt;
    };
    const quoted = { ...options, retentionPriceVersion: "price-v2" };
    await expect(pushWorkerProject(quoted)).rejects.toThrow("retention_quote_acceptance_required");
    expect(posts).toHaveLength(1);
    expect((await pushWorkerProject(quoted)).status).toBe("ACTIVE");
    expect(posts).toHaveLength(2);
    expect(posts[1].artifactId).toBe(posts[0].artifactId);
    expect(posts[1].idempotencyKey).not.toBe(posts[0].idempotencyKey);
    expect(posts[1].retentionPriceVersion).toBe("price-v2");
    expect(platform.calls.uploadArtifact).toBe(1);
    expect((await pushWorkerProject(options)).deployment.id).toBe("retry-deployment");
    expect(posts).toHaveLength(2);
  });

  test("cancelled resource remains blocked with an actionable same-binding hint and no write", async () => {
    const { platform, options } = setup(true);
    platform.state.resources.push({ id: "original-resource", bindingName: "STATE", type: "KV_NAMESPACE", status: "ERROR",
      errorCode: "worker_control_cancelled_before_dispatch", providerResourceId: null });
    let failure: unknown;
    try { await pushWorkerProject({ ...options, retentionPriceVersion: "price-v2" }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorkerPushError);
    expect(JSON.stringify((failure as WorkerPushError).recovery.details)).toContain(`resources create ${workerId} --env preview --type kv --binding STATE`);
    expect(platform.calls).toEqual({ createWorker: 0, updateBudget: 0, createResource: 0, uploadArtifact: 0, deploy: 0 });
    expect(platform.state.resources[0].id).toBe("original-resource");
  });
});

describe("R2 readiness during push", () => {
  const desired = [{ type: "r2_bucket" as const, bindingName: "FILES" }];
  const clientOptions = { apiHost: "localhost:3003", apiKey: "test-key" };
  function pending() {
    return {
      id: "same-resource",
      providerResourceId: "same-bucket",
      bindingName: "FILES",
      type: "R2_BUCKET",
      status: "PROVISIONING",
      errorCode: "R2_EVENT_CAPTURE_NOT_READY",
    };
  }
  test.each(["worker_control_cancelled_before_dispatch", "provider_timeout"])(
    "a new push explicitly retries %s using the same R2 binding",
    async (errorCode) => {
      const root = fixture({ linked: true, resources: desired });
      const platform = fakePlatform({ exists: true });
      platform.state.resources.push({
        ...pending(),
        status: "ERROR",
        providerResourceId: null,
        errorCode,
        config: { controlOperation: { operationId: "original-create" } },
      });
      let creates = 0;
      platform.client.createWorkerResource = async (
        _api,
        _id,
        environment,
        input,
      ) => {
        creates++;
        expect(environment).toBe("preview");
        expect(input.bindingName).toBe("FILES");
        platform.state.resources[0] = {
          ...pending(),
          status: "ACTIVE",
          errorCode: null,
        };
        return platform.state.resources[0];
      };
      await pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions,
        client: platform.client,
        nonInteractive: true,
        sleep: async () => {},
        fetchPublic: (async () => new Response("ok")) as unknown as typeof fetch,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      });
      expect(creates).toBe(1);
      expect(platform.state.resources).toHaveLength(1);
      expect(platform.calls.deploy).toBe(1);
    },
  );
  test.each([true, false])(
    "R2 retry keeps identity without client quote gating: existing=%s",
    async (held) => {
      const root = fixture({ linked: true, resources: desired }),
        platform = fakePlatform({ exists: true });
      platform.state.resources.push({
        ...pending(),
        config: { controlOperation: { operationId: "original" } },
      });
      const quotes: string[] = [];
      platform.client.workerRetention = async (_api, _id, _env, path = "") => {
        if (path) {
          quotes.push(path);
          return { priceVersion: "price-v1", freezeUsd: "0.03" };
        }
        return {
          enabled: true,
          holds: [
            {
              resourceType: "WORKER",
              resourceKey: "worker:env-preview",
              releasedAt: null,
            },
            ...(held
              ? [
                  {
                    resourceType: "R2_BUCKET",
                    resourceKey: "same-resource",
                    releasedAt: null,
                  },
                ]
              : []),
          ],
        };
      };
      platform.client.createWorkerResource = async () => {
        platform.state.resources[0] = { ...pending(), status: "ACTIVE" };
        return platform.state.resources[0];
      };
      const options = {
        cwd: root,
        environment: "preview" as const,
        clientOptions,
        client: platform.client,
        nonInteractive: true,
        sleep: async () => {},
        fetchPublic: (async () => new Response("ok")) as unknown as typeof fetch,
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
      };
      await expect(pushWorkerProject(options)).resolves.toMatchObject({status:"ACTIVE"});
      expect(quotes).toEqual([]);
      expect(platform.state.resources).toHaveLength(1);
      expect(platform.state.resources[0].id).toBe("same-resource");
    },
  );
  test.each([true, false])(
    "honors accepted-pending continuation instructions: %s",
    async (automaticProbeRetry) => {
      let row = pending(),
        calls = 0;
      const sleeps: number[] = [];
      const client = {
        listWorkerResources: async () => [row],
        createWorkerResource: async () => {
          calls++;
          if (calls === 2) row = { ...row, status: "ACTIVE" };
          return {
            ...row,
            initialization: {
              status: "PENDING",
              automaticProbeRetry,
              retryAfterSeconds: 65,
            },
          };
        },
      };
      const result = ensureManagedResources(
        client,
        clientOptions,
        workerId,
        "preview",
        desired,
        undefined,
        {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      if (automaticProbeRetry) {
        await expect(result).resolves.toEqual({
          created: [],
          unchanged: ["FILES"],
        });
        expect(sleeps).toEqual([65000]);
        expect(calls).toBe(2);
      } else {
        await expect(result).rejects.toThrow();
        expect(sleeps).toEqual([]);
        expect(calls).toBe(1);
      }
    },
  );
  test("does not retry a R2 resource being deleted", async () => {
    let calls = 0;
    const client = {
      listWorkerResources: async () => [
        {
          ...pending(),
          config: {
            controlOperation: { operationId: "original" },
            controlDeletionRequested: true,
          },
        },
      ],
      createWorkerResource: async () => {
        calls++;
        return {};
      },
    };
    await expect(
      ensureManagedResources(
        client,
        clientOptions,
        workerId,
        "preview",
        desired,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(0);
  });
  test("continues a completed probe against the same bucket and waits for real ACTIVE", async () => {
    let row: Record<string, unknown> | undefined;
    const calls: unknown[] = [],
      progress: string[] = [];
    const client = {
      listWorkerResources: async () => (row ? [row] : []),
      createWorkerResource: async (...args: unknown[]) => {
        calls.push(args);
        row = {
          ...pending(),
          ...(calls.length === 2 ? { status: "ACTIVE", errorCode: null } : {}),
        };
        if (calls.length === 1)
          throw new HttpError(
            503,
            JSON.stringify({
              code: "R2_EVENT_CAPTURE_NOT_READY",
              retryAfterSeconds: 5,
            }),
          );
        return row;
      },
    };
    expect(
      await ensureManagedResources(
        client,
        clientOptions,
        workerId,
        "preview",
        desired,
        "price-v1",
        { sleep: async () => {}, onProgress: (s) => progress.push(s) },
      ),
    ).toEqual({ created: ["FILES"], unchanged: [] });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(progress).toHaveLength(1);
  });
  test.each(["lost response", "exhausted", "changed identity"])(
    "does not replay or hide %s",
    async (reason) => {
      let row = pending(),
        calls = 0;
      const client = {
        listWorkerResources: async () => [row],
        createWorkerResource: async () => {
          calls++;
          if (reason === "lost response") throw new RequestTimeoutError(60_000);
          if (reason === "exhausted")
            throw new HttpError(
              503,
              JSON.stringify({
                code: "R2_EVENT_CAPTURE_NOT_READY",
                automaticProbeRetry: false,
              }),
            );
          row = { ...row, id: "replacement", status: "ACTIVE" };
          return row;
        },
      };
      await expect(
        ensureManagedResources(
          client,
          clientOptions,
          workerId,
          "preview",
          desired,
          "price-v1",
          { sleep: async () => {} },
        ),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    },
  );
  test("bounds pending continuation even with a non-advancing injected sleep", async () => {
    let calls = 0;
    const client = {
      listWorkerResources: async () => [pending()],
      createWorkerResource: async () => {
        calls++;
        return pending();
      },
    };
    await expect(
      ensureManagedResources(
        client,
        clientOptions,
        workerId,
        "preview",
        desired,
        "price-v1",
        { sleep: async () => {} },
      ),
    ).rejects.toMatchObject({
      recovery: {
        code: "R2_EVENT_CAPTURE_NOT_READY",
        status: "PENDING",
        resourceId: "same-resource",
      },
    });
    expect(calls).toBe(121);
  });
  test("plan allows a pending R2 continuation, but push never uploads until ready", async () => {
    const root = fixture({ linked: true, resources: desired });
    const platform = fakePlatform({ exists: true });
    platform.state.resources.push(pending());
    platform.client.createWorkerResource = async () => {
      throw new HttpError(
        503,
        JSON.stringify({
          code: "R2_EVENT_CAPTURE_NOT_READY",
          automaticProbeRetry: false,
        }),
      );
    };
    let plan: any;
    await expect(
      pushWorkerProject({
        cwd: root,
        environment: "preview",
        clientOptions,
        client: platform.client,
        nonInteractive: true,
        onPlan: (p) => {
          plan = p;
        },
        runBuild: async () => {
          mkdirSync(join(root, "dist"), { recursive: true });
          writeFileSync(
            join(root, "dist/worker.mjs"),
            "export default {fetch(){return new Response('ok')}};",
          );
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow("R2_EVENT_CAPTURE_NOT_READY");
    expect(plan.canApply).toBe(true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({
        operation: "UPDATE",
        kind: "resource",
        key: "FILES",
      }),
    );
    expect(platform.calls.uploadArtifact).toBe(0);
    expect(platform.calls.deploy).toBe(0);
  });
});


test("bootstrap handles Wrangler-only required Secrets before Artifact upload", async () => {
  const root=fixture();
  writeFileSync(join(root,"wrangler.jsonc"),JSON.stringify({name:"push-agent",secrets:{required:["WRANGLER_ONLY"]}}));
  const platform=fakePlatform();
  let caught: WorkerPushError|undefined;
  try {
    await pushWorkerProject({cwd:root,environment:"preview",clientOptions:{apiHost:"localhost:3003",apiKey:"test"},
      client:platform.client,confirm:async()=>true,runBuild:async()=>{
        mkdirSync(join(root,"dist"),{recursive:true});writeFileSync(join(root,"dist/worker.mjs"),"export default {fetch(){return new Response('ok')}}");
      }});
  } catch(error){caught=error as WorkerPushError;}
  expect(caught?.recovery.missingSecrets).toEqual(["WRANGLER_ONLY"]);
  expect(platform.calls.uploadArtifact).toBe(0);
  expect(platform.calls.deploy).toBe(0);
  expect(loadWorkerProject(root).config.workerId).toBe(workerId);
});

test("pushWorkerProject passes priorWorkerIds and never adopts an existing same-name Worker after a failed create", async () => {
  const root = fixture();
  const config = loadWorkerProject(root).config;
  const preexisting = { id: workerId, name: config.worker.name, slug: config.worker.slug };
  const platform = fakePlatform();
  let listCount = 0;
  platform.client.listWorkers = async () => {
    listCount += 1;
    // Plan sees no slug collision (race: another Worker with same name/slug appears before create)
    return listCount === 1 ? [] : [preexisting];
  };
  platform.client.createWorker = async () => {
    throw new HttpError(503, "creation result unavailable");
  };
  await expect(
    pushWorkerProject({
      cwd: root,
      environment: "preview",
      clientOptions: { apiHost: "localhost:3003", apiKey: "test-key" },
      client: platform.client,
      nonInteractive: true,
      runBuild: async () => {
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "dist/worker.mjs"), "export default {fetch(){return new Response('ok')}}");
      },
    }),
  ).rejects.toThrow("HTTP 503");
  expect(loadWorkerProject(root).config.workerId).toBeUndefined();
});
