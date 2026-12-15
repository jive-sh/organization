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
    `skillRefinement` from `jive-agentic-workflow-skill-refinement` (0.5.0) is one workflow with three triggers: a
    feedback item a member's machine adds (`workers.ts`), a request to run an item again, and a 5-minute timer whose
    Requeue due step sends parked items back. Since 0.12.0 the organization installs no separate
    `skillRefinementRetries`, and the managed worker grant at `/worker/token` names only `skillRefinement`; the workflow
    platform starts a timer turn only while no earlier turn of that timer waits to be taken, and shows the
    workflow's description, from its diagram, at the top of its page. Since 0.14.0 a step Claude or Jev could not do
    fails its run as an outside failure: `workers:fail` passes the worker's `outside` on (jive-abstract-organization
    0.26.0), and workflow platform 2.5.0 counts it as no try and keeps the item's place in its queue until the
    service's reset.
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
  `/connectors/compute/digitalocean/worker-report`. Existing member actions `compute:createVolume` and
  `compute:removeVolume` and their CI aliases retain the same caller checks. Workflows get only their declared bindings.
- The workflow platform starts workers through the existing `computeDigitalOcean` connector. On activation,
  the platform schedules `computeLauncher:wake` once per minute. Each wake starts a launch turn and schedules the next wake. The app supplies the installed workflows, bindings and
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

The release manifest binds `computeCheck.machines` and `computeMountCheck.machines` to the same named
`computeCheckWorkers` pool, `jive-compute-test`, on
`computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3`. The workflow declares its command, internet
access, one CPU, 1 GiB of memory, a 600-second deadline, at most one worker and `filesystems: []`.
An ordinary `request` with empty fields runs `computeCheck › onMachine` and retains `machine.json`.
Deploying this manifest creates no storage.

Each workflow declares only `run` on its worker pool. Its holder can start, inspect and remove its own
workers through `createBound`, `getBound` and `removeBound`. The installation supplies the pool ID,
connection and caller. The platform never grants access to an individual machine or chooses another
connection. The standalone launcher check has been removed. Use an ordinary `computeCheck` task.

The separate `computeMountCheck` queue has its own holder. Its `inputs` filesystem remains unbound
between proofs. A proof-only installation supplies the direct binding for that input on the same
connection. The workflow declares only `mount` on it. The normal queue remains available during
proof setup, execution, cleanup and recovery.

The previous installation used the launcher only for `computeCheck`. `skillRefinement` uses managed
workers. Its intake and worker token routes remain unchanged. `commandDocMaintenance`,
`commandDocMaintenanceHourly` and `commentAnswering` have no machine declaration.

### Upgrade without overlapping launchers

1. Run the two package audits in GitHub CI with the same candidate packages. The organization audit includes
   `test/compute-cutover.test.ts` and `ci/compute-proof.test.sh`. They use a synthetic queue, connector and
   storage responses. Require the connector's foreign-pool controls and the combined candidate checks to pass.
   The 0.2.0 filesystem releases lack the bound worker operations. Before deployment verify the signed
   connector abstract 0.11.0, compute provider 0.3.0 and DigitalOcean 0.3.0 in that order, update the
   pins and lockfiles, and repeat the combined checks with those packages.
2. Use the signed legacy staging revision to close `computeLauncher:recordStart` for
   `jive-compute-test`. From that revision run `bash ci/legacy-compute-fence.sh --before`,
   deploy the fence through the Production pipeline, then run
   `bash ci/legacy-compute-fence.sh --require-idle` immediately before this upgrade. Keep releases
   serialized and the selected attachment stable. Require the staging receipt for both the workflow
   and the manual check. Ambiguous rows, an active reservation, a missing removal confirmation or
   queued or running tasks stop the swap. Keep existing grants until cleanup completes.
   `ci/compute-quiescence.sh` alone only observes state. To abandon the swap before migration,
   revert just the staging change and verify `--before` from the saved staging checkout.
3. Replace the staging revision directly, removing its fence and scripts in the same deployment.
   Retain the connector mount and connection ID, launch history, worker records and signing key.
   This removes the application cron. An old worker can heartbeat and finish
   a run it owns. It cannot take another run. Its slot remains occupied until removal. For a new worker,
   the organization checks the authenticated device, deadline, step, assignment and current bindings in the
   take transaction, including direct API calls.
4. After pushing the component, the deployer invokes the internal `computeLauncher:prepare` mutation.
   For each attached connection it passes the stored owner to `connection.migrateFilesystems`, including
   `account:<owner>` for a shared connection. Mixed grants stop the transaction. A replay migrates zero records.
   The same transaction renames legacy bindings and holds starts. The deployer then provisions any declared
   resources, binds them, registers workflows and calls prepare with `activate: true`. Activation and
   scheduling the recurring wake commit together. Repeated activation retains a pending wake.
   Keep releases serialized through `bash ci/compute-readback.sh`. Check the mounted pool and report URL,
   activation, scheduled wake, aggregate migration receipts (including replays), remaining legacy grants,
   selections and bindings. Retry incomplete preparation before activation.
