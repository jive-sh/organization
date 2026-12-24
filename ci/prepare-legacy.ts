import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Path } from "effect"

// Earlier published definitions execute Workflow.make at import. Load their unchanged sources with
// their own platform peer so that testing an upgrade does not run old declarations through v4.
const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.resolve(".files/legacy")
  const scope = path.join(directory, "node_modules", "@jive-sh")
  yield* fs.makeDirectory(scope, { recursive: true })
  const peer = path.join(scope, "workflow-platform")
  yield* fs.remove(peer, { force: true })
  yield* fs.symlink(path.resolve("node_modules/workflow-platform-v2"), peer)
  for (const [dependency, fixture] of [
    ["previous-skill-refinement", "v07"],
    ["installed-skill-refinement", "v08"],
    ["previous-command-docs", "docs03"],
  ] as const) {
    const entry = yield* path.fromFileUrl(new URL(import.meta.resolve(dependency + "/workflows")))
    yield* fs.copy(path.dirname(path.dirname(entry)), path.join(directory, fixture), { overwrite: true })
  }
})

await Effect.runPromise(Effect.provide(prepare, BunServices.layer))
