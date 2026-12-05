import type { Address } from "viem";
import type { ChainReader } from "../chain/reader.js";
import { scanToken } from "../scanner/scanner.js";
import type { ScanReport } from "../scanner/types.js";

/**
 * Verdict-provider interface — the seam the gate is built around.
 * Provider #1 is Sentinel's internal scanner. An external signed-verdict
 * provider (the Naysayer x402 adapter) slots in as provider #2 without
 * rework: the gate only knows this interface, and the solo path never
 * depends on the external provider (feature-flagged, see gate.ts).
 */
export interface TradeIntent {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** Liquidity pair for tokenOut when known from the quote route. */
  pair?: Address;
  swapper: Address;
}

export interface ProviderVerdict {
  provider: string;
  decision: "GRANTED" | "DENIED" | "UNAVAILABLE";
  reasons: string[];
  /** Full scan report when the provider is the internal scanner. */
  report?: ScanReport;
  /** Raw external payload (signature, timestamp...) for the attestation log. */
  raw?: unknown;
}

export interface VerdictProvider {
  readonly name: string;
  getVerdict(intent: TradeIntent): Promise<ProviderVerdict>;
}

export class InternalScannerProvider implements VerdictProvider {
  readonly name = "sentinel-scanner";
  constructor(private readonly reader: ChainReader) {}

  async getVerdict(intent: TradeIntent): Promise<ProviderVerdict> {
    // A reader bound to another chain would silently scan the wrong
    // contracts. Refuse instead of attesting evidence from the wrong chain.
    if (intent.chainId !== this.reader.chainId) {
      return {
        provider: this.name,
        decision: "DENIED",
        reasons: [
          `chain mismatch: intent chain ${intent.chainId} but scanner reader on chain ${this.reader.chainId}`,
        ],
      };
    }
    const report = await scanToken(
      { chainId: intent.chainId, token: intent.tokenOut, pair: intent.pair, holder: intent.swapper },
      { reader: this.reader },
    );
    return {
      provider: this.name,
      decision: report.verdict === "PASS" ? "GRANTED" : "DENIED",
      reasons: report.reasons,
      report,
    };
  }
}

/** Expected x402 verdict payload from an external signed-verdict oracle. */
export interface ExternalVerdictPayload {
  token: Address;
  chainId: number;
  decision: "GRANTED" | "DENIED";
  timestamp: number;
  nonce: string;
  /** Signer address the verdict signature must recover to. */
  signer: Address;
  signature: `0x${string}`;
}

/**
 * External signed-verdict provider — the extension point, not a claimed
 * integration. Sentinel ships solo: this provider is feature-flagged OFF
 * in the policy, no external oracle is contacted in the demo path, and
 * the gate treats UNAVAILABLE as "internal verdict decides" (never
 * fail-open). The transport + payload validation below are real so a
 * future signed-verdict oracle can slot in without gate rework; signature
 * verification would land with that integration.
 */
export class ExternalVerdictProvider implements VerdictProvider {
  readonly name = "external-x402";
  constructor(
    private readonly url: string,
    private readonly expectedSigner?: Address,
  ) {}

  async getVerdict(intent: TradeIntent): Promise<ProviderVerdict> {
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: intent.tokenOut,
          chainId: intent.chainId,
          amountIn: intent.amountIn.toString(),
          swapper: intent.swapper,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { provider: this.name, decision: "UNAVAILABLE", reasons: [`oracle HTTP ${res.status}`] };
      const payload = (await res.json()) as ExternalVerdictPayload;
      const problems = this.validate(payload, intent);
      if (problems.length) {
        return { provider: this.name, decision: "UNAVAILABLE", reasons: problems, raw: payload };
      }
      return {
        provider: this.name,
        decision: payload.decision,
        reasons: [`external verdict ${payload.decision} by ${payload.signer}`],
        raw: payload,
      };
    } catch (err) {
      return { provider: this.name, decision: "UNAVAILABLE", reasons: [`oracle unreachable: ${(err as Error).message}`] };
    }
  }

  private validate(payload: ExternalVerdictPayload, intent: TradeIntent): string[] {
    const problems: string[] = [];
    if (payload.token?.toLowerCase() !== intent.tokenOut.toLowerCase()) problems.push("verdict token mismatch");
    if (payload.chainId !== intent.chainId) problems.push("verdict chain mismatch");
    if (payload.decision !== "GRANTED" && payload.decision !== "DENIED") problems.push("verdict decision invalid");
    if (Math.abs(Date.now() / 1000 - payload.timestamp) > 300) problems.push("verdict timestamp stale (>5m)");
    if (this.expectedSigner && payload.signer?.toLowerCase() !== this.expectedSigner.toLowerCase()) {
      problems.push("verdict signer not the expected oracle signer");
    }
    return problems;
  }
}
