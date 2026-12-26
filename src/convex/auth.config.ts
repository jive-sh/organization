import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js";
import { connectors, organization } from "./installed";

/** Trusts its installed git host connectors' pipeline issuers and keys, and Jive's issuer for organization workers and app members. */
export default organizationAuthConfig({ organization, installed: connectors });
