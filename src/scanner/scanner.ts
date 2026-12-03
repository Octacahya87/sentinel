import type { ChainReader } from "../chain/reader.js";
import { checkContractExists, checkHoneypot, checkLiquidity, checkOwnerPowers, checkProxy, checkSource } from "./checks.js";
import { fetchSourcify, type SourcifyResult } from "./sourcify.js";
import { SCANNER_VERSION, type ScanContext, type ScanReport } from "./types.js";

export interface ScannerDeps {
  reader: ChainReader;
  /** Injectable for tests; defaults to the live Sourcify lookup. */
  sourcify?: (chainId: number, token: ScanContext["token"]) => Promise<SourcifyResult>;
}

/**
 * Scanner v1: structured PASS/BLOCK verdict with per-check evidence.
 * BLOCK if any check blocks; warnings are surfaced, never hidden in a score.
 */
export async function scanToken(ctx: ScanContext, deps: ScannerDeps): Promise<ScanReport> {
  const sourcify = await (deps.sourcify ?? fetchSourcify)(ctx.chainId, ctx.token);
  const exists = await checkContractExists(deps.reader, ctx);
  const checks = [exists];
  if (exists.status !== "BLOCK") {
    const [proxy, powers, liquidity, honeypot] = await Promise.all([
      checkProxy(deps.reader, ctx),
      checkOwnerPowers(deps.reader, ctx, sourcify),
      checkLiquidity(deps.reader, ctx),
      checkHoneypot(deps.reader, ctx),
    ]);
    checks.push(proxy, powers, checkSource(sourcify), liquidity, honeypot);
  }
  const blocked = checks.some((c) => c.status === "BLOCK");
  return {
    token: ctx.token,
    chainId: ctx.chainId,
    scannerVersion: SCANNER_VERSION,
    verdict: blocked ? "BLOCK" : "PASS",
    checks,
    reasons: checks.filter((c) => c.status === "BLOCK" || c.status === "WARN").map((c) => `[${c.id}] ${c.reason}`),
    scannedAt: new Date().toISOString(),
  };
}
