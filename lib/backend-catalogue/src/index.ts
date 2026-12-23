/**
 * @workspace/backend-catalogue — the shared source of truth for OmniProject's
 * three integration planes, each modelled the same way (neutral manifest +
 * capabilities kept SEPARATE from its concrete tools, linked into one definition):
 *
 *   - BACKENDS — systems of record (./backend-manifest + ./backend-catalogue), with
 *     the n8n binding + workflow generator (./workflow-generator).
 *   - BROKERS  — the automation/translation layer (./broker-catalogue).
 *   - OUTPUTS  — the outward interfaces: MCP, OData, BI, metrics, exports, events
 *     (./output-catalogue).
 *   - NOTIFICATIONS — the channels alerts are delivered TO: Slack, Teams, email,
 *     incident tools (./notification-catalogue).
 *
 * Referenced by BOTH the gateway and the setup wizard, so they can never drift.
 * Pure data + pure functions, zero runtime dependencies.
 */
export * from "./backend-manifest";
export * from "./backend-catalogue";
export * from "./key-format";
export * from "./workflow-generator";
export * from "./n8n-gateway-auth";
export * from "./broker-catalogue";
export * from "./output-catalogue";
export * from "./notification-catalogue";
export * from "./planes";
export * from "./methodology-catalogue";
export * from "./methodology-invariants";
export * from "./methodology-deploy";
export * from "./delegation-policy";
export * from "./catalogue-base";
export * from "./vocabulary-base";
export * from "./predicate";
export * from "./deployment-type-catalogue";
export * from "./deployment-profile-catalogue";
export * from "./deployment-resolve";
export * from "./deployment-settings";
export * from "./persona-catalogue";
export * from "./methodology-rulesets";
export * from "./drill-to";
export * from "./def-compose";
export * from "./def-constraints";
export * from "./field-primitive-catalogue";
export * from "./field-validation";
export * from "./primitive-safety";
export * from "./container-constraints";
export * from "./def-refs";
export * from "./report-catalogue";
export * from "./num";
export * from "./depreciation";
export * from "./evm";
export * from "./critical-path";
export * from "./monte-carlo";
export * from "./run-rate";
export * from "./pert";
export * from "./funding";
export * from "./portfolio-select";
export * from "./capacity";
export * from "./sort-filter";
export * from "./priority-weights";
export * from "./work-vocabulary";
export * from "./task-vocabulary";
export * from "./energy-vocabulary";
export * from "./task-context-vocabulary";
export * from "./severity-vocabulary";
export * from "./impact-vocabulary";
export * from "./likelihood-vocabulary";
export * from "./rag-vocabulary";
export * from "./currency";
export * from "./consolidation";
export * from "./mapping-catalogue";
export * from "./form-catalogue";
export * from "./automation-catalogue";
export * from "./template-catalogue";
export * from "./preset-catalogue";
export * from "./settings-preset-catalogue";
export * from "./wiki-catalogue";
export * from "./canvas-catalogue";
export * from "./proof-catalogue";
export * from "./goal-catalogue";
export * from "./invoice-catalogue";
export * from "./marketplace-catalogue";
export * from "./registry-catalogue";
export * from "./primitive-schema";
export * from "./primitive-catalogue";
export * from "./widget-catalogue";
export * from "./component-library";
export * from "./screen-catalogue";
export * from "./screen-def-catalogue";
export * from "./plane-verifier";
export * from "./vendor-schema";
export * from "./vendor-overlay";
export * from "./view-catalogue";
export * from "./compatibility";
export * from "./notification-routing";
export * from "./notification-kinds";
export * from "./notification-prefs";
export * from "./field-vocabulary";
export * from "./methodology-pack";
export * from "./entity-resolution";
export * from "./dashboard-preset-catalogue";
export * from "./rollup";
export * from "./methodology-group";
export * from "./composition";
export * from "./prioritise";
export * from "./scenario";
export * from "./benefit-monte-carlo";
export * from "./reassignment";
export * from "./multi-currency-evm";
export * from "./stage-gate";
export * from "./health-score";
export * from "./okr-linkage";
export * from "./demand-dedup";
export * from "./exec-digest";
export * from "./pi-forecast";
export * from "./cross-team-critical-path";
export * from "./authz-policy";
export * from "./access-review";
export * from "./separation-of-duties";
export * from "./human-delegation";
export * from "./task-dependencies";
export * from "./task-workload";
export * from "./task-bulk";
export * from "./plan-my-day";
export * from "./msproject-xml";
export * from "./risk-register";
export * from "./methodology-gates";
export * from "./flow-metrics";
export * from "./velocity";
export * from "./skills-gap";
export * from "./benefit-realisation";
export * from "./sprint-metrics";
export * from "./cycle-time";
export * from "./hierarchy-rollup";
