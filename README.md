# jive-sh-organization

The organization `jive-sh` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/convex/` is the Convex app. `installed.ts` lists what the organization installs:
  - hourly AI Collab Contents maintenance. The native timer in `commandDocMaintenanceHourly` dispatches a
    `commandDocMaintenance` task for each configured project tab. The Contents step requires a worker with
    the document-scoped `ContentsDocs` connection.
  - its workflows: `computeCheck` from `jive-agentic-workflow-compute-check`, which proves the compute path: each request's one
    step runs on a DigitalOcean machine the launcher starts; and `commentAnswering` from
    `jive-agentic-workflow-comment-answering`, which answers the comments members leave on the elements of its
    workflows' diagrams in the Jive app. `comments.ts` keeps those comments (`workflowComments.ts` exports what a member
    calls, `workers.ts` what the answering workflow's steps call), and makes each new comment, and each newly put 👍, a
    task of `commentAnswering` in the same transaction. Its steps run on no worker yet, so its tasks wait at Decide.
    `skillRefinement` from `jive-agentic-workflow-skill-refinement` (0.4.0) is one workflow with three triggers: a
    feedback item a member's machine adds (`workers.ts`), a request to run an item again, and a 5-minute timer whose
    Requeue due step sends parked items back. Since 0.12.0 the organization installs no separate
    `skillRefinementRetries`, and the managed worker grant at `/worker/token` names only `skillRefinement`; workflow
    platform 2.1.0 starts a timer turn only while no earlier turn of that timer waits to be taken, and shows the
    workflow's description, from its diagram, at the top of its page.
    `installed.ts` lists the workflows' names only, each package's from its `<package>/workflow-names`, a module that
    imports nothing, and `convex.config.ts` installs the workflow platform's component once for each name. Convex
    evaluates that config within one second on every push, so it loads none of the workflows' code
    (jive-abstract-organization 0.23.0). `installedWorkflows.ts` holds the
    definitions, which only the modules that run workflows import (`workflows.ts`, `workflowView.ts` and
    `computeLauncher.ts`). `workflows.ts` makes the internal functions over them, refusing definitions that name other
    workflows than `installed.ts` does, with the hooks that hand a task to a sub-workflow (`startSubWorkflowTasks`,
    `subWorkflowTaskEnded`, `sweepSubWorkflowTasks`);
  - its six connectors, each a dependency in `package.json`, mounted in `convex.config.ts`: `jive-connector-github` as
    `github`, `jive-connector-cloudflare` as `cloudflare`, and, under the names Jive's server used, `packageRegistryNpm`,
    `backendHostConvex`, `taskBoardJira` and `computeDigitalOcean`. Each seals its connections under this server's own
    `CONNECTION_KEY`, kept for the organization name `jive-sh`. Jira's is mounted with no OAuth client, so it doesn't
    sign in yet. Convex's signs in by the Convex CLI's device grant on this server since `jive-connector-convex`
    0.2.0. `github` holds the GitHub connection earlier deploys moved, sealed, from the legacy
    `gitHostGithub` mount, with its grants, repository choices and workflow bindings. Its sign-in has exactly the `repo`
    and `read:org` scopes, so it covers organizations, repositories and Pages sites. The legacy mounts `gitHostGithub`
    and `staticSiteHostGithubPages` are no longer installed: Convex keeps an unmounted component's data, so their tables
    stay, and nothing moves on a deploy any more. `packageRegistryNpm` now runs `jive-connector-npm`,
    swapped in place under the same mount, so its existing connection, grants and repository choices stay as they are
    and nothing moves. An owner starting a new npm sign-in selects the resource types it enables
    (`requestedResources` in `installed.ts`). `computeDigitalOcean` likewise runs `jive-connector-digitalocean`, swapped
    in place: the component keeps its name, so its connection, grants, computeCheck's binding and its worker records
    stay, and cleanup of workers started before the swap keeps working. Its old sign-in asked DigitalOcean for every
    scope the connector's API calls check, so the connection keeps serving workers and volumes. A new DigitalOcean
    sign-in redirects back to Jive, which organization servers don't take yet. `backendHostConvex` and `taskBoardJira`
    run `jive-connector-convex` and `jive-connector-jira`, swapped in place while neither held a connection.
    `jive-connector-cloudflare` was swapped in the same way under the legacy mount `domainHostCloudflare`. Since 0.10.5
    it is mounted as `cloudflare`, the name its component declares and the one Add connector writes. The legacy mount
    held no connection, and Convex keeps its unmounted tables. A Cloudflare sign-in also offers Workers and R2 buckets.
- `workflowView.ts` is what a member sees of the workflows, with the token Jive's server signs for them: `list`, every
  installed workflow with its counts and registered package, and the reads the Jive app's diagram makes (`workflow`, `counts`, `tasksAt`,
  `stepStats`, `stepRuns`, `task`), an owner's `setBudgets`, and the organization's spending limit: a member reads it
  (`spendingLimit`) and an owner sets it (`setSpendingLimit`). While the newest reading of what the organization has spent
  is at or past the limit, no agent step of any workflow is given out. Registration attaches `workflows:timerTurnDue`
  to workflows with timers. The hook checks resource bindings and the spending hold for agent entry steps before a
  timer creates a task (jive-abstract-organization 0.16.0). Nothing records readings yet:
  `workflows:recordSpendingReading` is where they will be recorded. `proposals.ts` keeps proposed versions of its workflows beside them: members read them
  (`list`, `get`), and only the deployment's own key writes them (`put`, `remove`). Both are jive-abstract-organization
  0.9.0's.
- `connectors.ts` holds the organization's connection inventory (`connectors:connections`) and the functions a job of
  one of jive-sh's repositories, or a person Jive signed a token for, calls on its connectors (`connectors:call`,
  `connectors:issue`, an owner's `connectors:allow`). `compute.ts` runs DigitalOcean workers and volumes (`compute:run`,
  `get`, `remove`, `createVolume`, `removeVolume`, an owner's `allow`), and `http.ts` takes each worker's report at
  `/connectors/compute/digitalocean/worker-report`.
- `computeLauncher.ts` is the compute launcher (jive-abstract-organization 0.7.0): every minute (`crons.ts`) it starts a
  DigitalOcean machine per task queued in front of a step that declares a compute worker resource, up to the workflow's
  budget and the cap set there per workflow, and removes a workflow's machines once nothing is queued or running. The
  compute check's machines install `jive-agentic-workflow-compute-check` and run in the pool `jive-compute-test` (`jive.organization.resources` in `package.json`), one
  at a time, 1 CPU and 1 GiB, at most ten minutes each. `computeLauncher:check` starts one machine that only prints,
  to check the connection. Each machine calls `workers.ts`, the worker interface, with a token this server signs for that
  machine and its workflow (key `WORKER_SIGNING_KEY`, which the deploy makes once; public key at
  `/.well-known/organization-worker-jwks.json`), and keeps its runs' files at `/worker/files`. A step that lists a
  declared resource reaches it with `workers:resourceCall`, which runs one function of the connector the resource is
  bound to, as the step's workflow, through `workflows:callResource` (jive-abstract-organization 0.14.0). `pipelineSites.ts` handles the signed shared deploy job’s
  upload, publish and readback routes. A repository on `main` publishes only its own site through its selected
  `github` connection. The route authorizes a separate exact Pages grant, and tracks the archive and published
  revision against the verified GitHub owner, repository and connection.
- `auth.config.ts` is the CI gate: it trusts GitHub Actions ID tokens for `jive-organization:jive-sh` and Jive's tokens
  for the same audience, and the abstract lets in only a deploy job of Jive's shared pipeline on `main` of a repository
  of jive-sh's GitHub owner, after a push or a manual run. Convex evaluates it within one second when the app is pushed,
  so it imports only `organization.ts` (the organization's name) and the abstract's `app/auth-config.js`, never
  `installed.ts`, which loads every connector package.
- `jive.organization.name` in `package.json` names the Jive organization whose server this app is deployed to. Its
  deploy job gets the server's address and key from Jive, so the repository holds no secret for it. The deploy gives
  the server its `CONNECTION_KEY` once, sets the gate's GitHub owner from its own job, and checks that the gate
  lets its own job in. The npm account remains connected in this deployment across deploys. At
  `/ci/package-registry/provision`, a release uses the repository's pinned npm connection and existing publish grant.
  The manifest's `npmProvisionOnUnprotectedRef` permits jive-sh repositories without branch protection to use this
  operation from the signed shared deploy workflow on `main`.

## Drain the legacy compute launcher

This staging release closes `jive-compute-test` at the internal mutation
`computeLauncher:recordStart`. The cron and manual check both await it before changing grants or
creating a worker. A turn that already planned a start receives `LegacyComputeStartFenced` there.
A reservation committed earlier remains visible. The original cron, report route, tokens, deadlines
and removal handlers keep working. Leave the existing connection and its grants in place.

Use a serialized, manually dispatched trusted deployment on `main` of `jive-sh/organization`.
Keep the reviewed attachment stable and exclude concurrent releases and operator starts until the
swap or rollback. The readback steps require GitHub OIDC, the existing masked managed deploy key
for `fiery-rat-314`, `COMPUTE_CHECK_APPROVED=jive-compute-test` and the approved team ID in
`COMPUTE_CHECK_ACCOUNT`. Run them where the trusted job has that key. The normal deploy command
keeps its key private to its subprocess. Never export it to another job or add a repository secret.

1. Run the GitHub audit on the staging revision. It checks both reservation shapes, the manual
   action, another pool, completion and the readback against synthetic records.
2. From that revision run `timeout -k 5s 300s bash ci/legacy-compute-fence.sh --before`. It checks
   the old function names, resolves the installed `computeCheck/machines` plan and requires exactly
   one attachment of the approved team, `computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3`.
   Let queued tasks drain before staging. The preflight alone grants no clearance to switch.
3. Deploy just this staging revision through the normal Production pipeline
   (`bun run jive:cicd:deploy`). Keep the same manifest binding, DigitalOcean 0.1.2, application
   schema and signing key. The unchanged legacy binder leaves the launcher's grants in place.
4. Run `timeout -k 5s 450s bash ci/legacy-compute-fence.sh --require-idle` on the staging revision.
   Require two matching reads of the closed pool, empty queue and steps, no live launch of either
   kind and confirmed removal of every matching machine. The reader joins the two histories by full
   worker ID and checks the connection, team and holder. Only an explicit start refusal can lack a
   connector record. A missing, duplicate, foreign or unresolved record stops the switch. No worker
   action runs during readback. Save the UTC job summary and successful deployment revision.
5. On failure keep the fence deployed. Allow the existing cleanup to finish and repeat step 4.
   Investigate any ambiguity without deleting history or resetting grants. If work is stranded in
   the queue, roll back before retrying. Repeat step 4 immediately before replacing this release
   directly with the platform launcher. Remove the entire staging change in that same release tree.

To reopen before the platform swap, revert only the staging change on the current legacy revision
and redeploy through the same pipeline. From the saved staging checkout repeat `--before` to verify
the original binding and reservation path and the absence of `legacyFence`. A failed or interrupted
deploy may already have pushed code. Check the deployed functions before retrying. After component
migration, use the platform release's recovery procedure instead.

## Tests

`bun test test` runs against the anonymous local deployment `convex dev` writes to `.env.local`, and refuses any other.
Start one with `CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way
the deploy pushes to a self-hosted server, then checks that no one without its key can call any internal function, and
that the public ones refuse a caller with no token.
