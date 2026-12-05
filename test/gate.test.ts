import { describe, expect, it } from "vitest";
import { evaluateGate } from "../src/gate/gate.js";
import { DEFAULT_POLICY, type RiskPolicy } from "../src/gate/policy.js";
import { InternalScannerProvider, type TradeIntent, type VerdictProvider } from "../src/gate/verdict.js";
import { HOLDER, HONEYPOT, PAIR, SAFE, standardFixtures, WETH } from "./fixtures.js";

const intent = (tokenOut: typeof SAFE): TradeIntent => ({
  chainId: 11155111,
  tokenIn: WETH,
  tokenOut,
  amountIn: 1_000n,
  pair: PAIR,
  swapper: HOLDER,
});

const external = (decision: "GRANTED" | "DENIED" | "UNAVAILABLE"): VerdictProvider => ({
  name: "fake-external",
  getVerdict: async () => ({ provider: "fake-external", decision, reasons: [`fake ${decision}`] }),
});

const withExternal = (failClosed = false): RiskPolicy => ({
  ...DEFAULT_POLICY,
  externalVerdict: { enabled: true, provider: "fake", failClosed },
});

describe("gate", () => {
  it("executes when the internal scanner passes (solo path, external disabled)", async () => {
    const d = await evaluateGate(intent(SAFE), new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    expect(d.decision).toBe("EXECUTE");
  });

  it("blocks when the internal scanner denies", async () => {
    const d = await evaluateGate(intent(HONEYPOT), new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    expect(d.decision).toBe("BLOCK");
    expect(d.reasons.join(" ")).toContain("internal");
  });

  it("blocks on external DENIED when the external provider is enabled", async () => {
    const d = await evaluateGate(
      intent(SAFE),
      new InternalScannerProvider(standardFixtures()),
      withExternal(),
      external("DENIED"),
    );
    expect(d.decision).toBe("BLOCK");
    expect(d.verdicts).toHaveLength(2);
  });

  it("never lets an unavailable external provider grant or block by itself", async () => {
    const d = await evaluateGate(
      intent(SAFE),
      new InternalScannerProvider(standardFixtures()),
      withExternal(),
      external("UNAVAILABLE"),
    );
    expect(d.decision).toBe("EXECUTE");
    expect(d.reasons.join(" ")).toContain("internal verdict decides");
  });

  it("blocks on unavailable external only when policy is fail-closed", async () => {
    const d = await evaluateGate(
      intent(SAFE),
      new InternalScannerProvider(standardFixtures()),
      withExternal(true),
      external("UNAVAILABLE"),
    );
    expect(d.decision).toBe("BLOCK");
  });

  it("allowlisted tokens execute but the scan is still recorded", async () => {
    const policy: RiskPolicy = { ...DEFAULT_POLICY, allowlist: [HONEYPOT] };
    const d = await evaluateGate(intent(HONEYPOT), new InternalScannerProvider(standardFixtures()), policy);
    expect(d.decision).toBe("EXECUTE");
    expect(d.verdicts[0].report?.verdict).toBe("BLOCK");
  });

  it("blocks a self-swap intent before any provider verdict", async () => {
    const selfSwap: TradeIntent = { ...intent(SAFE), tokenIn: SAFE };
    const d = await evaluateGate(selfSwap, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    expect(d.decision).toBe("BLOCK");
    expect(d.stage).toBe("intent");
    expect(d.verdicts).toHaveLength(0);
  });

  it("blocks a zero-amount intent", async () => {
    const zero: TradeIntent = { ...intent(SAFE), amountIn: 0n };
    const d = await evaluateGate(zero, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    expect(d.decision).toBe("BLOCK");
    expect(d.stage).toBe("intent");
  });

  it("denies when the intent chain differs from the scanner reader chain", async () => {
    const wrongChain: TradeIntent = { ...intent(SAFE), chainId: 1301 };
    const d = await evaluateGate(wrongChain, new InternalScannerProvider(standardFixtures()), DEFAULT_POLICY);
    expect(d.decision).toBe("BLOCK");
    expect(d.reasons.join(" ")).toContain("chain mismatch");
  });
});
