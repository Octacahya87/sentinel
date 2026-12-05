import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileGovernorStore, MemoryGovernorStore, SpendGovernor } from "../src/gate/governor.js";
import { DEFAULT_POLICY, type RiskPolicy } from "../src/gate/policy.js";
import { SAFE, USDC } from "./fixtures.js";

const policy = (patch: Partial<RiskPolicy> = {}): RiskPolicy => ({ ...DEFAULT_POLICY, ...patch });
const intent = { tokenOut: USDC };

describe("spend governor", () => {
  it("allows a trade exactly at the per-trade cap (boundary)", () => {
    const g = new SpendGovernor(policy(), new MemoryGovernorStore());
    const r = g.check(intent, DEFAULT_POLICY.perTradeCapUsd);
    expect(r.allowed).toBe(true);
  });

  it("blocks a trade one cent over the per-trade cap", () => {
    const g = new SpendGovernor(policy(), new MemoryGovernorStore());
    const r = g.check(intent, DEFAULT_POLICY.perTradeCapUsd + 0.01);
    expect(r.allowed).toBe(false);
    expect(r.reasons.join(" ")).toContain("per-trade cap");
  });

  it("blocks when cumulative daily spend would exceed the daily cap", () => {
    const store = new MemoryGovernorStore();
    const g = new SpendGovernor(policy(), store);
    for (let i = 0; i < 5; i++) g.recordSpend({ tokenOut: USDC, usdValue: 100 });
    expect(g.spentTodayUsd()).toBe(500);
    const r = g.check(intent, 0.01);
    expect(r.allowed).toBe(false);
    expect(r.reasons.join(" ")).toContain("daily cap");
  });

  it("allows spend that lands exactly on the daily cap", () => {
    const store = new MemoryGovernorStore();
    const g = new SpendGovernor(policy(), store);
    g.recordSpend({ tokenOut: USDC, usdValue: 450 });
    expect(g.check(intent, 50).allowed).toBe(true);
    expect(g.check(intent, 50.01).allowed).toBe(false);
  });

  it("resets the daily budget on the next UTC day", () => {
    const store = new MemoryGovernorStore();
    let now = new Date("2026-12-05T23:59:00Z");
    const g = new SpendGovernor(policy(), store, { now: () => now });
    g.recordSpend({ tokenOut: USDC, usdValue: 500 });
    expect(g.check(intent, 1).allowed).toBe(false);
    now = new Date("2026-12-06T00:01:00Z");
    expect(g.spentTodayUsd()).toBe(0);
    expect(g.check(intent, 1).allowed).toBe(true);
  });

  it("kill switch in policy blocks everything, including allowlisted tokens", () => {
    const g = new SpendGovernor(policy({ killSwitch: true }), new MemoryGovernorStore());
    const r = g.check(intent, 1);
    expect(r.allowed).toBe(false);
    expect(r.killSwitchEngaged).toBe(true);
    expect(r.reasons.join(" ")).toContain("kill switch");
  });

  it("external kill-switch override blocks even when policy flag is off", () => {
    const g = new SpendGovernor(policy(), new MemoryGovernorStore(), { killSwitchOverride: () => true });
    expect(g.check(intent, 1).allowed).toBe(false);
  });

  it("allowlist-only mode blocks non-allowlisted tokenOut", () => {
    const g = new SpendGovernor(policy({ allowlistOnly: true }), new MemoryGovernorStore());
    expect(g.check({ tokenOut: SAFE }, 10).allowed).toBe(false);
    expect(g.check(intent, 10).allowed).toBe(true);
  });

  it("default mode lets a scan-passed non-allowlisted token execute", () => {
    const g = new SpendGovernor(policy(), new MemoryGovernorStore());
    const r = g.check({ tokenOut: SAFE }, 10);
    expect(r.allowed).toBe(true);
    expect(r.reasons.join(" ")).toContain("allowlist-only off");
  });

  it("rejects zero, negative, NaN, and infinite trade values", () => {
    const g = new SpendGovernor(policy(), new MemoryGovernorStore());
    for (const v of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = g.check(intent, v);
      expect(r.allowed).toBe(false);
      expect(r.reasons.join(" ")).toContain("invalid trade value");
    }
  });

  it("file store persists spends across governor instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-gov-"));
    const path = join(dir, "ledger.json");
    const g1 = new SpendGovernor(policy(), new FileGovernorStore(path));
    g1.recordSpend({ tokenOut: USDC, usdValue: 42.5, txHash: `0x${"11".repeat(32)}` });
    const g2 = new SpendGovernor(policy(), new FileGovernorStore(path));
    expect(g2.spentTodayUsd()).toBe(42.5);
    expect(g2.check(intent, 100).allowed).toBe(true);
  });
});
