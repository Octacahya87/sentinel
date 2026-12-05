import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executeTrade, usdValueFromQuote } from "../src/execution/execute.js";
import { MemoryGovernorStore, SpendGovernor } from "../src/gate/governor.js";
import { DEFAULT_POLICY, type RiskPolicy } from "../src/gate/policy.js";
import type { TradeIntent } from "../src/gate/verdict.js";
import { UniswapApiError } from "../src/uniswap/client.js";
import { executionFixtures, FakeUniswap, FakeWallet, HOLDER, HONEYPOT, PAIR, USDC, WETH } from "./fixtures.js";

const AMOUNT_IN = 1_000_000_000_000_000n;

function setup(policy: RiskPolicy = DEFAULT_POLICY) {
  const reader = executionFixtures();
  const wallet = new FakeWallet(reader);
  const uniswap = new FakeUniswap();
  const governor = new SpendGovernor(policy, new MemoryGovernorStore());
  const dir = mkdtempSync(join(tmpdir(), "sentinel-exec-"));
  return { reader, wallet, uniswap, governor, dir, policy };
}

const passIntent = (): TradeIntent => ({
  chainId: 11155111,
  tokenIn: WETH,
  tokenOut: USDC,
  amountIn: AMOUNT_IN,
  swapper: HOLDER,
});

