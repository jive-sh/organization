import { componentsGeneric, httpRouter, makeFunctionReference } from "convex/server"
import { computeFunctions, connectorFunctions, installCiHttp, lockCallback, managedWorkerTokenHttp, ORGANIZATION_WORKER_JWKS_PATH, organizationWorkerJwks, PAGES_UPLOAD_PATH, workerHttp } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"
import { connectors, organization } from "./installed"
import { pages } from "./pipelineSites"
import { repositoryAccounts } from "./repositoryAccounts"
import { access } from "./workers"

/** The worker report route: each DigitalOcean worker posts its result here once, with its one-time secret. */
const compute = computeFunctions({ organization, installed: connectors, mount: "computeDigitalOcean", system: "digitalocean", components: componentsGeneric() })
const http = httpRouter()
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport })
const api = connectorFunctions({ organization, installed: connectors, components: componentsGeneric(), repositoryAccounts,
  npmProvisionOnUnprotectedRef: manifest.jive.organization.npmProvisionOnUnprotectedRef })
// Deploy-only CI routes (pipelineJobOf) plus CLI v2 `/ci/connectors/discover` and `/ci/connectors/on` (pipelineJobOf or narrow pipelineCiJobOf).
installCiHttp(http, { organization, installed: connectors, observeJob: repositoryAccounts.observeJob, operations: { ...api.ci, ...compute.ci, ...pages.ci }, lockPreparation: lockCallback("dependencies") })
http.route({ path: PAGES_UPLOAD_PATH, method: "POST", handler: pages.upload })
// The compute workers: the key their tokens are checked with, and their runs' files.
http.route({ path: ORGANIZATION_WORKER_JWKS_PATH, method: "GET", handler: organizationWorkerJwks })
http.route({ path: "/worker/token", method: "POST", handler: managedWorkerTokenHttp({
  organization,
  workflows: { work: ["skillRefinement"], intake: ["skillRefinement"] },
}) })
const worker = (name: string) => makeFunctionReference<any>(`workers:${name}`) as any
const workerRoutes = workerHttp(access, { runAllowed: worker("runAllowed"), fileAllowed: worker("fileAllowed"), recordFile: worker("recordFile"), recordFeedback: worker("recordFeedback"), forgetFile: worker("forgetFile") })
http.route({ path: "/worker/files", method: "POST", handler: workerRoutes.storeFile })
http.route({ path: "/worker/files", method: "GET", handler: workerRoutes.readFile })
http.route({ path: "/worker/feedback", method: "POST", handler: workerRoutes.addFeedback })
export default http
