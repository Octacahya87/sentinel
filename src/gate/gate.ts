import type { RiskPolicy } from "./policy.js";
import type { ProviderVerdict, TradeIntent, VerdictProvider } from "./verdict.js";

export interface GateDecision {
  decision: "EXECUTE" | "BLOCK";
  reasons: string[];
  verdicts: ProviderVerdict[];
  decidedAt: string;
}

/**
 * The gate: internal scanner verdict is mandatory. The external provider is
 * a second opinion only when the policy enables it — DENIED blocks, but
 * UNAVAILABLE never blocks and never grants on its own (the internal
 * verdict still decides). Solo path stays green with the flag off.
 */
export async function evaluateGate(
  intent: TradeIntent,
  internal: VerdictProvider,
  policy: RiskPolicy,
  external?: VerdictProvider,
): Promise<GateDecision> {
  const verdicts: ProviderVerdict[] = [];
  const reasons: string[] = [];

  const allowlisted = policy.allowlist.some((a) => a.toLowerCase() === intent.tokenOut.toLowerCase());
  const internalVerdict = await internal.getVerdict(intent);
  verdicts.push(internalVerdict);

  if (internalVerdict.decision === "DENIED" && !allowlisted) {
    reasons.push(...internalVerdict.reasons.map((r) => `internal: ${r}`));
    return { decision: "BLOCK", reasons, verdicts, decidedAt: new Date().toISOString() };
  }
  if (allowlisted) reasons.push("tokenOut on policy allowlist (scan recorded, not blocking)");

  const warnings = internalVerdict.report?.checks.filter((c) => c.status === "WARN") ?? [];
  if (policy.strictWarnings && warnings.length && !allowlisted) {
    reasons.push(...warnings.map((w) => `strict-warnings: [${w.id}] ${w.reason}`));
    return { decision: "BLOCK", reasons, verdicts, decidedAt: new Date().toISOString() };
  }

  if (policy.externalVerdict.enabled && external) {
    const externalVerdict = await external.getVerdict(intent);
    verdicts.push(externalVerdict);
    if (externalVerdict.decision === "DENIED") {
      reasons.push(...externalVerdict.reasons.map((r) => `external: ${r}`));
      return { decision: "BLOCK", reasons, verdicts, decidedAt: new Date().toISOString() };
    }
    if (externalVerdict.decision === "UNAVAILABLE") {
      reasons.push("external verdict unavailable; internal verdict decides");
      if (policy.externalVerdict.failClosed) {
        return { decision: "BLOCK", reasons, verdicts, decidedAt: new Date().toISOString() };
      }
    } else {
      reasons.push("external verdict GRANTED");
    }
  }

  reasons.push("internal scanner PASS");
  return { decision: "EXECUTE", reasons, verdicts, decidedAt: new Date().toISOString() };
}
