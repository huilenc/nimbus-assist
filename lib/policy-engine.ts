/**
 * The policy engine: every money movement the agent attempts is authorized
 * here, against the Cedar policies in policies/*.cedar.
 *
 * The plain-text policies (policies/*.md) tell the model how to behave, but a
 * prompt is a suggestion, not a guarantee. What MUST hold lives in .cedar files
 * and is evaluated with Cedar, the open-source policy language AWS uses to
 * authorize agent tool calls (Bedrock AgentCore Policy). The model can't talk
 * its way around it.
 *
 * Why a policy language instead of `if`s in TypeScript:
 * - Compliance can read, review and diff the rules without reading code.
 * - Deny by default, and a `forbid` always wins over a `permit`.
 * - Policies are validated against a schema when they load, so a typo fails
 *   loudly instead of silently never matching.
 * - Every decision says which policies produced it (the audit trail).
 *
 * Only steps import this module: it reads files and loads WASM, which the
 * workflow sandbox doesn't allow.
 */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import * as cedar from "@cedar-policy/cedar-wasm/nodejs";

const POLICIES_DIR = path.join(process.cwd(), "policies");

type LoadedPolicies = {
  schema: string;
  /** Policy text by @id, so decisions report readable IDs. */
  policies: Record<string, string>;
  /** @reason annotation by @id. */
  reasons: Record<string, string>;
};

let loaded: LoadedPolicies | undefined;

/** Parses and validates every policies/*.cedar file once. Throws if anything is wrong. */
export function loadPolicies(): LoadedPolicies {
  if (loaded) return loaded;

  const schema = readFileSync(path.join(POLICIES_DIR, "nimbus.cedarschema"), "utf8");
  const files = readdirSync(POLICIES_DIR).filter((f) => f.endsWith(".cedar")).sort();
  if (files.length === 0) throw new Error("No Cedar policies found in policies/");

  const policies: Record<string, string> = {};
  const reasons: Record<string, string> = {};

  for (const file of files) {
    const text = readFileSync(path.join(POLICIES_DIR, file), "utf8");

    // Cedar names policies policy0, policy1... Re-key them by their @id
    // annotation so a decision says "over_auto_approval_limit", not "policy4".
    const parts = cedar.policySetTextToParts(text);
    if (parts.type === "failure") {
      throw new Error(`${file}: ${parts.errors.map((e) => e.message).join("; ")}`);
    }
    for (const policy of parts.policies) {
      const json = cedar.policyToJson(policy);
      if (json.type === "failure") throw new Error(`${file}: a policy failed to parse`);
      const { id, reason } = json.json.annotations ?? {};
      if (!id) throw new Error(`${file}: every policy needs an @id:\n${policy}`);
      if (policies[id]) throw new Error(`${file}: duplicate policy @id("${id}")`);
      policies[id] = policy;
      if (reason) reasons[id] = reason;
    }
  }

  const validation = cedar.validate({
    schema,
    policies: { staticPolicies: policies },
    validationSettings: { mode: "strict" },
  });
  if (validation.type === "failure") {
    throw new Error(`Cedar policies failed to load: ${validation.errors.map((e) => e.message).join("; ")}`);
  }
  if (validation.validationErrors.length > 0) {
    const details = validation.validationErrors.map((e) => `${e.policyId}: ${e.error.message}`);
    throw new Error(`Cedar policies don't match the schema: ${details.join("; ")}`);
  }

  loaded = { schema, policies, reasons };
  return loaded;
}

export type Decision = {
  allowed: boolean;
  /** IDs of the policies that produced the decision (permits if allowed, forbids if not). */
  policyIds: string[];
  errors: string[];
};

type EntityRef = { type: string; id: string };
type CedarValue = string | number | boolean | { __entity: EntityRef };

export function authorize(request: {
  action: string;
  customerId: string;
  resource: EntityRef & { attrs: Record<string, CedarValue> };
  context: Record<string, string | number | boolean>;
}): Decision {
  const { schema, policies } = loadPolicies();
  const customer = { type: "Nimbus::Customer", id: request.customerId };
  const resource = { type: request.resource.type, id: request.resource.id };

  const answer = cedar.isAuthorized({
    principal: customer,
    action: { type: "Nimbus::Action", id: request.action },
    resource,
    context: request.context,
    schema,
    validateRequest: true,
    policies: { staticPolicies: policies },
    entities: [
      { uid: customer, attrs: {}, parents: [] },
      { uid: resource, attrs: request.resource.attrs, parents: [] },
    ],
  });

  if (answer.type === "failure") {
    return { allowed: false, policyIds: [], errors: answer.errors.map((e) => e.message) };
  }
  const { decision, diagnostics } = answer.response;
  const errors = diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`);
  // Cedar skips a policy that errors. For a `forbid` that would mean failing
  // OPEN, so any evaluation error counts as "not allowed" (fail closed).
  return { allowed: decision === "allow" && errors.length === 0, policyIds: diagnostics.reason, errors };
}

/**
 * Human-readable reasons for a denied decision: the @reason of each forbid
 * that matched, plus any evaluation error. Shown to approvers in Slack.
 */
export function explain(decision: Decision): string[] {
  const { reasons } = loadPolicies();
  return [
    ...decision.policyIds.filter((id) => reasons[id]).map((id) => reasons[id]),
    ...decision.errors.map((e) => `Policy check failed, sent to a human: ${e}`),
  ];
}

/** The Customer entity reference, for `owner` attributes. */
export function customerRef(customerId: string): { __entity: EntityRef } {
  return { __entity: { type: "Nimbus::Customer", id: customerId } };
}

/** Cedar has no decimals: amounts go in as integer cents. */
export function toCents(usd: number): number {
  return Math.round(usd * 100);
}
