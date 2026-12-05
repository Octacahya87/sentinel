import {
  decodeAbiParameters,
  decodeFunctionData,
  type Address,
  type Hex,
} from "viem";
import type { ChainReader } from "../chain/reader.js";
import type { SwapTransaction } from "../uniswap/client.js";
import type { RiskPolicy } from "./policy.js";

/**
 * Simulation gate — runs after the scanner PASSes and before anything is
 * signed. The exact /swap transaction the agent would broadcast is checked
 * four ways, each producing a structured reason (never a vague score):
 *
 *  1. Router allowlist: the swap target must be a known Universal Router
 *     2.1.2 deployment for the chain. Anything else is refused unsigned.
 *  2. Slippage floor: amountOutMinimum decoded from the Universal Router
 *     calldata must be non-zero and at or above the policy floor derived
 *     from the quoted output (quotedOut * (1 - maxSlippageBps/10000)).
 *     A swap with minOut = 0 is sandwich bait and always blocks.
 *  3. eth_call simulation: the transaction is simulated from the swapper
 *     against current state; a revert blocks with the revert reason.
 *  4. Gas estimation: estimateGas must succeed; failure blocks.
 *
 * Permit2 payloads embedded in the calldata are also inspected: a permit
 * amount above the trade's amountIn blocks (defense in depth behind the
 * pre-signing permit re-scope in execution/permit.ts).
 */

/** Universal Router 2.1.2 deployments (Uniswap supported-chains docs, verified 5 Dec 2026). */
export const UNIVERSAL_ROUTERS: Record<number, Address[]> = {
  11155111: ["0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3"],
  1301: ["0xDf38F24fE153761634Be942F9d859f3DBA857E95"],
};

export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;

const UNIVERSAL_ROUTER_ABI = [
  {
    type: "function",
    name: "execute",
    stateMutability: "payable",
    inputs: [
      { name: "commands", type: "bytes" },
      { name: "inputs", type: "bytes[]" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "execute",
    stateMutability: "payable",
    inputs: [
      { name: "commands", type: "bytes" },
      { name: "inputs", type: "bytes[]" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

// Universal Router command ids (2.x)
const CMD = {
  V3_SWAP_EXACT_IN: 0x00,
  V3_SWAP_EXACT_OUT: 0x01,
  PERMIT2_TRANSFER_FROM: 0x02,
  SWEEP: 0x04,
  V2_SWAP_EXACT_IN: 0x08,
  V2_SWAP_EXACT_OUT: 0x09,
  PERMIT2_PERMIT: 0x0a,
  V4_SWAP: 0x10,
} as const;

// Universal Router recipient sentinels: 0x…01 = the router itself
// (intermediate hop), 0x…02 = the original sender (final output).
const ADDRESS_THIS = "0x0000000000000000000000000000000000000001";
const MSG_SENDER = "0x0000000000000000000000000000000000000002";

export interface DecodedSwap {
  /** Minimum output the calldata guarantees (exact-in: amountOutMinimum; exact-out: amountOut). */
  minOut: bigint;
  command: number;
  /** Permit2 amount embedded in calldata, when a PERMIT2_PERMIT command is present. */
  permitAmount?: bigint;
  /** How the floor was found: per-swap minimums summed, or the SWEEP amountMin of a split route. */
  floorSource: "swap" | "sweep";
}

interface SwapLeg {
  recipient: string;
  minOut: bigint;
  command: number;
}

function decodeV3ExactIn(params: Hex): SwapLeg {
  const [recipient, , amountOutMinimum] = decodeAbiParameters(
    [
      { type: "address" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "bytes" },
      { type: "bool" },
    ],
    params,
  );
  return { recipient: recipient.toLowerCase(), minOut: amountOutMinimum, command: CMD.V3_SWAP_EXACT_IN };
}

function decodeV3ExactOut(params: Hex): SwapLeg {
  const [recipient, amountOut] = decodeAbiParameters(
    [
      { type: "address" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "bytes" },
      { type: "bool" },
    ],
    params,
  );
  return { recipient: recipient.toLowerCase(), minOut: amountOut, command: CMD.V3_SWAP_EXACT_OUT };
}

function decodeV2ExactIn(params: Hex): SwapLeg {
  const [recipient, , amountOutMinimum] = decodeAbiParameters(
    [
      { type: "address" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "address[]" },
      { type: "bool" },
    ],
    params,
  );
  return { recipient: recipient.toLowerCase(), minOut: amountOutMinimum, command: CMD.V2_SWAP_EXACT_IN };
}

function decodeV2ExactOut(params: Hex): SwapLeg {
  const [recipient, amountOut] = decodeAbiParameters(
    [
      { type: "address" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "address[]" },
      { type: "bool" },
    ],
    params,
  );
  return { recipient: recipient.toLowerCase(), minOut: amountOut, command: CMD.V2_SWAP_EXACT_OUT };
}

function decodeSweep(params: Hex): { token: string; amountMin: bigint } {
  const [token, , amountMin] = decodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint256" }],
    params,
  );
  return { token: token.toLowerCase(), amountMin };
}

function decodeV4Swap(params: Hex): bigint {
  // V4_SWAP params: (bytes actions, bytes[] params). Action 0x06 =
  // SWAP_EXACT_IN_SINGLE: (PoolKey, bool zeroForOne, uint128 amountIn,
  // uint128 amountOutMinimum, bytes hookData).
  const [actions, actionParams] = decodeAbiParameters(
    [{ type: "bytes" }, { type: "bytes[]" }],
    params,
  );
  const actionBytes = actions.slice(2);
  for (let i = 0; i < actionParams.length; i++) {
    const action = parseInt(actionBytes.slice(i * 2, i * 2 + 2), 16);
    if (action === 0x06) {
      const decoded = decodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { type: "address" },
              { type: "address" },
              { type: "uint24" },
              { type: "int24" },
              { type: "address" },
            ],
          },
          { type: "bool" },
          { type: "uint128" },
          { type: "uint128" },
          { type: "bytes" },
        ],
        actionParams[i],
      );
      return decoded[3];
    }
    if (action === 0x08) {
      // SWAP_EXACT_OUT_SINGLE: (PoolKey, bool, uint128 amountOut, uint128 amountInMaximum, bytes)
      const decoded = decodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { type: "address" },
              { type: "address" },
              { type: "uint24" },
              { type: "int24" },
              { type: "address" },
            ],
          },
          { type: "bool" },
          { type: "uint128" },
          { type: "uint128" },
          { type: "bytes" },
        ],
        actionParams[i],
      );
      return decoded[2];
    }
  }
  throw new Error("V4_SWAP without a decodable exact-in/out single action");
}