5. After migration, keep the legacy launcher out of service. Recover with a compatible platform
   release. A failed readback after activation can mean starts are already enabled. An idle snapshot
   cannot authorize a return to the legacy launcher.

### Opt-in acceptance on a read-only filesystem

Dispatch the existing Production workflow on `main` with the candidate's full SHA as
`compute_head` and `jive-compute-test` as `compute_approval`. Choose `proof-reserved` to use an
exclusive reservation or `proof-temporary` to permit one temporary share if no reservation is
eligible. Both modes prefer a verified reservation. The proof runs separately from deployment.

The signed job obtains a short-lived Convex deploy key, checks the exact installed connection,
and measures the DigitalOcean team and region. It checks the deployed worker scope and reads the
test pool's exact repository mount grants. If another share is mountable, the signed revision
must contain matching exclusivity and placement evidence in `ci/compute-reservations.json`.
The job reads that exact filesystem to confirm its size, region and readiness.

| Evidence | What the job does |
| --- | --- |
| One verified exclusive reservation | Use the reserved share and remove only this run's fixture directory. |
| No reservation and temporary creation permitted | Check current Standard pricing and exact-name absence, then create one 50 GiB share. |
| Incomplete evidence, an unexpected existing name, or ambiguous creation | Stop and retain any unresolved receipt. |

The job uses existing repository grants for its seed and cleanup operations. The proof workflow
gets only the installed worker pool and the read-only input. The temporary ID is
`jive-compute-test/compute-check-<run>-1`. Keep the selected attachment, regional default VPC and
exclusive share identity stable through cleanup.

### One temporary share

1. Read the last completed `computeCheck` launch and its connector record. Require a successful mountless
   run on this pool, connection, holder and account, in the approved region, with its machine removed.
   The legacy launcher supplied an empty volume list. Current rows retain the actual assignment.
   Do not call worker get, list or create for placement.
2. A [mountless droplet uses the region's default VPC](https://docs.digitalocean.com/products/networking/vpc/how-to/set-default-vpc/).
   The connector [requests the regional default for a new share](https://github.com/jive-sh/jive-connector-digitalocean/blob/b673ff148cf272659fc9c81b5e8c4fee7906ff8f/src/component/system.ts#L391-L401).
   This proves the placement policy. The public resource omits VPC IDs. If the default changed or the
   approved network is a specific VPC that CI cannot verify, stop. At [published rates](https://docs.digitalocean.com/products/nfs/details/pricing/),
   50 GiB of Standard costs $7.50 for the full month. High Performance starts at 500 GiB.
3. Under the proof lock, require exactly one `missing` response for the exact ID. `computeProof:arm`
   records the absence time and consumes the single allocation attempt before `/ci/compute/create-filesystem`.
   Persist the matching create response with `computeProof:allocated` and wait for the same ID to become
   ready. An acknowledgment of the receipt can be retried. Never retry creation. A lost or invalid create
   reply leaves an ambiguous receipt. A later read alone cannot establish ownership.

### Run and clean up the proof

1. `computeProof:begin` serializes jobs before allocation or staging. It saves the fixture, run, connection,
   Jive ID and deterministic name. The seed helper creates a new directory and writes its owner marker and
   `known.txt`. Confirm helper removal before submitting work.
2. `computeProof:submit` binds only `computeMountCheck.inputs` and calls `workflows:createTask` in one
   transaction. The platform starts `onMountedMachine`. Require the known bytes and `EROFS` on a separate
   write. Verify the launch and removed worker. `computeProof:disable` records the task, worker, file reference
   and result before withdrawing the input. The task retains `machine.json`.
3. On every exit disable the proof, remove its own helper and wait for proof workers to stop. For a
   reservation, check the owner marker, delete only the fixture directory's known files and read back the
   preserved share. For a newly owned share, recheck the exact resource before `/ci/compute/remove-filesystem`
   and confirm `missing` for that same ID. Record the UTC confirmation in the job summary and durable receipt.
4. Bounded retries leave an unresolved receipt open if the job is interrupted or identity is ambiguous.
   Reconcile it before starting another proof. The proof queue stays idle without its input. Normal
   `computeCheck` continues throughout.

## Tests

`bun test test` runs against the anonymous local deployment `convex dev` writes to `.env.local`, and refuses any other.
Start one with `CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way
the deploy pushes to a self-hosted server, then checks that no one without its key can call any internal function, and
that the public ones refuse a caller with no token.
