import { componentsGeneric } from "convex/server";
import { Option } from "effect";
import { CONNECTOR_DEFAULTS, connectorFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";
import { repositoryAccounts } from "./repositoryAccounts";

/**
 * The functions over the organization's connectors. `connections` (the organization's own inventory),
 * `serverEnvironment`, `configurePasskeySigners`, `signPasskey`, `runDeploySetup`, `removeResource` and `sealForImport` are
 * internal.
 * `call`, `issue` and `allow` are public, for a job the CI gate lets in (`auth.config.ts`) or a person Jive signed a token for, and each connector
 * checks the caller's grant before it acts; `caller` says who the server takes the caller for, which the deploy checks
 * with its own job's token. `groups`, `request`, `startSignIn`, `pollSignIn`, `disconnect` and `completeSetupStep`
 * are the app's Connectors flow, for the organization's people. `discover`, `connect`, `pollConnect`, `disconnect`,
 * `on`, `setProviderDefault`, `clearProviderDefault`, `setBinding` and `removeBinding` (plus the internal `_cliState`
 * and alias/pending helpers) back the generic CLI v2 `jive org jive-sh connector list|connect|disconnect|on` surface.
 *
 * npm remains connected on this deployment between deploys. Its repository pins and grants authorize npm publishing,
 * and `configurePasskeySigners` lets `packageRegistryNpm` sign npm's page with the organization's passkey, for npm's site
 * alone.
 */
export const {
  connections,
  serverEnvironment,
  configurePasskeySigners,
  runDeploySetup,
  removeResource,
  signPasskey,
  call,
  issue,
  allow,
  caller,
  sealForImport,
  groups,
  request,
  startSignIn,
  pollSignIn,
  disconnect,
  completeSetupStep,
  markPasskeyVerified,
  discover,
  connect,
  pollConnect,
  on,
  setProviderDefault,
  clearProviderDefault,
  setBinding,
  removeBinding,
  _storePasskeySigners,
  _passkeySignerMount,
  _cliState,
  _recordConnectionAlias,
  _deleteConnectionAlias,
  _recordPendingConnect,
  _readPendingConnect,
  _clearPendingConnect,
} = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...teamAuth(organizationDefinition.policy),
  organization,
  installed: connectors,
  declaredResources: organizationDefinition.resources,
  workflows: organizationDefinition.workflows,
  maybeRepositoryAccounts: Option.some(repositoryAccounts),
  components: componentsGeneric(),
});
