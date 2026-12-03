import type { Address } from "viem";

export type CheckStatus = "PASS" | "WARN" | "BLOCK" | "UNKNOWN";
export type Verdict = "PASS" | "BLOCK";

export interface CheckResult {
  /** Stable check id, e.g. "owner-powers", "proxy", "liquidity", "honeypot", "source". */
  id: string;
  status: CheckStatus;
  /** One-line human reason. Evidence, not a score. */
  reason: string;
  /** Machine-readable evidence behind the reason (selectors found, slot values, reserves...). */
  evidence: Record<string, unknown>;
}

export interface ScanContext {
  chainId: number;
  token: Address;
  /** Optional liquidity pair for the token, when the caller already knows it (e.g. from a quote route). */
  pair?: Address;
  /** Optional known non-owner holder used for transfer simulation. */
  holder?: Address;
}

export interface ScanReport {
  token: Address;
  chainId: number;
  scannerVersion: string;
  verdict: Verdict;
  checks: CheckResult[];
  /** BLOCK/WARN reasons flattened for display and attestation. */
  reasons: string[];
  scannedAt: string;
}

export const SCANNER_VERSION = "sentinel-scanner/0.1.0";
