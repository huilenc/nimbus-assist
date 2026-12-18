import crypto from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { REFUND_APPROVAL_THRESHOLD_USD, WITHDRAWAL_APPROVAL_THRESHOLD_USD } from "./compliance.ts";

const POLICIES_DIR = path.join(process.cwd(), "policies");

/**
 * Values that policies can reference as {{NAME}}. They come from the same
 * constants the code enforces, so the text the model reads and the rule the
 * code applies can never drift apart.
 */
const POLICY_VARIABLES: Record<string, string> = {
  REFUND_APPROVAL_THRESHOLD_USD: String(REFUND_APPROVAL_THRESHOLD_USD),
  WITHDRAWAL_APPROVAL_THRESHOLD_USD: String(WITHDRAWAL_APPROVAL_THRESHOLD_USD),
};

export type PolicyFileEntry = {
  name: string;
  content: string;
};

export type PolicyBundle = {
  /** Short SHA-256 digest of all committed .md, .cedar, and .cedarschema files. */
  version: string;
  markdownFiles: PolicyFileEntry[];
  cedarFiles: PolicyFileEntry[];
  defaultInstructions: string;
};

/**
 * Loads all plain-text (.md) and Cedar (.cedar + .cedarschema) policy files
 * in deterministic order and computes a cryptographic version hash over them.
 */
export async function loadPolicyBundle(): Promise<PolicyBundle> {
  const entries = (await readdir(POLICIES_DIR)).sort();
  const mdNames = entries.filter((file) => file.endsWith(".md"));
  const cedarNames = entries.filter((file) => file.endsWith(".cedar") || file.endsWith(".cedarschema"));

  const [mdRaw, cedarRaw] = await Promise.all([
    Promise.all(mdNames.map(async (name) => ({ name, content: await readFile(path.join(POLICIES_DIR, name), "utf8") }))),
    Promise.all(cedarNames.map(async (name) => ({ name, content: await readFile(path.join(POLICIES_DIR, name), "utf8") }))),
  ]);

  const markdownFiles = mdRaw.map(({ name, content }) => ({
    name,
    content: fillVariables(content),
  }));

  const hash = crypto.createHash("sha256");
  for (const file of [...markdownFiles, ...cedarRaw]) {
    hash.update(file.name);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }

  return {
    version: hash.digest("hex").slice(0, 10),
    markdownFiles,
    cedarFiles: cedarRaw,
    defaultInstructions: markdownFiles.map((f) => f.content).join("\n\n---\n\n"),
  };
}

/** Reads every policies/*.md file (in name order) and returns the instructions + version hash. */
export async function loadPolicies(): Promise<{
  instructions: string;
  policyVersion: string;
}> {
  const bundle = await loadPolicyBundle();
  return {
    instructions: bundle.defaultInstructions,
    policyVersion: bundle.version,
  };
}

function fillVariables(text: string): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    const value = POLICY_VARIABLES[name];
    // Fail loudly: a typo in a committed policy should break early instead of reaching the model.
    if (value === undefined) throw new Error(`Unknown policy variable {{${name}}}`);
    return value;
  });
}
