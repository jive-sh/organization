import { Option, Schema } from "effect"
import { runManagedTurn as previousTurn } from "../../.files/legacy/v07/index"
import { skillRefinement } from "../../.files/legacy/v07/generated/workflows"

const source = Option.getOrThrow(skillRefinement.package)
const entrySteps = new Set(skillRefinement.graph.lines.flatMap(line =>
  "event" in line.from && "step" in line.to ? [line.to.step] : []))
const pathOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ path: Schema.String })))
const take = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  path: Schema.Literal("workers:take"),
  format: Schema.Literal("convex_encoded_json"),
  args: Schema.Tuple([Schema.Struct({
    worker: Schema.String,
    leaseMs: Schema.Number,
    steps: Schema.Array(Schema.Struct({ workflow: Schema.Literal("skillRefinement"), step: Schema.String })),
  })]),
})), { onExcessProperty: "error" })

/**
 * Recovery entry point for the managed host only. The published 0.7 worker accepts a transport but omits
 * its package version. Report its actual version and let workers:take check registration on every claim.
 * Never start a new pass or a timer turn while draining an old pass.
 */
export function runManagedTurn(input: Parameters<typeof previousTurn>[0]) {
  const request = input.request ?? fetch
  return previousTurn({
    ...input,
    request: (async (url: string | URL | Request, init?: RequestInit) => {
      if (pathOf(init?.body).path !== "workers:take") return request(url, init)
      const call = take(init?.body)
      const [offer] = call.args
      const steps = offer.steps.filter(({ step }) => !entrySteps.has(step))
      const args = [{ ...offer, steps, packageVersions: { [skillRefinement.name]: source.version } }]
      return request(url, { ...init, body: JSON.stringify({ ...call, args }) })
    }) as typeof fetch,
  })
}
