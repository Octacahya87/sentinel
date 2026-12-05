import { encodeFunctionData, type Address } from "viem";
import type { ChainReader } from "../chain/reader.js";
import { PERMIT2_ADDRESS, UNIVERSAL_ROUTERS } from "../gate/simulate.js";
import type { PermitData } from "../uniswap/client.js";

/**
 * Permit2 handling — Sentinel never signs the API's default permit as-is.
 *
 * Observed live on Sepolia + Unichain Sepolia (5 Dec 2026): /quote returns
 * permitData with details.amount = 2^160-1 (max uint160) and a far-future
 * expiration, and /check_approval returns an ERC20 approve of 2^256-1.
 * Signing either would grant the router an effectively unlimited,
 * long-lived allowance — exactly what Sentinel exists to prevent.
 *
 * Instead Sentinel:
 *  1. verifies the permit's token, spender (must be the chain's Universal
 *     Router), domain chain, and verifying contract;
 *  2. re-scopes it to this trade only: amount = amountIn, expiration and
 *     sigDeadline = now + 30 minutes, nonce = the live Permit2 nonce;
 *  3. signs the re-scoped payload and passes it to /swap.
 *
 * The ERC20 approval to Permit2 is likewise sent for the exact amountIn,
 * never the API's unlimited approval transaction.
 */

export interface PermitCheck {
  ok: boolean;
  reasons: string[];
  /** Re-scoped permit ready to sign; present only when ok. */
  permit?: PermitData;
  originalAmount?: string;
}

const PERMIT2_ALLOWANCE_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "token", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [
      { name: "amount", type: "uint160" },
      { name: "expiration", type: "uint48" },
      { name: "nonce", type: "uint48" },
    ],
  },
] as const;

/** Live Permit2 nonce for (owner, token, spender); the permit must carry it. */
export async function readPermit2Nonce(
  reader: ChainReader,
  owner: Address,
  token: Address,
  spender: Address,
): Promise<bigint> {
  const data = encodeFunctionData({
    abi: PERMIT2_ALLOWANCE_ABI,
    functionName: "allowance",
    args: [owner, token, spender],
  });
  const out = await reader.call({ to: PERMIT2_ADDRESS, data });
  // (uint160 amount, uint48 expiration, uint48 nonce) — three 32-byte words.
  if (out.length < 2 + 64 * 3) throw new Error("Permit2 allowance read returned short data");
  return BigInt(`0x${out.slice(2 + 64 * 2, 2 + 64 * 3)}`);
}

export interface RescopeInput {
  chainId: number;
  tokenIn: Address;
  amountIn: bigint;
  /** Live Permit2 nonce from readPermit2Nonce. */
  nonce: bigint;
  nowSeconds?: number;
  /** Permit lifetime; default 30 minutes. */
  ttlSeconds?: number;
}

export function rescopePermit(permitData: PermitData, input: RescopeInput): PermitCheck {
  const reasons: string[] = [];
  const fail = (reason: string): PermitCheck => ({ ok: false, reasons: [reason] });

  if (permitData.domain.verifyingContract.toLowerCase() !== PERMIT2_ADDRESS.toLowerCase()) {
    return fail(
      `permit: verifyingContract ${permitData.domain.verifyingContract} is not Permit2 — refusing to sign`,
    );
  }
  if (permitData.domain.chainId !== input.chainId) {
    return fail(`permit: domain chainId ${permitData.domain.chainId} != intent chain ${input.chainId}`);
  }
  if (permitData.values.details.token.toLowerCase() !== input.tokenIn.toLowerCase()) {
    return fail(
      `permit: token ${permitData.values.details.token} != tokenIn ${input.tokenIn} — refusing to sign`,
    );
  }
  const routers = UNIVERSAL_ROUTERS[input.chainId] ?? [];
  if (!routers.some((r) => r.toLowerCase() === permitData.values.spender.toLowerCase())) {
    return fail(
      `permit: spender ${permitData.values.spender} is not a known Universal Router for chain ${input.chainId} — refusing to sign`,
    );
  }

  const originalAmount = permitData.values.details.amount;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const deadline = now + (input.ttlSeconds ?? 1800);
  const permit: PermitData = {
    domain: permitData.domain,
    types: permitData.types,
    values: {
      details: {
        token: permitData.values.details.token,
        amount: input.amountIn.toString(),
        expiration: String(deadline),
        nonce: input.nonce.toString(),
      },
      spender: permitData.values.spender,
      sigDeadline: String(deadline),
    },
  };
  reasons.push(
    `permit: API default amount ${originalAmount} re-scoped to exact trade amountIn ${input.amountIn}`,
    `permit: expiration + sigDeadline set to +${input.ttlSeconds ?? 1800}s, nonce ${input.nonce} (live Permit2 nonce)`,
    `permit: spender verified as Universal Router ${permitData.values.spender}`,
  );
  return { ok: true, reasons, permit, originalAmount };
}

/** EIP-712 message for viem signTypedData from a (re-scoped) PermitData. */
export function permitTypedData(permit: PermitData) {
  return {
    domain: {
      name: permit.domain.name,
      chainId: permit.domain.chainId,
      verifyingContract: permit.domain.verifyingContract,
    },
    types: {
      PermitSingle: [
        { name: "details", type: "PermitDetails" },
        { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" },
      ],
      PermitDetails: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
    },
    primaryType: "PermitSingle" as const,
    message: {
      details: {
        token: permit.values.details.token,
        amount: BigInt(permit.values.details.amount),
        expiration: Number(permit.values.details.expiration),
        nonce: Number(permit.values.details.nonce),
      },
      spender: permit.values.spender,
      sigDeadline: BigInt(permit.values.sigDeadline),
    },
  };
}
