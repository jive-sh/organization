# jive-sh-organization

The organization `jive-sh` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/index.ts` declares the `jive-sh` organization Alchemy-style using `jive-abstract-organization` (`0.87.0+`):
  all 7 connectors (`github`, `packageRegistryNpm`, `backendHostConvex`, `taskBoardJira`, `cloudflare`,
  `computeDigitalOcean`, `maple`), workflows (from `src/workflows.ts`), resources, teams, repository deploy grants
  (`defineRepositoryGrants`), dependencyUpdates' GitHub grants (`defineWorkflowGrants`), worker/compute/repository-account wiring, and custom organization extensions under
  `src/extensions/` (only Skill refinement's registration hold in `workflows.ts`, `skillRefinementRegistration.ts`, and
  `references.ts`). `jive-organization cicd build` compiles `src/index.ts` and merges
  `src/extensions/` into the deployable Convex app under `dist/` (`dist/convex.json` and `dist/convex/*.ts`), with no
  hand-written `src/convex/` boilerplate or root `convex.json`. What the organization installs:
  - hourly AI Collab Contents maintenance. The native timer in `commandDocMaintenanceHourly` dispatches a
    `commandDocMaintenance` task for each configured project tab. The Contents step requires a worker with
    the document-scoped `ContentsDocs` connection.
  - `computeCheck` from `jive-agentic-workflow-compute-check`, which checks a platform-started worker and the file
    store, and keeps its machine warm for 120 seconds after each task.
  - `commentAnswering` from
    `jive-agentic-workflow-comment-answering`, which answers the comments members leave on the elements of its
    workflows' diagrams in the Jive app. `comments: true` has `jive-organization cicd build` generate `comments.ts`, which keeps
    those comments (the generated `workflowComments.ts` exports what a member calls, and the generated `workers.ts` what
    the answering workflow's steps call), and makes each new comment, and each newly put 👍, a
    task of `commentAnswering` in the same transaction. Its steps run on no worker yet, so its tasks wait at Decide.
  - `skillRefinement` from `jive-agentic-workflow-skill-refinement` (0.11.0) has three triggers. It accepts a
    feedback item a member's machine adds (the generated `workers.ts`), a request to run an item again, and a 5-minute timer whose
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
    still on their entry line can wait through a change of version. Any task that has begun holds it: a running or
    interrupted step, or a task on any line past its entry, makes `registerOne` refuse another version
    (`SkillRefinementInProgress`, `src/convex/skillRefinementRegistration.ts`), because only a worker of the
    registered version takes its steps and the platform never checks that another version can read what an earlier
    one stored. Skill refinement then keeps its registration, every other workflow still registers, and the deploy
    fails naming the hold. A matching worker of the registered version can finish those tasks while registration is held. The older 0.7.0 worker
    needs `src/recovery/skillRefinement.ts` to report its version. Neither may start a fresh pass during the upgrade.
    Re-run the normal deployment when those tasks finish so registration completes and compute launches resume.
    Before rolling back, finish any active or interrupted work on the current worker and retain both the
    registration and claim checks. The old package requires its own compatible workflow platform.
    `bun run prepare:legacy` stages unchanged Skill refinement 0.7.0 and 0.8.0 and Contents 0.3.0 sources
    on platform 2.7.1 for CI and recovery. They are the dependencies of `ci/legacy`, a package with a lock of its own,
    because Add connector and Add workflow need plain versions in `package.json`. Installed workflows and Convex components use platform 5.8.0.
    Only Judge uses Convex State Machines. The diagram routes `draftAgain` to Draft, `winner` to Install and
    `noWinner` and `failed` to their respective end states. To disable review only, set `maybeReview: Option.none()` on this definition in
    `src/workflows.ts` and redeploy with the same platform version. Existing runs can finish and
    queued items keep their places. Keep the schema installed while earlier decisions remain in retention.
    `installed.ts` lists the workflows' names only, each package's from its `<package>/workflow-names`, a module that
    imports nothing, and `convex.config.ts` installs the workflow platform's component once for each name. Convex
    evaluates that config within one second on every push, so it loads none of the workflows' code
    (jive-abstract-organization 0.23.0). `installedWorkflows.ts` imports the
    definitions from `src/workflows.ts`, the list `src/index.ts` declares; only the modules that run workflows import it (`workflows.ts`, `workflowView.ts` and
    `computeLauncher.ts`). `workflows.ts` is the module jive-abstract-organization generates, with Skill refinement's
    version hold as `registerOne`, and makes the functions over them, refusing definitions that name other
    workflows than `installed.ts` does, with the hooks that hand a task to a sub-workflow (`startSubWorkflowTasks`,
    `subWorkflowTaskEnded`, `sweepSubWorkflowTasks`) and `emitStepTelemetry`, which emits workflow step wait and
    execution timing metrics fail-open to the organization's connected observability connector (`maple`) under the
    `workflows` namespace (`jive-abstract-organization` 0.76.0). Each deploy binds all of a workflow's manifest bindings
    in one internal `bindResources` call (`jive-abstract-organization` 0.96.0, `@jive-sh/workflow-platform` 6.12.0).
    An owner's `bind` from the app
    keeps a pinned resource's immutable id when it binds it again to what it is bound to, and refuses any other binding
    of a resource whose provider pins a permission it declares. So a new binding of
    `skillRefinement.skills` or `dependencyUpdates.repository` goes in the manifest, which binds neither yet;
  - its seven connectors, each a dependency in `package.json`, mounted in `convex.config.ts`: `jive-connector-github` as
    `github`, `jive-connector-cloudflare` as `cloudflare`, `jive-connector-maple` as `maple`, and, under the names Jive's
    server used, `packageRegistryNpm`,
    `backendHostConvex`, `taskBoardJira` and `computeDigitalOcean`. Each seals its connections under this server's own
    `CONNECTION_KEY`, kept for the organization name `jive-sh`. Jira's is mounted with no OAuth client, so it doesn't
    sign in yet. Convex's signs in by the Convex CLI's device grant on this server since `jive-connector-convex`
    0.2.0. `github` holds the GitHub connection earlier deploys moved, sealed, from the legacy
    `gitHostGithub` mount, with its repository choices and workflow bindings. Its sign-in has exactly the `repo`
    and `read:org` scopes, so it covers organizations, repositories and Pages sites. Since `jive-connector-github`
    0.10.0/0.11.0, it also exposes the `OrganizationSshKey` setup step (verified via `connectors:completeSetupStep`
    against the organization's SSH public key) and publishes GitHub Pages sites directly to `gh-pages` through
    GitHub's Git Data API (`sites.publishedFiles`, `sites.stageFiles`, `sites.publish`, `sites.publication`,
    `sites.setup`, retiring deploy keys). The legacy mounts `gitHostGithub`
    and `staticSiteHostGithubPages` are no longer installed: Convex keeps an unmounted component's data, so their tables
    stay, and nothing moves on a deploy any more. `packageRegistryNpm` now runs `jive-connector-npm`,
    swapped in place under the same mount, so its existing connection and repository choices stay as they are
    and nothing moves. An owner starting a new npm sign-in selects the resource types it enables
    (`requestedResources` in `installed.ts`). `computeDigitalOcean` likewise runs `jive-connector-digitalocean`, swapped
    in place: the component keeps its name, so its connection, computeCheck's binding and its worker records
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
  `connectors:issue`), authorizing team memberships and declarative `repositoryGrants` and `workflowGrants` in organization code with zero
  connector-side grant syncing (the connectors, built on `jive-abstract-connector` 0.35.0, keep no grants, and `connectors:allow` and `connectors:caller` are removed). It also exports the generic CLI v2 connector surface introduced in
  `jive-abstract-organization` 0.34.0 (`connectors:discover`, `connectors:connect`, `connectors:pollConnect`,
  `connectors:disconnect`, `connectors:on`, `connectors:setProviderDefault`, `connectors:clearProviderDefault`,
  `connectors:setBinding`, and `connectors:removeBinding`, backed by `connectorCliTables` in `schema.ts`), with
  `installCiHttp` in `http.ts` exposing `/ci/connectors/discover` and `/ci/connectors/on` to deploy jobs
  (`pipelineJobOf`, holder `repository:<repoId>`) and narrow shared-pipeline CI jobs (`pipelineCiJobOf`, holder
  `ci-job:<repoId>`), while keeping connect/disconnect/default/binding mutations owner-only and deploy-only CI routes
  gated by `pipelineJobOf`. `connectors:groups` answers each account's status
  (`Connected`, `SetupIncomplete` or `SignInExpired`) and its setup steps. npm's one step, adding the organization's
  passkey to the npm account, is completed by an owner through `connectors:completeSetupStep`, once npm accepts the
  passkey. `http.ts` takes each
  worker's report at `/connectors/compute/digitalocean/worker-report` (`compute:allow` is removed). People and jobs run, read and remove DigitalOcean
  workers and filesystems through `connectors:on` (`/ci/connectors/on` for a job), as `{ provider: "compute", resource:
  "worker" | "filesystem", action: "create" | "get" | "remove", args }`; `compute:run`, `get`, `remove`,
  `createFilesystem`, `removeFilesystem`, `createVolume`, `removeVolume` and `/ci/compute/*` are gone
  (`jive-abstract-organization` 0.98.0). Name the connection with `connector`: a call that names none runs on the
  organization's default for `compute`, or its first connected one. Workflows get only their declared bindings.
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
- The workflow platform starts workers through the existing `computeDigitalOcean` connector. On activation,
  the platform schedules `computeLauncher:wake` once per minute. Each wake starts a launch turn and schedules the next wake. The app supplies the installed workflows, bindings and
  worker sessions. The platform records each launch in `computeLaunches`, counts live workers against the workflow’s limits,
  and reconciles their state and removal through the connector. Each compute worker calls the generated `workers.ts` with a session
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

The release manifest binds `computeCheck.machines` to the named `computeCheckWorkers` pool, `jive-compute-test`, on the connector
`digitalocean.jd77bzafvry012w90k8majqqed8ke9j3`, which the deploy binds as
`computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3`. Each binding names the pool (`{ workflow, resource, name }`), and
the named resource gives its provider, type, id and connector (`jive-abstract-organization` 0.98.0). The workflow declares its command, internet
access, one CPU, 1 GiB of memory, a 600-second limit per task, at most one worker and `filesystems: []`.
An ordinary `request` with empty fields runs `computeCheck › onMachine` and retains `machine.json`.
Deploying this manifest creates no storage.

`computeCheck` keeps its machine warm (`keepWarm: { kind: "idle", seconds: 120 }`, `@jive-sh/workflow-platform`
6.2.0): the machine waits 120 seconds after each task for the next one, then exits with code 0 and is removed. A warm
machine has no fixed lifetime. It renews its session between tasks and watches for its next task through
`computeLauncher:renew` and `computeLauncher:waiting`, which the launcher jive-abstract-organization generates exports
as public functions. Both answer only about the launch whose current session the caller presents.

The workflow declares only `run` on its worker pool. The launcher starts, inspects and removes only the machines of its
own launches through `createBound`, `getBound` and `removeBound`, naming the workflow as their owner
(`@jive-sh/workflow-platform` 7.0.0). The installation supplies the pool ID and connection. The platform never grants access to an individual machine or chooses another
connection. The standalone launcher check has been removed. Use an ordinary `computeCheck` task.

`skillRefinement` uses managed workers. They submit and retract feedback at `/worker/feedback` and `/worker/feedback/retract`. `commandDocMaintenance`,
`commandDocMaintenanceHourly` and `commentAnswering` have no machine declaration.

`computeAlwaysCheck`, `computeMountCheck` and `computeMirrorCheck`, the same package's checks of a machine kept by
`always`, a read-only mount and a shared volume of git mirrors, are no longer installed. Convex keeps their unmounted
components' data. Their `machines` bindings to the pool stay until the internal
`workflows:unbindResource` removes them, and nothing starts a machine for them. The tables `computeMigrations`,
`computeProofs` and `computeAlwaysLeases` are no longer in the schema: Convex keeps their rows and no longer validates
them.

### Read back compute after a deploy

A deploy holds compute starts while it binds and registers, and switches them on with the recurring wake in one
transaction at its end. A deploy that fails switches them back on, unless that fails too. After each deploy,
`jive-abstract-organization` (0.105.0) reads back every connector mount and each workflow's registered package, but no
compute state. Dispatch the pipeline as [Run the compute check](#run-the-compute-check) shows, with `compute_mode` set
to `readback`, to check with the deployment's key, without deploying, that:

- `computeCheck.machines` is bound to exactly the pool, and its registered graph declares only `run` on it;
- the one `computePreparation` row is active for `jive-sh`, `computeDigitalOcean` and `jive-compute-test`;
- the job the `computeSchedules` row names is `computeLauncher:wake` for the current generation, and pending or running.
  A job that succeeded as the reads went on was replaced by the next wake, so the readback reads again, at most 3 times.

It prints one JSON object with `active`, `scheduled` and the scheduler's state, and fails unless both hold.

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
empty and no `jive-compute-test` machine is live or awaiting removal (`ci/compute-quiescence.sh`),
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
