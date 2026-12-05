import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "../src/gate/policy.js";
import { decodeSwapMinOut, simulateSwap } from "../src/gate/simulate.js";
import { buildSplitSwapCalldata, buildSwapCalldata, executionFixtures, fakePermitData, HOLDER, ROUTER, USDC } from "./fixtures.js";

const QUOTED = 47_063_333n;
const AMOUNT_IN = 1_000_000_000_000_000n;

const sim = (reader = executionFixtures(), patch: Partial<Parameters<typeof simulateSwap>[1]> = {}) =>
  simulateSwap(reader, {
    chainId: 11155111,
    swapTx: {
      to: ROUTER,
      data: buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: (QUOTED * 995n) / 1000n }),
      value: "0",
    },
    swapper: HOLDER,
    quotedOut: QUOTED,
    amountIn: AMOUNT_IN,
    policy: DEFAULT_POLICY,
    ...patch,
  });

describe("simulation gate", () => {
  it("passes a well-formed swap: router known, minOut at floor, eth_call + gas ok", async () => {
    const r = await sim();
    expect(r.ok).toBe(true);
    expect(r.minOut).toBe(((QUOTED * 995n) / 1000n).toString());
    expect(r.gasEstimate).toBe("250000");
  });

  it("decodes amountOutMinimum from Universal Router calldata", () => {
    const data = buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: 123_456n });
    expect(decodeSwapMinOut(data).minOut).toBe(123_456n);
  });

  it("blocks a swap whose target is not a known Universal Router", async () => {
    const r = await sim(executionFixtures(), {
      swapTx: {
        to: "0x0000000000000000000000000000000000000bad",
        data: buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: QUOTED }),
        value: "0",
      },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("not a known Universal Router");
  });

  it("blocks amountOutMinimum = 0 (no slippage floor)", async () => {
    const r = await sim(executionFixtures(), {
      swapTx: { to: ROUTER, data: buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: 0n }), value: "0" },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("no slippage floor");
  });

  it("blocks minOut below the policy floor", async () => {
    const floor = (QUOTED * 9950n) / 10_000n;
    const r = await sim(executionFixtures(), {
      swapTx: {
        to: ROUTER,
        data: buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: floor - 1n }),
        value: "0",
      },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("below policy floor");
  });

  it("allows minOut exactly at the policy floor (boundary)", async () => {
    const floor = (QUOTED * 9950n) / 10_000n;
    const r = await sim(executionFixtures(), {
      swapTx: { to: ROUTER, data: buildSwapCalldata({ swapper: HOLDER, amountIn: AMOUNT_IN, minOut: floor }), value: "0" },
    });
    expect(r.ok).toBe(true);
  });

  it("blocks when eth_call simulation reverts", async () => {
    const reader = executionFixtures();
    reader.swapReverts = true;
    const r = await sim(reader);
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("eth_call reverted");
  });

  it("blocks an embedded Permit2 amount above amountIn", async () => {
    const r = await sim(executionFixtures(), {
      swapTx: {
        to: ROUTER,
        data: buildSwapCalldata({
          swapper: HOLDER,
          amountIn: AMOUNT_IN,
          minOut: (QUOTED * 995n) / 1000n,
          permit: fakePermitData(), // max-uint160 default
        }),
        value: "0",
      },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("over-scoped permit");
  });

  it("accepts an embedded Permit2 amount scoped to amountIn", async () => {
    const permit = fakePermitData();
    permit.values.details.amount = AMOUNT_IN.toString();
    const r = await sim(executionFixtures(), {
      swapTx: {
        to: ROUTER,
        data: buildSwapCalldata({
          swapper: HOLDER,
          amountIn: AMOUNT_IN,
          minOut: (QUOTED * 995n) / 1000n,
          permit,
        }),
        value: "0",
      },
    });
    expect(r.ok).toBe(true);
  });

  it("blocks undecodable calldata fail-closed", async () => {
    const r = await sim(executionFixtures(), {
      swapTx: { to: ROUTER, data: "0xdeadbeef", value: "0" },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("cannot verify amountOutMinimum");
  });

  it("blocks on chain mismatch between intent and reader", async () => {
    const r = await sim(executionFixtures(), { chainId: 1301 });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("chain mismatch");
  });

  it("reads the aggregate floor from SWEEP on split routes (legs carry minOut 0)", async () => {
    const sweepMin = (QUOTED * 995n) / 1000n;
    const data = buildSplitSwapCalldata({
      legs: [{ amountIn: 200_000_000_000_000n }, { amountIn: 800_000_000_000_000n }],
      sweepMinOut: sweepMin,
    });
    const decoded = decodeSwapMinOut(data, { tokenOut: USDC, swapper: HOLDER });
    expect(decoded.minOut).toBe(sweepMin);
    expect(decoded.floorSource).toBe("sweep");
    const r = await sim(executionFixtures(), {
      tokenOut: USDC,
      swapTx: { to: ROUTER, data, value: "0" },
    });
    expect(r.ok).toBe(true);
    expect(r.reasons.join(" ")).toContain("SWEEP amountMin");
  });

  it("blocks a split route whose SWEEP floor is below the policy floor", async () => {
    const data = buildSplitSwapCalldata({
      legs: [{ amountIn: 1_000_000_000_000_000n }],
      sweepMinOut: 1n,
    });
    const r = await sim(executionFixtures(), {
      tokenOut: USDC,
      swapTx: { to: ROUTER, data, value: "0" },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("below policy floor");
  });

  it("blocks a split route with SWEEP amountMin 0 (no aggregate floor)", async () => {
    const data = buildSplitSwapCalldata({
      legs: [{ amountIn: 1_000_000_000_000_000n }],
      sweepMinOut: 0n,
    });
    const r = await sim(executionFixtures(), {
      tokenOut: USDC,
      swapTx: { to: ROUTER, data, value: "0" },
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toContain("no slippage floor");
  });
});