function decodePermitAmount(params: Hex): bigint {
  const [permitSingle] = decodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          {
            type: "tuple",
            components: [
              { type: "address" },
              { type: "uint160" },
              { type: "uint48" },
              { type: "uint48" },
            ],
          },
          { type: "address" },
          { type: "uint256" },
        ],
      },
      { type: "bytes" },
    ],
    params,
  );
  return permitSingle[0][1];
}

/**
 * Decode the guaranteed minimum output (and any embedded Permit2 amount)
 * from Universal Router execute calldata. Throws with a precise message
 * when the calldata is not a decodable UR swap — callers fail closed.
 *
 * Two floor shapes exist in real API calldata (both observed live):
 *  - single route: the swap command carries amountOutMinimum directly;
 *  - split route (e.g. Unichain Sepolia, 3 pools): each leg swaps with
 *    amountOutMinimum = 0 into the router, and a trailing SWEEP command
 *    enforces the aggregate floor via its amountMin for tokenOut.
 * The effective floor is therefore: the tokenOut SWEEP amountMin when a
 * sweep for tokenOut is present, otherwise the sum of final-output swap
 * minimums (legs paying MSG_SENDER or the swapper; router-held
 * intermediate legs are excluded).
 */
export function decodeSwapMinOut(data: Hex, opts: { tokenOut?: Address; swapper?: Address } = {}): DecodedSwap {
  const { args } = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data });
  const commands = args[0] as Hex;
  const inputs = args[1] as Hex[];
  const commandBytes = commands.slice(2);
  let permitAmount: bigint | undefined;
  const legs: SwapLeg[] = [];
  const sweeps: Array<{ token: string; amountMin: bigint }> = [];
  let firstSwapCommand: number | undefined;

  for (let i = 0; i < inputs.length; i++) {
    const command = parseInt(commandBytes.slice(i * 2, i * 2 + 2), 16) & 0x7f;
    switch (command) {
      case CMD.PERMIT2_PERMIT:
        permitAmount = decodePermitAmount(inputs[i]);
        break;
      case CMD.SWEEP:
        sweeps.push(decodeSweep(inputs[i]));
        break;
      case CMD.V3_SWAP_EXACT_IN:
        legs.push(decodeV3ExactIn(inputs[i]));
        firstSwapCommand ??= command;
        break;
      case CMD.V3_SWAP_EXACT_OUT:
        legs.push(decodeV3ExactOut(inputs[i]));
        firstSwapCommand ??= command;
        break;
      case CMD.V2_SWAP_EXACT_IN:
        legs.push(decodeV2ExactIn(inputs[i]));
        firstSwapCommand ??= command;
        break;
      case CMD.V2_SWAP_EXACT_OUT:
        legs.push(decodeV2ExactOut(inputs[i]));
        firstSwapCommand ??= command;
        break;
      case CMD.V4_SWAP:
        legs.push({ recipient: MSG_SENDER, minOut: decodeV4Swap(inputs[i]), command });
        firstSwapCommand ??= command;
        break;
      default:
        continue;
    }
  }
  if (!legs.length) throw new Error("no swap command found in Universal Router calldata");

  const tokenOut = opts.tokenOut?.toLowerCase();
  const sweep = tokenOut ? sweeps.find((s) => s.token === tokenOut) : sweeps.find((s) => s.amountMin > 0n);
  if (sweep) {
    return { minOut: sweep.amountMin, command: firstSwapCommand!, permitAmount, floorSource: "sweep" };
  }
  const finalRecipients = new Set([MSG_SENDER, opts.swapper?.toLowerCase()].filter(Boolean));
  const finalLegs = legs.filter((l) => finalRecipients.has(l.recipient) && l.recipient !== ADDRESS_THIS);
  const counted = finalLegs.length ? finalLegs : legs;
  const minOut = counted.reduce((sum, l) => sum + l.minOut, 0n);
  return { minOut, command: firstSwapCommand!, permitAmount, floorSource: "swap" };
}

