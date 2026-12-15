# jive-sh-organization

The organization `jive-sh` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/convex/` is the Convex app. `installed.ts` lists what the organization installs:
  - hourly AI Collab Contents maintenance. The native timer in `commandDocMaintenanceHourly` dispatches a
    `commandDocMaintenance` task for each configured project tab. The Contents step requires a worker with
    the document-scoped `ContentsDocs` connection.
  - `computeCheck` and `computeMountCheck` from `jive-agentic-workflow-compute-check`. The first checks a
    platform-started worker and the file store. The second tests a read-only mount when explicitly bound.
  - `commentAnswering` from
    `jive-agentic-workflow-comment-answering`, which answers the comments members leave on the elements of its
    workflows' diagrams in the Jive app. `comments.ts` keeps those comments (`workflowComments.ts` exports what a member
    calls, `workers.ts` what the answering workflow's steps call), and makes each new comment, and each newly put 👍, a
    task of `commentAnswering` in the same transaction. Its steps run on no worker yet, so its tasks wait at Decide.
    `skillRefinement` from `jive-agentic-workflow-skill-refinement` (0.4.0) is one workflow with three triggers: a
    feedback item a member's machine adds (`workers.ts`), a request to run an item again, and a 5-minute timer whose
    Requeue due step sends parked items back. Since 0.12.0 the organization installs no separate
    `skillRefinementRetries`, and the managed worker grant at `/worker/token` names only `skillRefinement`; the workflow
    platform starts a timer turn only while no earlier turn of that timer waits to be taken, and shows the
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
    scope the connector's API calls check, so the connection keeps serving workers and filesystems. A new DigitalOcean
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
  `connectors:issue`, an owner's `connectors:allow`). `compute.ts` runs DigitalOcean workers and filesystems (`compute:run`,
  `get`, `remove`, `createFilesystem`, `removeFilesystem`, an owner's `allow`), and `http.ts` takes each worker's report at
  `/connectors/compute/digitalocean/worker-report`.
- The workflow platform starts workers through the existing `computeDigitalOcean` connector. The single minute
  schedule calls `computeLauncher:launch`. The app supplies the installed workflows, bindings and
  token issuer. The platform records each launch in `computeLaunches`, counts live workers against the workflow’s limits,
  and reconciles their state and removal through the connector. Each worker calls `workers.ts` with a token
  signed for that worker and its workflow. The organization keeps the signing key in `WORKER_SIGNING_KEY`,
  publishes the public key at `/.well-known/organization-worker-jwks.json` and stores run files at `/worker/files`.
  A step that lists a declared resource reaches it with `workers:resourceCall`, which runs one function of the connector the resource is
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

## Compute check

The release manifest binds only `computeCheck.machines` to the `jive-compute-test` pool on
`computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3`. The workflow declares its command, internet
access, one CPU, 1 GiB of memory, a 600-second deadline, at most one worker and `filesystems: []`.
An ordinary `request` with empty fields runs `computeCheck › onMachine` and retains `machine.json`.
Deploying this manifest creates no storage.

The separate `computeMountCheck` queue has its own holder and starts unbound. Its two resources appear
as unbound between proofs. Only a proof needs a filesystem. The normal queue remains available during
proof setup, execution, cleanup and recovery.

The previous installation used the launcher only for `computeCheck`. `skillRefinement` uses managed
workers. Its intake and worker token routes remain unchanged. `commandDocMaintenance`,
`commandDocMaintenanceHourly` and `commentAnswering` have no machine declaration.

### Upgrade without overlapping launchers

1. Run the two package audits in GitHub CI with the same candidate packages. The organization audit includes
   `test/compute-cutover.test.ts` and `ci/compute-proof.test.sh`. They use a synthetic queue, connector and
   storage responses. Require the connector's foreign-pool controls and the combined candidate checks to pass.
   Install signed releases and refresh the lockfiles before deployment.
2. In a trusted, manually dispatched deploy job, run `bash ci/compute-quiescence.sh`. Inspect the queue,
   active launch rows and test-pool worker records. This reads the deployment directly. It never calls worker
   get, list or create, which can sweep resources. Reconcile any unexplained records. For the launcher swap,
   fence manual starts and suspend the old cron until its in-flight start actions return. The existing queue
   and acquired runs can stay in place. A count alone cannot prevent concurrent starts.
3. Deploy the organization once, retaining the connector mount and connection ID, launch history, worker records
   and signing key. The platform now owns the single minute schedule. An old worker can heartbeat and finish
   a run it owns. It cannot take another run. Its slot remains occupied until removal. For a new worker,
   the organization checks the authenticated device, deadline, step, assignment and current bindings in the
   take transaction, including direct API calls.
4. After pushing the component, the deployer invokes the internal `computeLauncher:prepare` mutation.
   For each attached connection it passes the stored owner to `connection.migrateFilesystems`, including
   `account:<owner>` for a shared connection. Mixed grants stop the transaction. A replay migrates zero records.
   The same transaction renames legacy bindings and holds starts. The deployer then provisions any declared
   resources, binds them, registers workflows and calls prepare with `activate: true`.
   Run `bash ci/compute-readback.sh` before resuming the schedule. It checks the mounted component's
   pool and report URL, activation, aggregate migration receipts (including replays), remaining legacy
   grants, selections and bindings. A missing readback blocks all worker calls. If any step fails, keep starts fenced and retry the sequence.
5. Before rollback, suspend starts and require `bash ci/compute-quiescence.sh --require-idle`. Verify that
   the rollback version understands the migrated metadata. Otherwise roll forward with a corrected release.

### Opt-in acceptance on reserved storage

Use a serialized, non-cancelling, manually dispatched signed deploy job for this repository on `main`.
The fixture is separate from deployment. It requires GitHub OIDC, the managed deploy key for
`fiery-rat-314`, `COMPUTE_CHECK_APPROVED=jive-compute-test` and `COMPUTE_CHECK_ACCOUNT` for readback.
For `bash ci/compute-check.sh`, also supply `COMPUTE_SCOPED_CLEANUP_VERIFIED=jive-compute-test`,
`COMPUTE_CHECK_REGION` and `COMPUTE_CHECK_VPC` from the approved test worker configuration.
Keep connection attachments stable from preflight through cleanup. Read every `connection:forOrganization`
entry for the selected team, including shared sign-ins and entries with different resource selections.
Exactly one must match the team, and its ID must match the bound connection. CI repeats this check
before filesystem reads and helper operations. The proof mutations check again before setup and in the
transaction that binds the resources. Verify the deployed component pool and report URL before any live
worker operation. The connector
uses [hashed pool and ownership tags](https://github.com/jive-sh/jive-connector-digitalocean/blob/b673ff148cf272659fc9c81b5e8c4fee7906ff8f/src/component/workerScope.ts#L27-L33)
for droplets. DigitalOcean NFS shares have no native tag. Scope them by exact Jive pool and ID.

Set `COMPUTE_CHECK_INVENTORY` from an authorized read-only inventory in this job. The JSON example in
[`ci/compute-proof.test.sh`](ci/compute-proof.test.sh) shows the required fields. Match the run and attempt,
account, connection, region, VPC and pool. Require one exclusive reservation, a unique provider name,
the exact share ID and only the approved VPC. The connector's `filesystems:get` independently checks the
logical ID, readiness, region and size. The repository holder needs existing worker `run` grants for
the pool and the exact `seed-<run>-<attempt>` and `clean-<run>-<attempt>` helpers, plus `mount` on the
reserved ID. The fixture adds no repository grants and never deletes a reserved share.

1. `computeProof:begin` records the run, fixture directory, connection, Jive ID and provider ID. It rejects
   overlapping proofs or an old queued request. A helper creates a new directory with an ownership marker
   and writes `known.txt`. CI verifies the writer's removal.
2. `computeProof:submit` binds only `computeMountCheck.machines` and `computeMountCheck.inputs` and calls
   `workflows:createTask` in one transaction. Retrying it returns the same task. The normal schedule starts
   `onMountedMachine`. The worker reads the known bytes and must receive `EROFS` on a separate write.
3. CI checks the task, launch assignment and removed droplet. `computeProof:disable` saves the worker,
   task file reference and verification result in `computeProofs` and withdraws the proof bindings atomically.
   The task retains `machine.json`. A late submit fails after disable.
4. On every exit, disable the proof, remove any owned helper and wait only for proof launches and connector
   records to stop. A cleaner checks ownership, removes the fixture files and directory, and verifies absence.
   Read back the reservation and mark the receipt cleaned. The job summary records UTC times and IDs.
   After a timeout or interrupted job, reconcile the latest receipt before retrying cleanup. An unresolved
   queued task stays unbound and blocks another proof. Never pause or drain `computeCheck` for this procedure.

### When there is no reservation

The fixture exits before allocation. Connector 0.2.0 [returns the Jive ID, region, size and state](https://github.com/jive-sh/jive-connector-digitalocean/blob/b673ff148cf272659fc9c81b5e8c4fee7906ff8f/src/component/system.ts#L69-L76).
It [reuses an existing name, creates in the default VPC and removes by name](https://github.com/jive-sh/jive-connector-digitalocean/blob/b673ff148cf272659fc9c81b5e8c4fee7906ff8f/src/component/system.ts#L391-L427).
A preflight snapshot alone cannot verify which provider ID was allocated or removed.

To enable a temporary share, use the same authorized read-only inventory before and after allocation
and removal. Keep the whole operation under one exclusive lock for the name and account.

1. Verify that the region's default VPC is the approved worker VPC, that 50 GiB is the Standard minimum
   and that the full month costs at most $7.50. Confirm no reservation and no existing share with the
   deterministic name `jive-jive-compute-test-<unique-name>` across the account.
2. Persist that absence, the Jive ID `jive-compute-test/<unique-name>`, UTC time and cleanup intent
   before one `/ci/compute/create-filesystem` call with `{ pool, name, sizeGib: 50, region }`. Never
   retry creation after a lost response. Find exactly one new share by name and record its immutable ID,
   creation time, size, region and VPC. Check the Jive resource too. Refuse use on any mismatch.
3. On success or failure, disable the proof and stop its workers. Under the same lock, match the unique
   name to the recorded provider ID again before `/ci/compute/remove-filesystem`. Verify that ID's
   absence and record deletion UTC. Reconcile ambiguous or duplicate matches without deleting by guess.
   This requires fresh provider inventory through existing authorization and exclusive control of the
   name until removal. Do not add a cloud credential or substitute block storage.

## Tests

`bun test test` runs against the anonymous local deployment `convex dev` writes to `.env.local`, and refuses any other.
Start one with `CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way
the deploy pushes to a self-hosted server, then checks that no one without its key can call any internal function, and
that the public ones refuse a caller with no token.
