import { computeScope } from "./computeScope";
import { defineApp } from "convex/server";
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js";
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js";
import backendHostConvex from "jive-connector-convex/convex.config.js";
import computeDigitalOcean from "jive-connector-digitalocean/convex.config.js";
import cloudflare from "jive-connector-cloudflare/convex.config.js";
import github from "jive-connector-github/convex.config.js";
import maple from "jive-connector-maple/convex.config.js";
import packageRegistryNpm from "jive-connector-npm/convex.config.js";
import taskBoardJira from "jive-connector-jira/convex.config.js";
import { connectors, workflowNames } from "./installed";

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs the workflow
 * platform's component once for each workflow `installed.ts` names, under that name, and each connector in
 * `installed.ts` under its mount name, sealing under this server's own `CONNECTION_KEY`, with the environment Jive's
 * server gave the same component, except Jira's and Convex's OAuth clients. It reads the workflows' names alone, never
 * their definitions, because Convex evaluates this config within one second on every push.
 */
const app = defineApp({ env: connectorAppEnv });
installWorkflows({ app, component: workflowPlatform, workflowNames });
installConnectors({
  app,
  installed: connectors,
  components: {
    github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
    packageRegistryNpm: { component: packageRegistryNpm, env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, REQUIRE_ACCOUNT_ACTIVATION: "true" } },
    // Signs in by the Convex CLI device grant on this deployment (jive-connector-convex 0.2.0), so it needs no OAuth client.
    backendHostConvex: { component: backendHostConvex, env: {} },
    // Mounted with no OAuth client: where its client secret lives is an open decision, so it does not sign in yet.
    taskBoardJira: { component: taskBoardJira, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
    cloudflare: { component: cloudflare, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
    computeDigitalOcean: {
      component: computeDigitalOcean,
      env: { WORKER_REPORT_URL: app.env.WORKER_REPORT_URL, WORKER_SCOPED_POOL: computeScope.workerScopedPool },
    },
    // Signs in by Maple's CLI device grant on this deployment, sealing its API key and managed OTLP source token.
    maple: { component: maple, env: {} },
  },
});

export default app;
