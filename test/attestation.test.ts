import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attestationHash, buildAttestation, publishAttestation } from "../src/attestation/attestation.js";
import { evaluateGate } from "../src/gate/gate.js";
import { canonicalJson, DEFAULT_POLICY, policyHash } from "../src/gate/policy.js";
import { InternalScannerProvider } from "../src/gate/verdict.js";
import { HOLDER, PAIR, SAFE, standardFixtures } from "./fixtures.js";

describe("attestation", () => {
  it("binds gate decision + policy hash into a stable hash", async () => {
    const intent = { chainId: 11155111, tokenIn: SAFE, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
    const decision = await evaluateGate(intent, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    const payload = buildAttestation(intent, decision, DEFAULT_POLICY);
    expect(payload.policyHash).toBe(policyHash(DEFAULT_POLICY));
    expect(payload.gateDecision).toBe("EXECUTE");
    expect(attestationHash(payload)).toBe(attestationHash({ ...payload }));
    expect(payload.checks.length).toBeGreaterThan(0);
  });

  it("publishes payload + index entry a third party can verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-att-"));
    const intent = { chainId: 11155111, tokenIn: SAFE, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
    const decision = await evaluateGate(intent, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    const entry = publishAttestation(buildAttestation(intent, decision, DEFAULT_POLICY), dir);
    const stored = JSON.parse(readFileSync(join(dir, entry.file), "utf8")) as { hash: string; payload: unknown };
    expect(stored.hash).toBe(entry.hash);
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as unknown[];
    expect(index).toHaveLength(1);
  });

  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });
});