describe("guarded execution (end-to-end, fake chain)", () => {
  it("executes WETH->USDC: wrap, exact approval, re-scoped permit, simulate, govern, broadcast, attest", async () => {
    const s = setup();
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });

    expect(outcome.decision.decision).toBe("EXECUTE");
    expect(outcome.decision.stage).toBe("execution");
    expect(outcome.txHash).toBeDefined();
    expect(outcome.actualOut).toBe(47_000_000n);
    expect(s.wallet.swapSends()).toBe(1);

    // Setup: WETH wrap + exact-amount approval (never the API's unlimited one)
    expect(outcome.setupTxs.map((t) => t.label)).toEqual(["wrap WETH", "approve Permit2 (exact amount)"]);
    const approveSend = s.wallet.sends.find((x) => x.to === WETH && x.data.startsWith("0x095ea7b3"));
    expect(BigInt(`0x${approveSend!.data.slice(74, 138)}`)).toBe(AMOUNT_IN);

    // Permit signed was re-scoped to amountIn, not the API max-uint160 default
    expect(s.wallet.signCalls).toHaveLength(1);
    expect(s.wallet.signCalls[0].message.details.amount).toBe(AMOUNT_IN);

    // Governor recorded the spend only after success
    expect(s.governor.spentTodayUsd()).toBeCloseTo(47.063333, 5);

    // Attestation binds the real tx hash + simulation + governor
    const stored = JSON.parse(readFileSync(join(s.dir, outcome.entry.file), "utf8")) as {
      payload: { execution?: { txHash?: string }; simulation?: { ok: boolean }; governor?: { allowed: boolean } };
    };
    expect(stored.payload.execution?.txHash).toBe(outcome.txHash);
    expect(stored.payload.simulation?.ok).toBe(true);
    expect(stored.payload.governor?.allowed).toBe(true);
    expect(outcome.entry.txHash).toBe(outcome.txHash);
  });

  it("blocks a honeypot intent at scan stage and never signs or broadcasts", async () => {
    const s = setup();
    s.uniswap.quoteError = new UniswapApiError(404, "no route");
    const outcome = await executeTrade(
      { chainId: 11155111, tokenIn: WETH, tokenOut: HONEYPOT, amountIn: AMOUNT_IN, pair: PAIR, swapper: HOLDER },
      { reader: s.reader, uniswap: s.uniswap, wallet: s.wallet, policy: s.policy, governor: s.governor, attestationDir: s.dir },
    );
    expect(outcome.decision.decision).toBe("BLOCK");
    expect(outcome.decision.stage).toBe("scan");
    expect(outcome.decision.reasons.join(" ")).toContain("honeypot");
    expect(s.wallet.sends).toHaveLength(0);
    expect(s.wallet.signCalls).toHaveLength(0);
    expect(s.governor.spentTodayUsd()).toBe(0);
    expect(outcome.entry.reasons?.join(" ")).toContain("sell");
  });

  it("blocks at the governor when trade value exceeds the per-trade cap; swap never broadcast", async () => {
    const s = setup();
    s.uniswap.quotedOutAmount = 200_000_000n; // $200 > $100 cap
    s.wallet.swapCredit = { token: USDC, amount: 199_000_000n };
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });
    expect(outcome.decision.decision).toBe("BLOCK");
    expect(outcome.decision.stage).toBe("governor");
    expect(outcome.decision.reasons.join(" ")).toContain("per-trade cap");
    expect(s.wallet.swapSends()).toBe(0);
    expect(s.governor.spentTodayUsd()).toBe(0);
  });

  it("blocks at simulation when the swap would revert; swap never broadcast", async () => {
    const s = setup();
    s.reader.swapReverts = true;
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });
    expect(outcome.decision.decision).toBe("BLOCK");
    expect(outcome.decision.stage).toBe("simulation");
    expect(outcome.decision.simulation?.ok).toBe(false);
    expect(s.wallet.swapSends()).toBe(0);
  });

  it("refuses to sign a permit whose spender is not the Universal Router", async () => {
    const s = setup();
    s.uniswap.permitSpender = "0x0000000000000000000000000000000000000bad";
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });
    expect(outcome.decision.decision).toBe("BLOCK");
    expect(outcome.decision.reasons.join(" ")).toContain("not a known Universal Router");
    expect(s.wallet.signCalls).toHaveLength(0);
    expect(s.wallet.swapSends()).toBe(0);
  });

  it("kill switch blocks execution at the governor stage", async () => {
    const s = setup({ ...DEFAULT_POLICY, killSwitch: true });
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });
    expect(outcome.decision.decision).toBe("BLOCK");
    expect(outcome.decision.stage).toBe("governor");
    expect(outcome.decision.reasons.join(" ")).toContain("kill switch");
    expect(s.wallet.swapSends()).toBe(0);
  });

  it("retries lagging balance reads at the receipt block instead of recording a false zero delta", async () => {
    const { reader, wallet, uniswap, governor, dir } = setup();
    reader.balanceLag = { reads: 2, stale: 0n };
    const outcome = await executeTrade(passIntent(), {
      reader,
      wallet,
      uniswap,
      governor,
      policy: DEFAULT_POLICY,
      attestationDir: dir,
    });
    expect(outcome.decision.decision).toBe("EXECUTE");
    expect(outcome.decision.execution?.actualOut).toBe("47000000");
  });

  it("records a reverted swap honestly: EXECUTE decision, reverted execution, no spend", async () => {
    const s = setup();
    s.wallet.swapRevertsOnChain = true;
    const outcome = await executeTrade(passIntent(), {
      reader: s.reader,
      uniswap: s.uniswap,
      wallet: s.wallet,
      policy: s.policy,
      governor: s.governor,
      attestationDir: s.dir,
    });
    expect(outcome.decision.execution?.status).toBe("reverted");
    expect(outcome.txHash).toBeDefined();
    expect(s.governor.spentTodayUsd()).toBe(0);
  });

  it("requests quote tolerance 1bp tighter than the policy floor (per-leg rounding headroom)", async () => {
    const { reader, wallet, uniswap, governor, dir } = setup();
    await executeTrade(passIntent(), {
      reader,
      wallet,
      uniswap,
      governor,
      policy: DEFAULT_POLICY,
      attestationDir: dir,
    });
    expect(uniswap.lastQuoteRequest?.slippageTolerance).toBe(0.49);
  });

  it("values stablecoin-quoted trades in USD and refuses to guess others", async () => {
    const s = setup();
    const quote = await s.uniswap.quote({
      tokenIn: WETH,
      tokenOut: USDC,
      tokenInChainId: 11155111,
      tokenOutChainId: 11155111,
      amount: AMOUNT_IN.toString(),
      type: "EXACT_INPUT",
      swapper: HOLDER,
    });
    expect(usdValueFromQuote(quote, passIntent())).toBeCloseTo(47.063333, 5);
    expect(usdValueFromQuote(quote, { ...passIntent(), tokenOut: HONEYPOT })).toBeUndefined();
  });
});
