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
 *
 * Payload v2 (Day 2) binds the whole gate outcome: the deciding layer
 * (stage), human-readable gate reasons, the simulation result, the
 * governor result, and — for executed trades — the real transaction hash
 * with quoted vs actual output. A BLOCK attestation therefore proves
 * *why* the agent refused, and an EXECUTE attestation proves *what* it
 * broadcast. Day-1 v1 payloads stay verifiable as-is.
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
  /** Gate layer that produced the final decision. */
  stage?: string;
  /** Human-readable reasons for the final decision (top reasons first). */
  gateReasons?: string[];
  simulation?: { ok: boolean; reasons: string[]; quotedOut?: string; minOut?: string };
  governor?: { allowed: boolean; reasons: string[]; usdValue?: number; spentTodayUsd?: number };
  execution?: {
    txHash?: string;
    status: string;
    quotedOut?: string;
    actualOut?: string;
    blockNumber?: string;
  };
}

export function buildAttestation(intent: TradeIntent, decision: GateDecision, policy: RiskPolicy): AttestationPayload {
  const report = decision.verdicts.find((v) => v.report)?.report;
  const payload: AttestationPayload = {
    version: "sentinel-attestation/2",
    token: intent.tokenOut,
    chainId: intent.chainId,
    scannerVersion: report?.scannerVersion ?? "unknown",
    policyHash: policyHash(policy),
    checks: (report?.checks ?? []).map((c) => ({ id: c.id, status: c.status, reason: c.reason })),
    verdict: report?.verdict ?? "UNKNOWN",
    gateDecision: decision.decision,
    providers: decision.verdicts.map((v) => ({ provider: v.provider, decision: v.decision })),
    timestamp: decision.decidedAt,
    gateReasons: decision.reasons,
  };
  if (decision.stage) payload.stage = decision.stage;
  if (decision.simulation) {
    payload.simulation = {
      ok: decision.simulation.ok,
      reasons: decision.simulation.reasons,
      quotedOut: decision.simulation.quotedOut,
      ...(decision.simulation.minOut ? { minOut: decision.simulation.minOut } : {}),
    };
  }
  if (decision.governor) {
    payload.governor = {
      allowed: decision.governor.allowed,
      reasons: decision.governor.reasons,
      usdValue: decision.governor.usdValue,
      spentTodayUsd: decision.governor.spentTodayUsd,
    };
  }
  if (decision.execution) payload.execution = decision.execution;
  return payload;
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
  /** Top human-readable reasons, so the live demo can show why without fetching the payload first. */
  reasons?: string[];
  stage?: string;
  txHash?: string;
}

/** Top reasons for display: BLOCK check reasons first, then WARN, then gate reasons. */
export function topReasons(payload: AttestationPayload, limit = 3): string[] {
  const checkReasons = [
    ...payload.checks.filter((c) => c.status === "BLOCK").map((c) => c.reason),
    ...payload.checks.filter((c) => c.status === "WARN").map((c) => c.reason),
  ];
  const gateReasons = (payload.gateReasons ?? []).filter(
    (r) => !checkReasons.some((c) => r.includes(c)),
  );
  const merged = payload.gateDecision === "BLOCK" ? [...checkReasons, ...gateReasons] : [...gateReasons, ...checkReasons];
  return merged.slice(0, limit);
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
    reasons: topReasons(payload),
    ...(payload.stage ? { stage: payload.stage } : {}),
    ...(payload.execution?.txHash ? { txHash: payload.execution.txHash } : {}),
  };
  writeFileSync(indexPath, JSON.stringify([entry, ...index.filter((e) => e.hash !== hash)], null, 2));
  return entry;
}
