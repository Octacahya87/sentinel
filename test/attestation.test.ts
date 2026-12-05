import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attestationHash, buildAttestation, publishAttestation } from "../src/attestation/attestation.js";
import { evaluateGate } from "../src/gate/gate.js";
import { canonicalJson, DEFAULT_POLICY, policyHash } from "../src/gate/policy.js";
import { InternalScannerProvider } from "../src/gate/verdict.js";
import { HOLDER, PAIR, SAFE, standardFixtures, WETH } from "./fixtures.js";

describe("attestation", () => {
  it("binds gate decision + policy hash into a stable hash", async () => {
    const intent = { chainId: 11155111, tokenIn: WETH, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
    const decision = await evaluateGate(intent, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    const payload = buildAttestation(intent, decision, DEFAULT_POLICY);
    expect(payload.policyHash).toBe(policyHash(DEFAULT_POLICY));
    expect(payload.gateDecision).toBe("EXECUTE");
    expect(attestationHash(payload)).toBe(attestationHash({ ...payload }));
    expect(payload.checks.length).toBeGreaterThan(0);
  });

  it("publishes payload + index entry a third party can verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-att-"));
    const intent = { chainId: 11155111, tokenIn: WETH, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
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

  it("v2 payload binds stage, simulation, governor, and execution tx hash", async () => {
    const intent = { chainId: 11155111, tokenIn: WETH, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
    const decision = await evaluateGate(intent, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    const txHash = `0x${"22".repeat(32)}` as const;
    const withTx = buildAttestation(
      intent,
      {
        ...decision,
        stage: "execution",
        simulation: { ok: true, reasons: ["simulation: eth_call succeeded"], quotedOut: "100" },
        governor: { allowed: true, reasons: ["governor: within cap"], usdValue: 10, spentTodayUsd: 0, remainingTodayUsd: 500, killSwitchEngaged: false },
        execution: { txHash, status: "success", quotedOut: "100", actualOut: "99" },
      },
      DEFAULT_POLICY,
    );
    expect(withTx.version).toBe("sentinel-attestation/2");
    expect(withTx.execution?.txHash).toBe(txHash);
    expect(withTx.simulation?.ok).toBe(true);
    // The tx hash is bound into the attestation hash: changing it changes the hash.
    const otherTx = { ...withTx, execution: { ...withTx.execution!, txHash: `0x${"33".repeat(32)}` } };
    expect(attestationHash(withTx)).not.toBe(attestationHash(otherTx));
  });

  it("index entry carries human-readable reasons and tx hash for the live demo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-att2-"));
    const intent = { chainId: 11155111, tokenIn: WETH, tokenOut: SAFE, amountIn: 1n, pair: PAIR, swapper: HOLDER };
    const decision = await evaluateGate(intent, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    const entry = publishAttestation(
      buildAttestation(
        intent,
        { ...decision, execution: { txHash: `0x${"44".repeat(32)}`, status: "success" } },
        DEFAULT_POLICY,
      ),
      dir,
    );
    expect(entry.txHash).toBe(`0x${"44".repeat(32)}`);
    expect(entry.reasons?.length).toBeGreaterThan(0);
  });
});