export interface SimulationInput {
  chainId: number;
  swapTx: SwapTransaction;
  swapper: Address;
  /** Expected output token; identifies the SWEEP floor on split routes. */
  tokenOut?: Address;
  /** Quoted output amount from /quote (tokenOut base units). */
  quotedOut: bigint;
  /** Trade input amount (tokenIn base units), for the permit-amount guard. */
  amountIn: bigint;
  policy: RiskPolicy;
}

export interface SimulationResult {
  ok: boolean;
  reasons: string[];
  quotedOut: string;
  minOut?: string;
  policyFloor?: string;
  router?: Address;
  gasEstimate?: string;
}

function revertReason(err: unknown): string {
  const e = err as { shortMessage?: string; message?: string };
  const raw = e.shortMessage ?? e.message ?? String(err);
  return raw.split("\n")[0].slice(0, 240);
}

export async function simulateSwap(reader: ChainReader, input: SimulationInput): Promise<SimulationResult> {
  const reasons: string[] = [];
  const result: SimulationResult = { ok: false, reasons, quotedOut: input.quotedOut.toString() };
  const block = (reason: string): SimulationResult => {
    reasons.push(reason);
    return result;
  };

  if (reader.chainId !== input.chainId) {
    return block(
      `simulation: chain mismatch — intent chain ${input.chainId} but reader on chain ${reader.chainId}`,
    );
  }
  if (input.quotedOut <= 0n) {
    return block("simulation: quoted output is zero — refusing to simulate an empty trade");
  }

  // 1. Router allowlist
  const routers = UNIVERSAL_ROUTERS[input.chainId] ?? [];
  const routerOk = routers.some((r) => r.toLowerCase() === input.swapTx.to.toLowerCase());
  result.router = input.swapTx.to;
  if (!routerOk) {
    return block(
      `simulation: swap target ${input.swapTx.to} is not a known Universal Router for chain ${input.chainId} — refusing to sign`,
    );
  }
  reasons.push(`simulation: swap target is Universal Router ${input.swapTx.to}`);

  // 2. Slippage floor from calldata
  let decoded: DecodedSwap;
  try {
    decoded = decodeSwapMinOut(input.swapTx.data, { tokenOut: input.tokenOut, swapper: input.swapper });
  } catch (err) {
    return block(`simulation: cannot verify amountOutMinimum — ${(err as Error).message}`);
  }
  result.minOut = decoded.minOut.toString();
  const floor = (input.quotedOut * BigInt(10_000 - input.policy.maxSlippageBps)) / 10_000n;
  result.policyFloor = floor.toString();
  if (decoded.minOut === 0n) {
    return block("simulation: amountOutMinimum is 0 — swap has no slippage floor (sandwich bait)");
  }
  if (decoded.minOut < floor) {
    return block(
      `simulation: amountOutMinimum ${decoded.minOut} below policy floor ${floor} (quoted ${input.quotedOut}, max slippage ${input.policy.maxSlippageBps} bps)`,
    );
  }
  reasons.push(
    `simulation: amountOutMinimum ${decoded.minOut} >= policy floor ${floor} (quoted ${input.quotedOut}, floor from ${decoded.floorSource === "sweep" ? "SWEEP amountMin (split route)" : "swap command"})`,
  );
  if (decoded.permitAmount !== undefined && decoded.permitAmount > input.amountIn) {
    return block(
      `simulation: embedded Permit2 amount ${decoded.permitAmount} exceeds trade amountIn ${input.amountIn} — refusing an over-scoped permit`,
    );
  }
  if (decoded.permitAmount !== undefined) {
    reasons.push(`simulation: embedded Permit2 amount ${decoded.permitAmount} scoped to trade amountIn`);
  }

  const value = BigInt(input.swapTx.value ?? "0");
  // 3. eth_call simulation from the swapper
  try {
    await reader.call({ to: input.swapTx.to, data: input.swapTx.data, from: input.swapper, value });
    reasons.push("simulation: eth_call of the exact swap transaction succeeded");
  } catch (err) {
    return block(`simulation: eth_call reverted — ${revertReason(err)}`);
  }
  // 4. Gas estimation
  try {
    const gas = await reader.estimateGas({
      to: input.swapTx.to,
      data: input.swapTx.data,
      from: input.swapper,
      value,
    });
    result.gasEstimate = gas.toString();
    reasons.push(`simulation: gas estimate ${gas}`);
  } catch (err) {
    return block(`simulation: gas estimation failed — ${revertReason(err)}`);
  }

  result.ok = true;
  return result;
}
