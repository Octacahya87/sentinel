import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { keccak256, toBytes, type Hex } from "viem";
import type { GateDecision } from "../gate/gate.js";
import { canonicalJson, policyHash, type RiskPolicy } from "../gate/policy.js";
import type { TradeIntent } from "../gate/verdict.js";

/**
 * A structured, hashable record of one gate decision. The keccak256 hash of
 * the canonical payload is what gets published to ENS
 * (com.sentinel.attestation); the full payload lives in attestations/ so any
 * third party can recompute the hash and verify the on-chain claim.
 */
export interface AttestationPayload {
  version: string;
  token: string;
  chainId: number;
  scannerVersion: string;
  policyHash: Hex;
  checks: Array<{ id: string; status: string; reason: string }>;
  verdict: string;
  gateDecision: string;
  providers: Array<{ provider: string; decision: string }>;
  timestamp: string;
}

export function buildAttestation(intent: TradeIntent, decision: GateDecision, policy: RiskPolicy): AttestationPayload {
  const report = decision.verdicts.find((v) => v.report)?.report;
  return {
    version: "sentinel-attestation/1",
    token: intent.tokenOut,
    chainId: intent.chainId,
    scannerVersion: report?.scannerVersion ?? "unknown",
    policyHash: policyHash(policy),
    checks: (report?.checks ?? []).map((c) => ({ id: c.id, status: c.status, reason: c.reason })),
    verdict: report?.verdict ?? "UNKNOWN",
    gateDecision: decision.decision,
    providers: decision.verdicts.map((v) => ({ provider: v.provider, decision: v.decision })),
    timestamp: decision.decidedAt,
  };
}

export function attestationHash(payload: AttestationPayload): Hex {
  return keccak256(toBytes(canonicalJson(payload)));
}

export interface AttestationIndexEntry {
  hash: Hex;
  token: string;
  chainId: number;
  verdict: string;
  gateDecision: string;
  timestamp: string;
  file: string;
}

/** Writes attestations/<hash>.json and prepends to attestations/index.json. */
export function publishAttestation(payload: AttestationPayload, dir = "attestations"): AttestationIndexEntry {
  const hash = attestationHash(payload);
  mkdirSync(dir, { recursive: true });
  const file = `${hash}.json`;
  writeFileSync(join(dir, file), JSON.stringify({ hash, payload }, null, 2));
  const indexPath = join(dir, "index.json");
  const index: AttestationIndexEntry[] = existsSync(indexPath)
    ? (JSON.parse(readFileSync(indexPath, "utf8")) as AttestationIndexEntry[])
    : [];
  const entry: AttestationIndexEntry = {
    hash,
    token: payload.token,
    chainId: payload.chainId,
    verdict: payload.verdict,
    gateDecision: payload.gateDecision,
    timestamp: payload.timestamp,
    file,
  };
  writeFileSync(indexPath, JSON.stringify([entry, ...index.filter((e) => e.hash !== hash)], null, 2));
  return entry;
}
