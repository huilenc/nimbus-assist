import { DurableAgent } from "@workflow/ai/agent";
import { getWorkflowMetadata, getWritable } from "workflow";
import type { ModelMessage, UIMessageChunk } from "ai";
import { approvalTimeoutMs } from "@/lib/approvals";
import { containsSensitivePaymentData, redactSensitiveText } from "@/lib/pii";
import { loadPolicies } from "@/lib/policies";
import { getCustomer } from "@/lib/core-banking";
import { supportTools, type AgentRunContext } from "./support-tools";
import { recordAudit } from "./steps/audit";
import { emitStreamError } from "./steps/ui";

/** Hard cap on model ↔ tool round trips per turn (the default is unlimited). */
const MAX_STEPS = 10;

/**
 * One customer turn of Nimbus Assist.
 *
 * The workflow only orchestrates; everything that touches the outside world
 * (policies on disk, env config, account data, Slack, the model) runs inside
 * steps, so the run can be suspended for hours (waiting for an approver or
 * human guidance) and resumed with 100% deterministic replay.
 */
export async function supportAgentWorkflow(messages: ModelMessage[]) {
  "use workflow";

  const config = await loadRunConfig();
  const runId = getWorkflowMetadata().workflowRunId;
  const runContext: AgentRunContext = {
    policyVersion: config.policyVersion,
    approvalTimeoutMs: config.approvalTimeoutMs,
  };

  const allToolNames = Object.keys(supportTools);
  const nonMoneyTools = allToolNames.filter((name) => name !== "issueRefund" && name !== "processWithdrawal");

  // Detect and scrub card PANs / CVV / PIN / OTP before anything reaches the LLM.
  // When the latest user turn contains payment secrets, disable money-movement
  // tools for this turn so the agent MUST warn the customer immediately and ask
  // for a clean confirmation before moving funds or pausing on Slack.
  const userSharedSensitiveData = containsSensitivePaymentData(latestUserText(messages));
  const safeMessages = redactModelMessages(messages);
  const turnInstructions = userSharedSensitiveData
    ? `${config.instructions}\n\n# Safety notice for this turn\nThe customer's latest message included a full card number, CVV, PIN, or code (already redacted before reaching you). Money-movement tools are disabled for this turn. Warn the customer right away in their language never to share sensitive card details or codes in chat, look up their transaction if helpful, and ask them to confirm before you submit the request on the next turn.`
    : config.instructions;

  const agent = new DurableAgent({
    model: config.model,
    instructions: turnInstructions,
    tools: supportTools,
    experimental_context: runContext,
    // Keep interactive support turns snappy on OpenAI reasoning models;
    // deterministic guardrails (Cedar + prepareStep) enforce all hard rules.
    ...(config.model.startsWith("openai/gpt-5")
      ? { providerOptions: { openai: { reasoningEffort: "low" } } }
      : {}),
    // Deterministic turn guardrails:
    // 1. After asking a specialist for guidance, disable money-movement tools
    //    for the rest of THIS turn so the agent presents the offer first.
    // 2. If the customer pasted a card PAN / CVV / PIN / OTP in this turn,
    //    disable money-movement tools so the agent warns them immediately
    //    instead of pausing silently on Slack.
    prepareStep: ({ steps }) => {
      const askedGuidanceThisTurn = steps.some((step) =>
        step.toolCalls?.some((call) => call.toolName === "requestHumanGuidance"),
      );
      return askedGuidanceThisTurn || userSharedSensitiveData ? { activeTools: nonMoneyTools } : {};
    },
    // Privacy-first telemetry: emit OpenTelemetry spans without shipping raw
    // customer financial messages to external collectors.
    experimental_telemetry: {
      isEnabled: true,
      functionId: "nimbus-support-agent",
      recordInputs: false,
      recordOutputs: false,
      metadata: {
        policyVersion: config.policyVersion,
      },
    },
  });

  await agent.stream({
    messages: safeMessages,
    writable: getWritable<UIMessageChunk>(),
    maxSteps: MAX_STEPS,
    onFinish: async ({ steps, totalUsage, finishReason }) => {
      await recordAudit({
        runId,
        policyVersion: config.policyVersion,
        type: "run_completed",
        actor: "agent",
        outcome: finishReason,
        summary: `Completed turn in ${steps.length} step(s) · ${config.model}`,
        metrics: {
          model: config.model,
          steps: steps.length,
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
          finishReason,
        },
      });
    },
    // Runs before the stream is closed, so the client still receives this.
    // The run is still marked as failed afterwards (good for the audit trail).
    onError: async ({ error }) => {
      await emitStreamError(customerFacingError(error));
    },
  });
}

function latestUserText(messages: ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    return msg.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function redactModelMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "user") return msg;
    if (typeof msg.content === "string") {
      return { ...msg, content: redactSensitiveText(msg.content) };
    }
    return {
      ...msg,
      content: msg.content.map((part) =>
        part.type === "text" ? { ...part, text: redactSensitiveText(part.text) } : part,
      ),
    };
  });
}

function customerFacingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/rate limit/i.test(message)) {
    return "Nimbus Assist is receiving too many requests right now. Please try again in a minute.";
  }
  return "Nimbus Assist couldn't finish this reply. Please try again.";
}

/**
 * Policies + env config + session context, loaded once per run inside a step
 * and recorded in the workflow event log. A run resumed hours later keeps the
 * exact rules, model, and timeout it started with.
 */
async function loadRunConfig() {
  "use step";
  const [{ instructions: policies, policyVersion }, customer] = await Promise.all([
    loadPolicies(),
    getCustomer(),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const model = process.env.AI_MODEL ?? "openai/gpt-5-mini";

  const instructions = `${policies}

---

# Session context
- Today's date: ${today}
- Authenticated customer: ${customer.name} (ID ${customer.id})
- Active policy version: v${policyVersion}`;

  return {
    instructions,
    policyVersion,
    model,
    approvalTimeoutMs: approvalTimeoutMs(),
  };
}
