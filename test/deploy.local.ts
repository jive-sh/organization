import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { BunServices } from "@effect/platform-bun";
import { Effect, Option, pipe, Redacted, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { makeFunctionReference } from "convex/server";
import { ConvexCliDeployer, DEPLOY_SETUP_DEFAULTS } from "jive-abstract-organization";
import manifest from "../package.json";
import { newClient, url } from "./harness";

// A real deploy runs the Convex CLI twice on a machine that queues commands behind a CPU limit.
setDefaultTimeout(180_000);

describe("organization deploy to a self-hosted server (the local backend)", () => {
  /**
   * The push `jive-organization cicd deploy` makes once Jive has handed over a self-hosted server's address and admin
   * key, with only the variables a deploy job has: no stray `CONVEX_*` one, and `.env.local` left as it was.
   */
  test("the deploy pushes the app and registers its workflows, and no one without the deployment's key or a token the server trusts can call any of it", async () => {
    const config = Schema.decodeUnknownSync(Schema.Struct({ adminKey: Schema.String }))(
      await Bun.file(new URL("../dist/.convex/local/default/config.json", import.meta.url)).json(),
    );
    const envBefore = await Bun.file(new URL("../dist/.env.local", import.meta.url)).text();
    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const deployer = new ConvexCliDeployer({
            spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            convex: fileURLToPath(new URL("../node_modules/.bin/convex", import.meta.url)),
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            base: Option.getOrThrow(Option.all({ PATH: Option.fromUndefinedOr(process.env["PATH"]), HOME: Option.fromUndefinedOr(process.env["HOME"]) })),
          });
          yield* Effect.gen(() =>
            deployer.deploy(
              { hosting: "selfHosted", url, adminKey: Redacted.make(config.adminKey) },
              {
                ...DEPLOY_SETUP_DEFAULTS,
                organization: manifest.jive.organization.name,
                githubOwner: { id: "1", login: "jive-sh" },
              },
            ),
          );
        }),
        Effect.provide(BunServices.layer),
      ),
    );
    // Every function over the organization's workflows: nobody without the deployment's key reaches any.
    const names = [
      "register",
      "registerOne",
      "registerDefinition",
      "remove",
      "setBudgets",
      "bindResources",
      "unbindResource",
      "unboundResources",
      "resourceRequirements",
      "createTask",
      "deliverResourceEvent",
      "moveToFront",
      "requeueTask",
      "setTaskFields",
      "task",
      "taskStatus",
      "counts",
      "installedWorkflows",
      "tasksAt",
      "stepStats",
      "workflow",
      "budgets",
      "spendingLimit",
      "recordSpendingReading",
      "take",
      "waiting",
      "reportModels",
      "complete",
      "findTasks",
      "prune",
      "stepRuns",
      "fail",
      "heartbeat",
      "timerTurnDue",
      "startSubWorkflowTasks",
      "subWorkflowTaskEnded",
      "sweepSubWorkflowTasks",
      "resourceOfRun",
      "callResource",
      "bindingImmutableIds",
      "modelGroups",
    ];
    const compute = ["prepare", "wake", "launch", "worker", "claim", "settle", "launched"];
    for (const path of [...names.map((name) => `workflows:${name}`), ...compute.map((name) => `computeLauncher:${name}`)]) {
      for (const call of [
        () => newClient().query(makeFunctionReference<"query">(path), {}),
        () => newClient().mutation(makeFunctionReference<"mutation">(path), {}),
        () => newClient().action(makeFunctionReference<"action">(path), {}),
      ])
        await expect(call()).rejects.toThrow("Could not find public function");
    }
    const sessionToken = "jive_org_unrecognized";
    // A member reads the workflows and their proposals; anyone else is refused, and no one but the deployment writes a proposal.
    for (const [path, args] of [
      ["workflowView:list", {}],
      ["workflowView:workflow", { workflow: "skillRefinement" }],
      ["workflowView:activityRuntime", { workflow: "skillRefinement", asOf: Date.now() }],
      ["workflowView:counts", { workflow: "computeCheck" }],
      ["workflowView:spendingLimit", {}],
      ["workflowView:workflowPause", {}],
      ["proposals:list", { workflow: "computeCheck" }],
      ["workflows:requirements", { workflow: "computeCheck" }],
    ] as const)
      await expect(
        newClient().query(makeFunctionReference<"query">(path), {
          ...args,
          sessionToken,
        }),
      ).rejects.toThrow("WorkflowAccessRefused");
    // Only an owner changes workflow controls.
    await expect(newClient().mutation(makeFunctionReference<"mutation">("workflowView:setSpendingLimit"), { sessionToken, limit: 0 })).rejects.toThrow(
      "WorkflowAccessRefused",
    );
    await expect(newClient().mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), { sessionToken, paused: true })).rejects.toThrow(
      "WorkflowAccessRefused",
    );
    await expect(
      newClient().mutation(makeFunctionReference<"mutation">("workflowView:setRunLimit"), { sessionToken, workflow: "computeCheck", limit: 2 }),
    ).rejects.toThrow("WorkflowAccessRefused");
    // Only a member lists or adds the comments on a workflow's diagram.
    const current = { workflow: "computeCheck", version: { kind: "current" } };
    await expect(newClient().query(makeFunctionReference<"query">("workflowComments:list"), { ...current, sessionToken })).rejects.toThrow(
      "CommentAccessRefused",
    );
    await expect(
      newClient().mutation(makeFunctionReference<"mutation">("workflowComments:add"), { ...current, element: "onMachine", text: "Why?", sessionToken }),
    ).rejects.toThrow("CommentAccessRefused");
    // A worker's resource call needs a worker session.
    await expect(
      newClient().action(makeFunctionReference<"action">("workers:resourceCall"), {
        sessionToken,
        run: "x",
        resource: "source",
        module: "repositories",
        function: "get",
      }),
    ).rejects.toThrow("WorkerRefused");
    for (const path of ["proposals:put", "proposals:remove"])
      await expect(newClient().mutation(makeFunctionReference<"mutation">(path), {})).rejects.toThrow("Could not find public function");
    for (const path of [
      "connectors:connections",
      "connectors:serverEnvironment",
      "connectors:configurePasskeySigners",
      "connectors:runDeploySetup",
      "connectors:signPasskey",
      "connectors:_storePasskeySigners",
      "connectors:_passkeySignerMount",
      "connectors:_cliState",
      "connectors:_disconnectState",
      "connectors:_repositoryReadState",
      "connectors:_readPendingConnect",
      "keys:initialize",
      "keys:lookupPasskeyInternal",
      "keys:signSshInternal",
      "keys:_keyState",
      "keys:_storePasskeyKey",
      "keys:_storePasskeyCredential",
      "keys:_passkeyForSigning",
      "keys:_storeSshKey",
      "keys:_sshForSigning",
      "sessionSync:_resolveSession",
      "sessionSync:_resolveWorkerSession",
      "teams:_accountTeams",
    ]) {
      await expect(newClient().query(makeFunctionReference<"query">(path), {})).rejects.toThrow("Could not find public function");
    }
    for (const path of [
      "connectors:_recordConnectionAlias",
      "connectors:_deleteConnectionAlias",
      "connectors:_recordPendingConnect",
      "connectors:_clearPendingConnect",
      "sessionSync:_applyEvent",
      "sessionSync:_pruneStaleSnapshotSessions",
      "sessionSync:pruneExpired",
      "teams:bootstrapAdmin",
    ]) {
      await expect(newClient().mutation(makeFunctionReference<"mutation">(path), {})).rejects.toThrow("Could not find public function");
    }
    for (const path of [
      "connectors:connectFromVariable",
      "connectors:removeResource",
      "connectors:sealForImport",
      "connectors:configurePasskeySigners",
      "connectors:runDeploySetup",
      "connectors:signPasskey",
      "connectors:readback",
      "keys:initialize",
      "keys:signSshInternal",
    ]) {
      await expect(newClient().action(makeFunctionReference<"action">(path), {})).rejects.toThrow("Could not find public function");
    }
    // Workers run through connectors:on, which answers a caller with an unknown session only that it may not.
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:on"), {
        sessionToken,
        provider: "compute",
        resource: "worker",
        action: "get",
        args: { id: "decomp/build" },
      }),
    ).toMatchObject({ status: "refused" });
    // A warm machine's two calls to its launcher are public, and answer a session that is no live launch's only that it may not.
    const machineCall = { worker: "jive-compute-test/unknown", sessionToken };
    expect(await newClient().mutation(makeFunctionReference<"mutation">("computeLauncher:renew"), machineCall)).toEqual({
      status: "refused",
      reason: "no live launch has this session",
    });
    expect(await newClient().query(makeFunctionReference<"query">("computeLauncher:waiting"), machineCall)).toEqual({ status: "stop" });
    // Compute has no public functions: workers and filesystems run through connectors:on and compute:allow is removed.
    for (const method of ["run", "get", "remove", "createFilesystem", "removeFilesystem", "createVolume", "removeVolume"]) {
      const removed = newClient().action(makeFunctionReference<"action">("compute:" + method), { sessionToken });
      await expect(removed).rejects.toThrow("Could not find public function");
    }
    // connectors:caller, connectors:allow, and compute:allow are removed once authorization runs in organization code.
    for (const path of ["compute:allow", "connectors:allow"]) {
      await expect(newClient().mutation(makeFunctionReference<"mutation">(path), { sessionToken })).rejects.toThrow("Could not find public function");
    }
    await expect(newClient().query(makeFunctionReference<"query">("connectors:caller"), { sessionToken })).rejects.toThrow("Could not find public function");
    expect(await newClient().query(makeFunctionReference<"query">("connectors:discover"), { sessionToken })).toMatchObject({ status: "refused" });
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:call"), {
        sessionToken,
        connection: "x:1",
        module: "repositories",
        function: "get",
      }),
    ).toMatchObject({ status: "refused" });
    expect(await newClient().action(makeFunctionReference<"action">("connectors:connect"), { sessionToken, connector: "github" })).toMatchObject({
      status: "refused",
    });
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:pollConnect"), { sessionToken, connector: "github", requestId: "req-1" }),
    ).toMatchObject({ status: "refused" });
    expect(await newClient().action(makeFunctionReference<"action">("connectors:disconnect"), { sessionToken, connection: "github.default" })).toMatchObject({
      status: "refused",
    });
    // Only an owner disconnects an account or uninstalls a connector (jive-abstract-organization 0.120.0).
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:executeDisconnect"), {
        sessionToken,
        target: { kind: "connection", connection: "github.default" },
        expectedMount: "github",
        expectedPackageName: "jive-connector-github",
        expectedConnectionIds: ["github.default"],
      }),
    ).toMatchObject({ status: "refused" });
    // What 0.126.0, 0.127.0 and 0.130.0 add: a member reads a repository's read connection, its submodules and the git
    // author of an account; only an owner configures or removes an organization's own OAuth client.
    expect(
      await newClient().query(makeFunctionReference<"query">("connectors:resolveRepositoryReadConnection"), { sessionToken, repository: "jive-sh/edge" }),
    ).toMatchObject({ status: "refused" });
    for (const [path, args] of [
      ["connectors:readRepositorySubmodules", { repository: "jive-sh/edge", connector: "github" }],
      ["connectors:resolveGitAuthor", { owner: "jive-sh", connection: "github.default" }],
      ["connectors:configureOAuthClient", { connector: "github", method: "oauth", clientId: "client" }],
      ["connectors:oauthClientStatus", { connector: "github", method: "oauth" }],
      ["connectors:removeOAuthClient", { connector: "github", method: "oauth" }],
    ] as const) {
      expect(await newClient().action(makeFunctionReference<"action">(path), { ...args, sessionToken })).toMatchObject({ status: "refused" });
    }
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:on"), {
        sessionToken,
        provider: "observability",
        resource: "metric",
        action: "list",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().mutation(makeFunctionReference<"mutation">("connectors:setProviderDefault"), {
        sessionToken,
        provider: "observability",
        connection: "maple.default",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().mutation(makeFunctionReference<"mutation">("connectors:clearProviderDefault"), { sessionToken, provider: "observability" }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
        sessionToken,
        scopeKind: "repository",
        scopeId: "42",
        provider: "observability",
        connection: "maple.default",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().mutation(makeFunctionReference<"mutation">("connectors:removeBinding"), {
        sessionToken,
        scopeKind: "repository",
        scopeId: "42",
        provider: "observability",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().action(makeFunctionReference<"action">("connectors:completeSetupStep"), {
        sessionToken,
        connectionId: "packageRegistryNpm:1",
        step: "passkey",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await newClient().mutation(makeFunctionReference<"mutation">("connectors:markPasskeyVerified"), { sessionToken, connectionId: "packageRegistryNpm:1" }),
    ).toMatchObject({ status: "refused" });
    expect(await Bun.file(new URL("../dist/.env.local", import.meta.url)).text()).toBe(envBefore);
  });
});
