# jive-sh-organization

The organization `jive-sh` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/index.ts` declares the `jive-sh` organization Alchemy-style using `jive-abstract-organization` (`0.87.0+`):
  all 7 connectors (`github`, `packageRegistryNpm`, `backendHostConvex`, `taskBoardJira`, `cloudflare`,
  `computeDigitalOcean`, `maple`), workflows, resources, teams, worker/compute/repository-account wiring, and custom
  organization extensions under `src/extensions/`. `jive-organization cicd build` compiles `src/index.ts` and merges
  `src/extensions/` into the deployable Convex app under `dist/` (`dist/convex.json` and `dist/convex/*.ts`), with no
  hand-written `src/convex/` boilerplate or root `convex.json`. What the organization installs:
  - hourly AI Collab Contents maintenance. The native timer in `commandDocMaintenanceHourly` dispatches a
    `commandDocMaintenance` task for each configured project tab. The Contents step requires a worker with
    the document-scoped `ContentsDocs` connection.
  - `computeCheck` and `computeMountCheck` from `jive-agentic-workflow-compute-check`. The first checks a
    platform-started worker and the file store, and keeps its machine warm for 120 seconds after each task. The
    second tests a read-only mount when explicitly bound.
  - `computeMirrorCheck` from the same package (0.11.0), the proof that machines share a volume of git mirrors
    ([jive-sh/workflow-platform#60](https://github.com/jive-sh/workflow-platform/issues/60)). Its machines run on the same
    `jive-compute-test` pool. Its CPU budget is 0, so it starts no machine. Its `mirrors` volume and its `source`
    repository are unbound, except during a `mirror` run
    ([Prove machines share a volume of git mirrors](#prove-machines-share-a-volume-of-git-mirrors)), which binds both for
    one lease and creates and removes the volume.
  - `commentAnswering` from
    `jive-agentic-workflow-comment-answering`, which answers the comments members leave on the elements of its
    workflows' diagrams in the Jive app. `comments.ts` keeps those comments (`workflowComments.ts` exports what a member
    calls, `workers.ts` what the answering workflow's steps call), and makes each new comment, and each newly put 👍, a
    task of `commentAnswering` in the same transaction. Its steps run on no worker yet, so its tasks wait at Decide.
  - `skillRefinement` from `jive-agentic-workflow-skill-refinement` (0.11.0) has three triggers. It accepts a
    feedback item a member's machine adds (`workers.ts`), a request to run an item again, and a 5-minute timer whose
    Requeue due step sends parked items back. The machine that added an item can retract it with `skill-sync retract <item>`
    (`POST /worker/feedback/retract`): its task ends at `retracted`, and nothing sends it back. An item in Choose examples,
    Retire cases or Install is refused until that step ends, and an installed one is kept. A step that is running when its
    item is retracted runs on to its end, and its worker isn't told. The package orders the writer and decision models. On each
    claim the member's machine reports which exact models and subscriptions it can use. The first available
    choice in package order wins. An agent that also needs Jev must offer both. The five names in
    `workerModelResources` in `src/convex/installed.ts` apply only to Skill refinement and grant no remote
    connector access. Members can see the latest unexpired report for their own account. A saved report cannot
    authorize a claim. A local worker needs a synced session and team permission to take work or submit feedback.
    The workflow platform starts a timer turn only while no earlier
    turn of that timer waits to be taken, and shows the workflow's description, from its diagram, at the top of its
    page. Since 0.14.0 a step Claude or Jev could not do fails its run as an outside failure: `workers:fail` passes the
    worker's `outside` on (jive-abstract-organization 0.26.0), and workflow platform 2.5.0 counts it as no try and keeps
    the item's place in its queue until the service's reset.
    Deploy the organization before starting a 0.11.0 worker. Each `workers:take` checks
    `packageVersions.skillRefinement` against the registered package. Feedback, rerun requests and timer turns
    can wait through a change of version. For the deployed 0.8.0 graph (`eb7880a6`) and 0.9.1/0.9.2 graph (`6a966b81`), registration of
    0.11.0 also accepts first-round entries from Classify to Draft, Draft to Choose or back to Draft,
    Choose to Retire, Retire to A/B and A/B to Judge, and, for 0.9.1 and 0.9.2 alone, the six kinds that `KINDS` in
    `src/convex/skillRefinementUpgrade.ts` names: Calibrate judge to Classify, Judge back to Draft, and in the second
    round Draft or Retire to A/B and A/B to Judge. It checks each task's fields and file references in
    the registration transaction. The worker checks the saved file contents against their hashes on replay.
    A missing input, an unknown queue, a running or interrupted step, or a queue too large to check stops
    the upgrade. Both releases record example sources in the Install checkpoint. Registration sees only file
    references, so an old Install entry must finish on its original worker before the upgrade.
    A matching 0.8.0 worker can finish those tasks while registration is held. The older 0.7.0 worker
    needs `src/recovery/skillRefinement.ts` to report its version. Neither may start a fresh pass during the upgrade.
    Re-run the normal deployment when those tasks finish so registration completes and compute launches resume.
    Before rolling back, finish any active or interrupted work on the current worker and retain both the
    registration and claim checks. The old package requires its own compatible workflow platform.
    `bun run prepare:legacy` stages unchanged Skill refinement 0.7.0 and 0.8.0 and Contents 0.3.0 sources
    on platform 2.7.1 for CI and recovery. They are the dependencies of `ci/legacy`, a package with a lock of its own,
    because Add connector and Add workflow need plain versions in `package.json`. Installed workflows and Convex components use platform 5.8.0.
    Only Judge uses Convex State Machines. The diagram routes `draftAgain` to Draft, `winner` to Install and
    `noWinner` and `failed` to their respective end states. To disable review only, set `maybeReview: Option.none()` on this definition in
    `src/convex/installedWorkflows.ts` and redeploy with the same platform version. Existing runs can finish and
    queued items keep their places. Keep the schema installed while earlier decisions remain in retention.
    `installed.ts` lists the workflows' names only, each package's from its `<package>/workflow-names`, a module that
    imports nothing, and `convex.config.ts` installs the workflow platform's component once for each name. Convex
    evaluates that config within one second on every push, so it loads none of the workflows' code
    (jive-abstract-organization 0.23.0). `installedWorkflows.ts` holds the
    definitions, which only the modules that run workflows import (`workflows.ts`, `workflowView.ts` and
    `computeLauncher.ts`). `workflows.ts` makes the internal functions over them, refusing definitions that name other
    workflows than `installed.ts` does, with the hooks that hand a task to a sub-workflow (`startSubWorkflowTasks`,
    `subWorkflowTaskEnded`, `sweepSubWorkflowTasks`) and `emitStepTelemetry`, which emits workflow step wait and
    execution timing metrics fail-open to the organization's connected observability connector (`maple`) under the
    `workflows` namespace (`jive-abstract-organization` 0.76.0). Each deploy binds all of a workflow's manifest bindings
    in one internal `bindResources` call (`jive-abstract-organization` 0.96.0, `@jive-sh/workflow-platform` 6.12.0);
    `bindResource` stays for `computeProof.ts`, which binds the mount check's input alone. An owner's `bind` from the app
    keeps a pinned resource's immutable id when it binds it again to what it is bound to, and refuses any other binding
    of a resource whose provider pins a permission it declares. So a new binding of
    `skillRefinement.skills` or `dependencyUpdates.repository` goes in the manifest, which binds neither yet, and
    `computeMirrorCheck.mirrors` is bound by its proof through the internal functions;
  - its seven connectors, each a dependency in `package.json`, mounted in `convex.config.ts`: `jive-connector-github` as
    `github`, `jive-connector-cloudflare` as `cloudflare`, `jive-connector-maple` as `maple`, and, under the names Jive's
    server used, `packageRegistryNpm`,
    `backendHostConvex`, `taskBoardJira` and `computeDigitalOcean`. Each seals its connections under this server's own
    `CONNECTION_KEY`, kept for the organization name `jive-sh`. Jira's is mounted with no OAuth client, so it doesn't
    sign in yet. Convex's signs in by the Convex CLI's device grant on this server since `jive-connector-convex`
    0.2.0. `github` holds the GitHub connection earlier deploys moved, sealed, from the legacy
    `gitHostGithub` mount, with its grants, repository choices and workflow bindings. Its sign-in has exactly the `repo`
    and `read:org` scopes, so it covers organizations, repositories and Pages sites. Since `jive-connector-github`
    0.10.0/0.11.0, it also exposes the `OrganizationSshKey` setup step (verified via `connectors:completeSetupStep`
    against the organization's SSH public key) and publishes GitHub Pages sites directly to `gh-pages` through
    GitHub's Git Data API (`sites.publishedFiles`, `sites.stageFiles`, `sites.publish`, `sites.publication`,
    `sites.setup`, retiring deploy keys). The legacy mounts `gitHostGithub`
    and `staticSiteHostGithubPages` are no longer installed: Convex keeps an unmounted component's data, so their tables
    stay, and nothing moves on a deploy any more. `packageRegistryNpm` now runs `jive-connector-npm`,
    swapped in place under the same mount, so its existing connection, grants and repository choices stay as they are
    and nothing moves. An owner starting a new npm sign-in selects the resource types it enables
    (`requestedResources` in `installed.ts`). `computeDigitalOcean` likewise runs `jive-connector-digitalocean`, swapped
    in place: the component keeps its name, so its connection, grants, computeCheck's binding and its worker records
    stay, and cleanup of workers started before the swap keeps working. Its old sign-in asked DigitalOcean for every
    scope the connector's API calls check, so the connection keeps serving workers and filesystems. A new DigitalOcean
    sign-in redirects back to Jive, which organization servers don't take yet. `backendHostConvex` and `taskBoardJira`
    run `jive-connector-convex` and `jive-connector-jira`, swapped in place while neither held a connection.
    `jive-connector-cloudflare` was swapped in the same way under the legacy mount `domainHostCloudflare`. Since 0.10.5
    it is mounted as `cloudflare`, the name its component declares and the one Add connector writes. The legacy mount
    held no connection, and Convex keeps its unmounted tables. A Cloudflare sign-in also offers Workers, R2 buckets, and
    Cloudflare Pages static sites (`static-site-host.site`, including isolated PR previews via `jive-connector-cloudflare`
    0.6.0+).
    `maple` runs `jive-connector-maple`, signing in by Maple's CLI device grant on this server and exposing the
    `observability` provider (`metric`, `monitor`, `log`, and `dashboard` resource types) with sealed CLI API key and
    managed OTLP source credentials.
- `convexTelemetry.ts`, `convexTelemetryModel.ts`, `observabilityDashboardSpec.ts`, and `crons.ts` emit per-deployment
  Convex usage metrics to Maple every 5 minutes and reconcile the canonical **Jive Observability** Maple dashboard:
  - `convexTelemetry:collectAndEmit` reads current-month Convex usage across every cloud deployment in the connected
    Convex team through `backendHostConvex`'s `usage:teamUsage` (keeping the Convex team access token sealed inside the
    connector component), looks up the prior snapshot per deployment via the O(1) indexed `convexUsageSnapshots` table
    (`by_deployment`), and emits `monthly_total`, `interval_delta`, and `rate_per_hour` metrics for all Convex usage
    counters (`databaseIoGb`, `functionCalls`, `dataEgressGb`, `queryMutationComputeGbHours`,
    `actionComputeConvexGbHours`, `actionComputeCpuGbHours`, `actionComputeNodeJsGbHours`, `searchQueryGb`, and
    `aiGatewayCostDollars`) plus `jive.convex.scrape.deployments_total` to Maple via `maple`'s `metrics:ingestBatch`.
    Every data point carries `deployment`, `project`, `organization`, `environment`, and `seed_status` attributes.
    Export is strictly fail-open and advances stored snapshots only after Maple accepts the batch so transient outages
    never lose deltas.
  - `convexTelemetry:syncDashboards` (scheduled hourly in `crons.ts`, with single-dashboard `convexTelemetry:syncDashboard`)
    idempotently creates or updates the declared Maple dashboards via `maple`'s `dashboards` resource — the dedicated
    **CI/CD Pipeline Metrics by Step** dashboard (`namespace: "cicd"`, key `cicd-pipeline-metrics`) and the organization
    **Jive Observability** dashboard (`namespace: "jive-sh"`, key `jive-observability`), sharing one single-source-of-truth
    CI/CD widget and variable definition. Each synced dashboard tracks `dashboardId`, `immutableId`, `version`, `url`,
    `specHash`, and `syncedAt` in `observabilityDashboards` (`by_key`), skips Maple API calls whenever `specHash` is
    unchanged, and fails open if `observability.dashboard` is not yet enabled on the connection. In `src/index.ts`,
    `observabilityDashboards` (`dashboard`, `*`) grants `read` and `write` to `admin` and `read` to `operators`.
- `workflowView.ts` is what a member sees of the workflows, with their synced organization session: `list`, every
  installed workflow with its counts and registered package, and the reads the Jive app's diagram makes (`workflow`, `activityRuntime`, `counts`, `tasksAt`,
  `stepStats`, `stepRuns`, `task`), an owner's `setBudgets`, and the organization's spending limit: a member reads it
  (`spendingLimit`) and an owner sets it (`setSpendingLimit`). While the newest reading of what the organization has spent
  is at or past the limit, no agent step of any workflow is given out. Registration attaches `workflows:timerTurnDue`
  to workflows with timers. The hook checks resource bindings and the spending hold for agent entry steps before a
  timer creates a task (jive-abstract-organization 0.16.0). Nothing records readings yet:
  `workflows:recordSpendingReading` is where they will be recorded. `proposals.ts` keeps proposed versions of its workflows beside them: members read them
  (`list`, `get`), and only the deployment's own key writes them (`put`, `remove`). Both are jive-abstract-organization
  0.9.0's.
  The app reads the registered graph through `workflow` and requests live tasks and measurements separately through
  `activityRuntime` with a workflow name and a Unix timestamp in milliseconds. The comment-answering package
  supplies the diagram labels through `withoutStyleJudge`. The registered workflow and worker still come from
  0.4.0 until the organization binds the classifier required by later versions.
- `connectors.ts` holds the organization's connection inventory (`connectors:connections`), the strictly internal
  deploy-time cross-resource setup runner (`connectors:runDeploySetup`, introduced in `jive-abstract-organization`
  0.35.0), the strictly internal `connectors:removeResource` (`jive-abstract-organization` 0.57.0), with which the
  deployment's admin removes one resource as the organization, such as unpublishing one npm package through
  `packageRegistryNpm`'s `packages.remove`, and the functions a job of
  one of jive-sh's repositories, or a person with a synced session, calls on its connectors (`connectors:call`,
  `connectors:issue`, an owner's `connectors:allow`). It also exports the generic CLI v2 connector surface introduced in
  `jive-abstract-organization` 0.34.0 (`connectors:discover`, `connectors:connect`, `connectors:pollConnect`,
  `connectors:disconnect`, `connectors:on`, `connectors:setProviderDefault`, `connectors:clearProviderDefault`,
  `connectors:setBinding`, and `connectors:removeBinding`, backed by `connectorCliTables` in `schema.ts`), with
  `installCiHttp` in `http.ts` exposing `/ci/connectors/discover` and `/ci/connectors/on` to deploy jobs
  (`pipelineJobOf`, holder `repository:<repoId>`) and narrow shared-pipeline CI jobs (`pipelineCiJobOf`, holder
  `ci-job:<repoId>`), while keeping connect/disconnect/default/binding mutations owner-only and deploy-only CI routes
  gated by `pipelineJobOf`. `connectors:groups` answers each account's status
  (`Connected`, `SetupIncomplete` or `SignInExpired`) and its setup steps. npm's one step, adding the organization's
  passkey to the npm account, is completed by an owner through `connectors:completeSetupStep`, once npm accepts the
  passkey. `compute.ts` runs DigitalOcean
  workers and filesystems (`compute:run`, `get`, `remove`, `createFilesystem`, `removeFilesystem`, an owner's `allow`),
  and `http.ts` takes each worker's report at `/connectors/compute/digitalocean/worker-report`. Existing member actions
  `compute:createVolume` and `compute:removeVolume` and their CI aliases retain the same caller checks. Workflows get
  only their declared bindings.
- `keys.ts` exports the organization's passkey (P-256) and SSH (Ed25519) key storage and signing APIs
  (`keyFunctions({ organization })`, backed by `keyTables` in `schema.ts`, introduced in `jive-abstract-organization`
  0.33.0). Private keys stay sealed under `CONNECTION_KEY` and never leave this Convex deployment; central-server
  organization passkey APIs (`signingPasskey`, `accountKeys.orgKeychain`, and `POST /org-passkey/npm`) have been
  retired ([jive-sh/server#7](https://github.com/jive-sh/server/pull/7)). On deploy, `keys:initialize` idempotently
  generates the organization's P-256 passkey root key and Ed25519 SSH key if missing without rotating existing keys,
  and `connectors:configurePasskeySigners` gives `packageRegistryNpm` its own key to `connectors:signPasskey`, which
  signs for the sites its identity declares, `www.npmjs.com` alone. For v1 connector passkey registration, owners use validated deep links, concise
  setup instructions, and the Jive app as a native OS Passkey Provider (Android 14+ `CredentialProviderService`, iOS
  17+ and macOS 14+ `ASCredentialProviderViewController`), gated in Jive app `0.11.0+` by a live OS provider check
  (blocking Step 1 Settings button) and `passkeyProviderEnabled` session readiness on `@jive-sh/server`—replacing
  browser extension page-flow automation
  ([jive-sh/jive-abstract-connector#3](https://github.com/jive-sh/jive-abstract-connector/issues/3),
  [jive-sh/extension#1](https://github.com/jive-sh/extension/issues/1)) and embedded WebViews.
- `npmTrust.ts` provides read-only npm trusted-publisher status (`npmTrust:list`, `npmTrust:eligible`) and deploy-time
  audited grant enrolment (`npmTrust:syncApprovedGrants`). The retired manual approval-session polling actions,
  single-package first-release pilot, and manual "Approve on npm" / 5-minute 2FA skip UI
  ([jive-sh/app#13](https://github.com/jive-sh/app/pull/13)) have been removed.
- The workflow platform starts workers through the existing `computeDigitalOcean` connector. On activation,
  the platform schedules `computeLauncher:wake` once per minute. Each wake starts a launch turn and schedules the next wake. The app supplies the installed workflows, bindings and
  worker sessions. The platform records each launch in `computeLaunches`, counts live workers against the workflow’s limits,
  and reconciles their state and removal through the connector. Each compute worker calls `workers.ts` with a session
  bound to its live launch and workflow. Workers read and write run files at `/worker/files`.
  A step that lists a declared resource reaches it with `workers:resourceCall`, which runs one function of the connector the resource is
  bound to, as the step's workflow, through `workflows:callResource` (jive-abstract-organization 0.14.0).
- `auth.config.ts` has no Convex identity providers. Jive pushes session updates to `/jive/session-sync`.
  People pass the derived organization session as `sessionToken`. The server checks its hash, expiry, revocation,
  sync freshness and local team permissions. The CI HTTP routes verify GitHub Actions ID tokens separately.
- `jive.organization.name` in `package.json` names the Jive organization whose server this app is deployed to. Its
  deploy job gets the server's address and key from Jive, so the repository holds no secret for it. The deploy gives
  the server its `CONNECTION_KEY` once, sets the gate's GitHub owner from its own job, and checks that the gate
  lets its own job in. The npm account remains connected in this deployment across deploys.

## Compute check

The release manifest binds `computeCheck.machines`, `computeAlwaysCheck.machines`, `computeMountCheck.machines` and
`computeMirrorCheck.machines` to the same named `computeCheckWorkers` pool, `jive-compute-test`, on
`computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3`. The workflow declares its command, internet
access, one CPU, 1 GiB of memory, a 600-second limit per task, at most one worker and `filesystems: []`.
An ordinary `request` with empty fields runs `computeCheck › onMachine` and retains `machine.json`.
Deploying this manifest creates no storage. Since 0.60.0 it grants this repository `administer` on exactly one share,
`jive-compute-test/compute-mirror-temporary`, which the git mirror proof of
[jive-sh/workflow-platform#60](https://github.com/jive-sh/workflow-platform/issues/60) creates and removes, and on no other
share and no droplet.

`computeCheck` keeps its machine warm (`keepWarm: { kind: "idle", seconds: 120 }`, `@jive-sh/workflow-platform`
6.2.0): the machine waits 120 seconds after each task for the next one, then exits with code 0 and is removed. A warm
machine has no fixed lifetime. It renews its session between tasks and watches for its next task through
`computeLauncher:renew` and `computeLauncher:waiting`, which
[`src/extensions/computeLauncher.ts`](src/extensions/computeLauncher.ts) exports as public functions. Both answer
only about the launch whose current session the caller presents. `computeMountCheck` keeps no machine warm.

`computeAlwaysCheck` runs the same step on a machine that `keepWarm: { kind: "always" }` keeps, started even when no
task is waiting. Its CPU budget is 0, so it starts no machine: its first registration takes that budget from its
graph, and every later registration, as each deploy makes, keeps the budget it has. Only the `warm` dispatch
([Check a machine kept by `always`](#check-a-machine-kept-by-always)) raises it to 1, for one lease that
[`src/extensions/computeAlwaysCheck.ts`](src/extensions/computeAlwaysCheck.ts) ends by itself.

Each workflow declares only `run` on its worker pool. Its holder can start, inspect and remove its own
workers through `createBound`, `getBound` and `removeBound`. The installation supplies the pool ID,
connection and caller. The platform never grants access to an individual machine or chooses another
connection. The standalone launcher check has been removed. Use an ordinary `computeCheck` task.

The separate `computeMountCheck` queue has its own holder. Its `inputs` filesystem remains unbound
between proofs. A proof-only installation supplies the direct binding for that input on the same
connection. The workflow declares only `mount` on it. The normal queue remains available during
proof setup, execution, cleanup and recovery.

The previous installation used the launcher only for `computeCheck`. `skillRefinement` uses managed
workers. They submit and retract feedback at `/worker/feedback` and `/worker/feedback/retract`. `commandDocMaintenance`,
`commandDocMaintenanceHourly` and `commentAnswering` have no machine declaration.

### Run the compute check

Dispatch the pipeline on `main` with `compute_mode` set to `check`, `compute_head` set to the full SHA of
`main`'s head, and `compute_approval` set to `jive-compute-test`. Leave `package`, `version` and `expected_head`
empty:

```sh
gh workflow run pipeline.yml --repo jive-sh/organization --ref main \
  -f compute_mode=check -f compute_head="$(gh api repos/jive-sh/organization/commits/main --jq .sha)" \
  -f compute_approval=jive-compute-test
```

The run deploys nothing. A push never reaches this mode, because a push deploys before any input is read. The run
makes every check `readback` makes, then runs `readback` itself, and stops if the readback fails. If the queue is
empty and no `jive-compute-test` machine is live or awaiting removal (`ci/compute-quiescence.sh --require-idle`),
`ci/compute-check-task.sh` proves that the launcher starts a machine, keeps it warm and removes it:

1. It calls `workflows:createTask` for `computeCheck` with `requestedBy` set to `<run id>-<attempt>`. The launcher
   starts a new machine for the task on one of its wakes. The run waits for the task to end,
   `computeCheck › onMachine` to fail, or a launch to end `not started: <reason>`.
2. Once the first task ends `checked`, it waits until 30 seconds after the step ended and requests a second task the
   same way. The second task should run on the same machine, with no new launch.
3. It waits for every machine the tasks started to stop and be removed. The machine stops by itself 120 seconds
   after its last task. One still running 300 seconds after the last step ended is drained through the launcher's
   internal `computeLauncher:settle`, which tells the machine to stop and then removes it, and the run fails.
4. It checks that the pool is idle again.

The run waits up to 30 minutes in all. Its last line is one JSON object:
- `outcome`: `checked` when every check holds, otherwise `failed`. `failed` lists the checks that did not hold.
- `checks`: `firstChecked` (the first task ended `checked` on a machine this run's launch started),
  `secondChecked`, `sameMachine` (the second task ran on the first task's machine), `oneMachine` (no other launch
  started), `stoppedByItself` (every machine exited with code 0 and none was drained), `removedAfterIdle` (the machine
  stopped 120 to 300 seconds after the second task ended, and was removed) and `poolIdle`.
- `tasks`: each task's outcome (`checked`, `stepFailed`, `notStarted`, `notEndedInTime` or `notRequested`), its
  machine, and its step's end state, error and note.
- `seconds`: the time until the launch, until the first step started, on the machine for the first step, from the
  first step's end to the second request, from the second request until its step started, on the machine for the
  second step, from the second step's end until the machine stopped and until it was removed, and in total.
- `launches`: each launch's result, in the launcher's words. A failed DigitalOcean sign-in renewal reads
  `not started: refreshing the sign-in failed: …`.
- `removals`: for each machine, whether the connector created it and removed it, its state and exit code, and
  DigitalOcean's `failure`, if any.
- `drained`: the machines the run drained.
- `pool`: the queue counts, the number of live launches and the machines awaiting removal at the end.
- `signIn`: the status of the DigitalOcean connection (`Connected`, `SignInExpired` or `SetupIncomplete`).

The run succeeds only when `outcome` is `checked`. After a launch that never reached a machine, the task stays
queued, and the launcher retries it on each wake. It runs once the connection works again.

### Check a machine kept by `always`

Dispatch the pipeline the same way with `compute_mode` set to `warm`:

```sh
gh workflow run pipeline.yml --repo jive-sh/organization --ref main \
  -f compute_mode=warm -f compute_head="$(gh api repos/jive-sh/organization/commits/main --jq .sha)" \
  -f compute_approval=jive-compute-test
```

It makes every check and gate that `check` makes, deploys nothing, and a push never reaches it. Then
`ci/compute-warm-task.sh` proves on one droplet that a machine kept by `always` starts with no task waiting, renews
its session and still takes a task:

1. With the pool idle and no `computeAlwaysCheck` task queued, it calls the internal `computeAlwaysCheck:begin`. In one
   transaction this raises the workflow's CPU budget to 1 and schedules `computeAlwaysCheck:expire` 45 minutes later.
   `begin` refuses while another lease is active, while any machine of the pool is starting or running, and while the
   budget is anything but 0.
2. The launcher starts a machine with no task waiting. The run waits until it is running, for up to 10 minutes.
3. About 25 minutes after the machine started, it renews its session, which moves its launch's deadline. The run waits
   for that, for up to 28 minutes after the start, and requests no task before it.
4. It requests one task with `requestedBy` set to `<run id>-<attempt>`, which must end `checked` on the same machine,
   with no other launch.
5. It calls `computeAlwaysCheck:end` at once, which sets the budget back to 0. The launcher drains the machine and
   removes it. The run waits until the connector confirms the droplet is gone, for up to 10 minutes, and checks that
   the pool is idle again.

A run takes about 30 minutes, and stops as soon as the renewal is seen, the task has run and the droplet is gone. It
holds `main`'s pipeline queue for all of that time: pushes to `main` wait until it ends, and of several pushes in
that time only the newest deploys afterwards. Start it when nothing is waiting to deploy.

What ends the droplet when the run doesn't finish:

- A failure at any point, an unexpected error included, ends the lease as `failed` at once and still waits for the
  removal.
- A cancelled job or a runner that dies leaves the lease to its `expire`: when GitHub cancels a job it signals only the
  step's own process and then kills the rest, so the script can't end the lease itself. The organization's server runs
  `expire` 45 minutes after `begin`, without the job or a deploy. It sets the budget to 0, and the launcher drains and
  removes the machine within about 2 minutes, so the droplet runs for at most about 47 minutes.
- An `expire` or `end` ends only its own lease, once. A later one changes nothing, the budget included.

The last line is one JSON object:
- `outcome`: `checked` when every check holds and the run didn't stop early, otherwise `failed`. `stoppedAt` names
  where it stopped (`begin`, `start`, `renewal`, `task`, `end`, or `interrupted` for an unexpected error),
  and `failed` lists the checks that did not hold.
- `checks`: `startedWithNoTask`, `renewed`, `tookTaskAfterRenewal` (the task ran on the kept machine after its renewal),
  `oneMachine`, `leaseEnded`, `removed` and `poolIdle`.
- `seconds`: from `begin` until the launch, from the launch until the renewal, from the renewal until the task's
  step started, on the machine for the step, from the lease's end until the droplet was removed, and in total.
- `task`, `lease`, `launches`, `removals`, `pool` and `signIn`, as `check` reports them.

An owner may raise `computeAlwaysCheck`'s CPU budget by hand on its workflow page. That keeps one 1-CPU, 1 GiB droplet
running around the clock until they set the budget back to 0 on the same page. No lease ends it, and `begin` refuses
to start while it is raised.

### Prove machines share a volume of git mirrors

The `mirror` dispatch proves on DigitalOcean what `@jive-sh/workflow-platform` 6.8.0 and later rest on for steps that
keep git mirrors ([jive-sh/workflow-platform#60](https://github.com/jive-sh/workflow-platform/issues/60)): machines
share one volume of bare mirrors, a warm machine only fetches, a read-only mount refuses writes, and the `flock` every
writer takes keeps two machines apart and is released when the machine that holds it is removed. It takes two more
inputs, neither a secret and neither kept here: `compute_region`, a DigitalOcean region that offers Network File
Storage (`nyc2`, `ams3`, `atl1`, `ric1`, `mkc1` or `mem1`, by its
[availability table](https://docs.digitalocean.com/products/nfs/details/availability/)), and `compute_source`, the ID
of the GitHub connection that `computeMirrorCheck.source` is read through. The machines go to the share's region:

```sh
gh workflow run pipeline.yml --repo jive-sh/organization --ref main \
  -f compute_mode=mirror -f compute_head="$(gh api repos/jive-sh/organization/commits/main --jq .sha)" \
  -f compute_approval=jive-compute-test -f compute_region=<region> -f compute_source=<GitHub connection ID>
```

It makes every check and gate that `check` makes, deploys nothing, and a push never reaches it. No other mode takes
`compute_region` or `compute_source`. Then `ci/compute-mirror-task.sh` runs, printing one line per part:

1. With the pool idle and no `computeMirrorCheck` task queued, it calls the internal `computeMirrorCheck:begin`
   ([`src/extensions/computeMirrorCheck.ts`](src/extensions/computeMirrorCheck.ts)). In one transaction this binds
   `source` to `jive-sh/workflow-platform` through that connection, records the lease and schedules its `expire` 45
   minutes later. `begin` refuses while another lease is active, while a share an earlier lease created isn't confirmed
   removed, while any machine of the pool is starting or running, and while the budget is anything but 0. Prints
   `Began lease …`.
2. The organization's server creates `jive-compute-test/compute-mirror-temporary`, 50 GiB, in that region, as this
   repository, the only holder the grant above names, and records the ID DigitalOcean gives it. Once DigitalOcean says it
   is ready, it binds it to `mirrors`, pinned to that ID, and raises the CPU budget to 2. The run waits for that for up to
   15 minutes. Prints `Share … is ready after … s`.
3. A first task on `main` fills the mirror on one machine and checks it out from it, then is read on a second machine
   that mounts the volume read-only, where a write fails with `EROFS`. Prints `First task …: fetched on …, read on …`.
4. A second task fetches on the same warm machine, which already has the mirror. Prints `Second task …`.
5. A third task holds the mirror's lock for 540 seconds. Once it holds it, a fourth task is asked for, which must take
   the lock to fetch; 30 seconds after its run is taken, the run removes the holder's machine through the launcher. Prints
   `Holder …` and `Removed the holder's machine …`. The fourth task must then get the lock, long before the 540 seconds
   would have run out, and end `checked`. Prints `Waiter … got the lock and ended checked.`
6. It calls `computeMirrorCheck:end` at once, which sets the budget back to 0 and unbinds `mirrors` and `source`. The
   launcher drains the machines, and the organization's server removes the share once none of them is live and checks
   that DigitalOcean no longer has it. The run waits for every droplet and the share to be confirmed gone, for up to 30
   minutes. Prints `Ended the lease as …` and `Every machine and the share are confirmed removed.`

A run takes about 30 minutes, and holds `main`'s pipeline queue for all of that time, as `warm` does.

**What it costs**, from DigitalOcean's pages: the share at most $7.50, since Network File Storage is $0.15 per GiB per
month with a 50 GiB minimum ([NFS pricing](https://docs.digitalocean.com/products/nfs/details/pricing/)), counted here
as a whole month; and at most 6 droplets of 1 CPU and 1 GiB, each under an hour at $0.00893 an hour
([droplet prices](https://www.digitalocean.com/pricing/droplets)): at most $0.06. **At most $7.56 in all.**

What removes the share and the droplets when the run doesn't finish:

- A failure at any point, an unexpected error included, ends the lease as `failed` at once and still waits for the
  removal.
- A cancelled job or a runner that dies leaves the lease to its `expire`, which the organization's server runs 45 minutes
  after `begin`, without the job or a deploy. It does what `end` does: the budget goes to 0, both resources are unbound,
  the launcher drains and removes the droplets within about 2 minutes, and the share is removed once they are gone.
- Nothing is left for a person. Every try at creating, readying or removing the share is followed by the next one, which
  the organization's server schedules before it makes the call, so a call that throws or never answers is tried again.
  A removal tries each minute for 30 minutes, then each hour, until DigitalOcean no longer has the share. The lease shows
  its tries, when the next is and why the last didn't remove it, and `begin` refuses, saying so, until the share is gone.
- A creation that hasn't answered within 32 minutes, longer than the 30 minutes a Convex action may run, is taken as lost,
  and the lease ends as failed. A share whose creation returned no ID is removed by its exact name, the one name the
  grant allows, through the connector's `remove`; if no share has that name, it is recorded removed. An ID that still
  comes later is kept, and the share is removed by it, even after the removal by name had found nothing.

The last line is one JSON object:
- `outcome`: `checked` when every check holds and the run didn't stop early, otherwise `failed`. `stoppedAt` names
  where it stopped (`begin`, `share`, `first`, `warm`, `lock`, `end`, or `interrupted` for an unexpected error),
  and `failed` lists the checks that did not hold.
- `checks`: `shareReady`, `firstChecked`, `readOnlyRefusedWrite`, `readSawFetchedCommit`, `warmOnSameMachine`,
  `warmCheckoutFaster` (the second task's checkout took less time than the first's), `holderMachineRemoved`,
  `waiterGotLockAfterRemoval` (the waiter's run was taken before the removal, and its step started after it and before
  the hold would have ended), `waiterChecked`, `leaseEnded`, `shareRemoved`, `machinesRemoved` and `poolIdle`.
- `mirror`: the commit fetched, the mirror's packed size in KiB, and how long a fresh clone took, in seconds.
- `seconds`: from `begin` until the share was ready, each task's checkout (from when its fetch was taken until its step
  started), the waiter's wait after the removal, from the lease's end until the droplets were removed, and in total.
- `tasks`, `killed`, `lease`, `launches`, `removals`, `pool` and `signIn`.

### Upgrade without overlapping launchers

1. Run the two package audits in GitHub CI with the same candidate packages. The organization audit includes
   `test/compute-cutover.test.ts` and `ci/compute-proof.test.sh`. They use a synthetic queue, connector and
   storage responses. Require the connector's foreign-pool controls and the combined candidate checks to pass.
   The 0.2.0 filesystem releases lack the bound worker operations. Before deployment verify the signed
   connector abstract 0.11.0, compute provider 0.3.0 and DigitalOcean 0.3.0 in that order, update the
   pins and lockfiles, and repeat the combined checks with those packages.
2. Dispatch `observe` on the verified legacy staging revision using its full commit SHA and
   `jive-compute-test`. Wait for the queue to finish, then dispatch `normal` on that revision
   to close `computeLauncher:recordStart` for the pool. Dispatch `drain` immediately before the
   upgrade. The receipt must cover the workflow and manual-check launches and confirm worker
   removal. Keep the existing attachment and grants through cleanup. To abort before migration,
   revert the fence and deploy the legacy revision through the same workflow.
3. Replace the staging revision directly, removing its fence and scripts in the same deployment.
   Retain the connector mount and connection ID, launch history and worker records.
   Drain workers that lack launch-bound sessions before the upgrade. For a new worker,
   the organization checks the authenticated device, deadline, step, assignment and current bindings in the
   take transaction, including direct API calls.
4. After pushing the component, the deployer invokes the internal `computeLauncher:prepare` mutation.
   For each attached connection it passes the stored owner to `connection.migrateFilesystems`, including
   `account:<owner>` for a shared connection. Mixed grants stop the transaction. A replay migrates zero records.
   The same transaction renames legacy bindings and holds starts. The deployer then provisions any declared
   resources, binds them, registers workflows and calls prepare with `activate: true`. Activation and
   scheduling the recurring wake commit together. Repeated activation retains a pending wake.
   Keep releases serialized through the final revision’s `readback` dispatch. It checks the mounted pool and report URL,
   activation, scheduled wake, aggregate migration receipts (including replays), remaining legacy grants,
   selections and bindings. Retry incomplete preparation before activation.
5. After migration, keep the legacy launcher out of service. Recover with a compatible platform
   release. A failed readback after activation can mean starts are already enabled. An idle snapshot
   cannot authorize a return to the legacy launcher.

### Read-only filesystem acceptance

Production exposes the `readback` dispatch for installed bindings and migration counters. The mounted
acceptance workflow also requires a repository grant for `administer` on its exact test filesystem.
The organization owner supplies that grant before the paid dispatch is enabled. The workflow gets its
worker pool and filesystem mount permissions through its declared bindings.

An exclusive reservation needs a signed record naming the account, connection, region, share ID and
provider UUID. Reuse it when the exact share readback confirms it is ready. With a complete reservation
inventory and no eligible share, the approved fallback is one 50 GiB Standard share, capped at $7.50 at
[DigitalOcean's published rates](https://docs.digitalocean.com/products/nfs/details/pricing/). The temporary
filesystem is `jive-compute-test/compute-check-temporary` on the test attachment.

1. For temporary storage, read the last successful, removed, mountless `computeCheck` worker on the
   exact connection to confirm the region. The connector requests the regional default VPC. Commit the
   single allocation attempt before calling `createFresh`. Save the returned share UUID and UTC receipt
   time, then confirm that exact share is ready. A conflict or lost reply leaves the proof unresolved.
2. Bind `computeMountCheck.inputs` to the share UUID and submit the task in one transaction. The
   platform starts each step through its bound worker pool. While each Droplet is active, the
   authenticated worker records its region and VPC through the connector and compares them with the
   exact share. Completion requires a matching receipt.
3. The seed step writes known bytes into a new fixture directory. The read-only step reads the file,
   verifies that a write fails with `EROFS`, and retains `machine.json`. The cleanup step removes the
   fixture directory's known files through a writable mount of the same pinned share.
4. Disable the proof and confirm worker removal. Preserve a reserved share. For an owned temporary
   share, call `removeExact` through its original connector identity and require `getExact` to return
   `missing` for the recorded UUID. Keep the creation and deletion timestamps with the proof receipt.
   An unresolved receipt blocks another allocation until reconciled.

## Tests

`bun run jive:cicd:audit` runs every `*.test.ts` with nothing but this repository: the workflow platform and the connectors run in the
test process. It also type-checks, lints and checks the formatting of all TypeScript, through `jive-organization cicd audit`
([what it needs](https://github.com/jive-sh/jive-abstract-organization#what-the-audit-needs)): `null`, `undefined`, casts and values of
type `any` fail it.

`bun run test` runs the same tests, then `test/deploy.local.ts`, which the audit leaves out because it needs a Convex backend. It runs
against the anonymous local deployment `convex dev` writes to `.env.local`, and refuses any other.
Start one with `CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way
the deploy pushes to a self-hosted server, then checks that no one without its key can call any internal function, and
that the public ones refuse a caller with an unrecognized session.
