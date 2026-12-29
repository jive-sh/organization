import { componentsGeneric, httpRouter } from "convex/server";
import { Option } from "effect";
import {
  CI_HTTP_DEFAULTS,
  computeFunctions,
  CONNECTOR_DEFAULTS,
  connectorFunctions,
  installCiHttp,
  installSessionSyncHttp,
  lockCallback,
  workerHttp,
} from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { internalReference } from "./references";
import { repositoryAccounts } from "./repositoryAccounts";
import { access } from "./workers";

/** The worker report route: each DigitalOcean worker posts its result here once, with its one-time secret. */
const compute = computeFunctions({
  organization,
  installed: connectors,
  mount: "computeDigitalOcean",
  system: "digitalocean",
  components: componentsGeneric(),
});
const http = httpRouter();
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });
const api = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  organization,
  installed: connectors,
  components: componentsGeneric(),
  maybeRepositoryAccounts: Option.some(repositoryAccounts),
});
// Deploy-only CI routes (pipelineJobOf) plus CLI v2 `/ci/connectors/discover` and `/ci/connectors/on` (pipelineJobOf or narrow pipelineCiJobOf).
installCiHttp(http, {
  ...CI_HTTP_DEFAULTS,
  organization,
  installed: connectors,
  maybeObserveJob: Option.some(repositoryAccounts.observeJob),
  operations: { ...api.ci, ...compute.ci },
  maybeLockPreparation: Option.some(lockCallback("dependencies")),
});
installSessionSyncHttp(http, { organization });
const workerRoutes = workerHttp(access, {
  runAllowed: internalReference<"query">("workers:runAllowed"),
  fileAllowed: internalReference<"query">("workers:fileAllowed"),
  recordFile: internalReference<"mutation">("workers:recordFile"),
  recordFeedback: internalReference<"mutation">("workers:recordFeedback"),
  retractFeedback: internalReference<"mutation">("workers:retractFeedback"),
  forgetFile: internalReference<"mutation">("workers:forgetFile"),
});
http.route({ path: "/worker/files", method: "POST", handler: workerRoutes.storeFile });
http.route({ path: "/worker/files", method: "GET", handler: workerRoutes.readFile });
http.route({ path: "/worker/feedback", method: "POST", handler: workerRoutes.addFeedback });
http.route({ path: "/worker/feedback/retract", method: "POST", handler: workerRoutes.retractFeedback });
export default http;
