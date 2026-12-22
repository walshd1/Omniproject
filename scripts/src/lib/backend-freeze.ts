/**
 * Backend-catalogue growth freeze.
 *
 * The catalogue's backends are all "catalogued" — declarative JSON built from
 * public API docs, never exercised against a real live instance (see
 * `VerificationStatus` in `lib/backend-catalogue/src/backend-manifest.ts`). Rather
 * than keep adding breadth on an unverified foundation, the catalogue is frozen at
 * its current size until a flagship set spanning the catalogue's major categories
 * (PM, CRM, ITSM, ERP) is actually verified end-to-end. See
 * `lib/backend-catalogue/vendors/README.md#catalogue-freeze` for the policy this
 * backs and how to lift it.
 *
 * The baseline was raised from 41 to 42 to admit `invoice-ninja` — the billing
 * system-of-record category (the `financials` capability) had no dedicated
 * connector, and Invoice Ninja is open-source + self-hostable so it can actually
 * be verified without a paid tenant.
 *
 * Raised again from 42 to 43 to admit `xwiki` — the wiki / knowledge-base category
 * had no connector, and XWiki (XWiki SAS, France) is open-source + self-hostable so
 * it too can be verified against a live instance without a paid tenant. The freeze
 * otherwise holds: no 44th backend until the flagship set below is verified.
 *
 * SCOPE: this is a build-time contribution policy (called from `gen-vendors.ts`,
 * which embeds the SHIPPED catalogue), not a runtime security control. A
 * deployment's own `$OMNI_CONFIG_DIR/vendors/backends/*.json` overlay is schema
 * -validated at boot but is NOT subject to this freeze — that overlay is trusted
 * operator config, not catalogue growth this policy is meant to gate.
 */

export const CATALOGUE_BASELINE_COUNT = 43;

export const FLAGSHIP_BACKEND_IDS = ["jira", "asana", "salesforce", "servicenow", "sap"] as const;

export interface VerifiableBackend {
  id: string;
  verification?: string;
}

/**
 * Throws if the catalogue has grown past its baseline while any flagship backend
 * is still unverified. Adding a 42nd+ backend is fine once every flagship id below
 * carries `"verification": "verified"`.
 */
export function checkCatalogueFreeze(backends: VerifiableBackend[]): void {
  if (backends.length <= CATALOGUE_BASELINE_COUNT) return;
  const unverified = FLAGSHIP_BACKEND_IDS.filter(
    (id) => backends.find((b) => b.id === id)?.verification !== "verified",
  );
  if (unverified.length === 0) return;
  throw new Error(
    `Backend catalogue is frozen at ${CATALOGUE_BASELINE_COUNT} backends until the flagship set is verified ` +
      `against a live instance. Still unverified: ${unverified.join(", ")}. ` +
      "See lib/backend-catalogue/vendors/README.md#catalogue-freeze.",
  );
}
