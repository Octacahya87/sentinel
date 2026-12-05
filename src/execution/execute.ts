import { encodeFunctionData, type Address, type Hex } from "viem";
import { buildAttestation, publishAttestation, type AttestationIndexEntry } from "../attestation/attestation.js";
import type { ChainReader } from "../chain/reader.js";
import { evaluateGate, type GateDecision } from "../gate/gate.js";
import type { SpendGovernor } from "../gate/governor.js";
import type { RiskPolicy } from "../gate/policy.js";
import { PERMIT2_ADDRESS, simulateSwap } from "../gate/simulate.js";
import { InternalScannerProvider, type TradeIntent, type VerdictProvider } from "../gate/verdict.js";
import {
  CHAIN_USDC,
  quotedOut,
  SEPOLIA_DEMO,
  UNICHAIN_SEPOLIA_DEMO,
  UniswapApiError,
  type ApprovalResponse,
  type QuoteRequest,
  type QuoteResponse,
  type SwapTransaction,
} from "../uniswap/client.js";
import { permitTypedData, readPermit2Nonce, rescopePermit } from "./permit.js";

/**
 * End-to-end guarded execution:
 *
 *   intent -> Uniswap /quote -> token scan -> /swap build
 *          -> simulation gate -> spend governor -> sign + broadcast
 *          -> receipt verification -> attestation
 *
 * The ordering is the product: nothing is signed before the scan,
 * simulation, and governor have all passed, and every outcome — EXECUTE
 * or BLOCK — is attested with its reasons. Setup transactions (WETH wrap,
 * exact-amount Permit2 approval) are recorded separately from the swap.
 */

export interface WalletLike {
  address: Address;
  signTypedData(args: ReturnType<typeof permitTypedData>): Promise<Hex>;
  sendTransaction(tx: { to: Address; data: Hex; value?: bigint }): Promise<Hex>;
  waitReceipt(hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint }>;
}

export interface UniswapLike {
  quote(req: QuoteRequest): Promise<QuoteResponse>;
  swap(quote: QuoteResponse, signature?: Hex): Promise<{ swap: SwapTransaction }>;
  checkApproval(req: { walletAddress: Address; token: Address; amount: string; chainId: number }): Promise<ApprovalResponse>;
}

export interface ExecuteDeps {
  reader: ChainReader;
  uniswap: UniswapLike;
  wallet: WalletLike;
  policy: RiskPolicy;
  governor: SpendGovernor;
  internal?: VerdictProvider;
  external?: VerdictProvider;
  attestationDir?: string;
  /** Wrap ETH into WETH when tokenIn is the chain WETH and balance is short. Default true. */
  autoWrap?: boolean;
}

export interface ExecutionOutcome {
  decision: GateDecision;
  entry: AttestationIndexEntry;
  txHash?: Hex;
  setupTxs: Array<{ label: string; hash: Hex }>;
  quotedOut?: bigint;
  actualOut?: bigint;
  usdValue?: number;
  quoteRequestId?: string;
  routeString?: string;
}

const ERC20_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

const WETH_ABI = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
] as const;

const CHAIN_WETH: Record<number, Address> = {
  11155111: SEPOLIA_DEMO.weth,
  1301: UNICHAIN_SEPOLIA_DEMO.weth,
};

async function readUint(reader: ChainReader, to: Address, data: Hex, blockNumber?: bigint): Promise<bigint> {
  const out = await reader.call({ to, data, blockNumber });
  return out.length >= 66 ? BigInt(out.slice(0, 66)) : 0n;
}

export function tokenBalance(reader: ChainReader, token: Address, who: Address): Promise<bigint> {
  return readUint(reader, token, encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [who] }));
}

/**
 * Read the post-trade balance at the receipt block, retrying while the
 * RPC backend catches up. A load-balanced public RPC can serve the
 * receipt from one node and a stale balance from another (observed live
 * on Unichain Sepolia: receipt success, balance read lagged and reported
 * a zero delta for a swap that had delivered in full).
 */
async function tokenBalanceAtBlock(
  reader: ChainReader,
  token: Address,
  who: Address,
  blockNumber: bigint,
  before: bigint,
): Promise<bigint> {
  let last = before;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      last = await readUint(
        reader,
        token,
        encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [who] }),
        blockNumber,
      );
      if (last !== before) return last;
    } catch {
      // Block not yet visible on this backend; retry.
    }
    if (attempt < 7) await new Promise((r) => setTimeout(r, 1500));
  }
  return last;
}

/**
 * USD value of a trade from its quote. Only stablecoin-quoted trades are
 * valued (tokenOut or tokenIn is the chain USDC); anything else returns
 * undefined and the governor refuses it rather than guessing a price.
 */
export function usdValueFromQuote(quote: QuoteResponse, intent: TradeIntent): number | undefined {
  const usdc = CHAIN_USDC[intent.chainId];
  if (!usdc) return undefined;
  if (intent.tokenOut.toLowerCase() === usdc.address.toLowerCase()) {
    return Number(quotedOut(quote)) / 10 ** usdc.decimals;
  }
  if (intent.tokenIn.toLowerCase() === usdc.address.toLowerCase()) {
    return Number(intent.amountIn) / 10 ** usdc.decimals;
  }
  return undefined;
}

export async function executeTrade(intent: TradeIntent, deps: ExecuteDeps): Promise<ExecutionOutcome> {
  const { reader, uniswap, wallet, policy, governor } = deps;
  const internal = deps.internal ?? new InternalScannerProvider(reader);
  const setupTxs: Array<{ label: string; hash: Hex }> = [];
  const attest = (decision: GateDecision): AttestationIndexEntry =>
    publishAttestation(buildAttestation(intent, decision, policy), deps.attestationDir);
  const finish = (decision: GateDecision, extra: Partial<ExecutionOutcome> = {}): ExecutionOutcome => ({
    decision,
    entry: attest(decision),
    setupTxs,
    ...extra,
  });
  const blockAt = (
    base: GateDecision,
    stage: NonNullable<GateDecision["stage"]>,
    reasons: string[],
    patch: Partial<GateDecision> = {},
  ): GateDecision => ({
    ...base,
    ...patch,
    decision: "BLOCK",
    stage,
    reasons: [...base.reasons, ...reasons],
    decidedAt: new Date().toISOString(),
  });

  // 1. Quote (read-only; harmless before the scan, and the scan verdict
  //    stays primary when both fail).
  let quote: QuoteResponse | undefined;
  let quoteError: string | undefined;
  const intentSane = intent.tokenIn.toLowerCase() !== intent.tokenOut.toLowerCase() && intent.amountIn > 0n;
  if (intentSane) {
    try {
      quote = await uniswap.quote({
        tokenIn: intent.tokenIn,
        tokenOut: intent.tokenOut,
        tokenInChainId: intent.chainId,
        tokenOutChainId: intent.chainId,
        amount: intent.amountIn.toString(),
        type: "EXACT_INPUT",
        swapper: intent.swapper,
        // Request 1bp tighter than the policy floor: the API rounds each
        // split-route leg's minimum down separately, so its aggregate
        // minimum can land a few base units below the exact floor at the
        // same nominal tolerance (observed live on Unichain Sepolia).
        // The simulation gate still enforces the full policy floor.
        slippageTolerance: Math.max(policy.maxSlippageBps - 1, 1) / 100,
      });
    } catch (err) {
      quoteError =
        err instanceof UniswapApiError
          ? `Uniswap API ${err.status}: ${err.body.slice(0, 160)}`
          : (err as Error).message;
    }
  }

  // 2. Scan gate.
  const scanDecision = await evaluateGate(intent, internal, policy, deps.external);
  if (scanDecision.decision === "BLOCK") {
    const decision = quoteError
      ? { ...scanDecision, reasons: [...scanDecision.reasons, `uniswap: quote also unavailable (${quoteError})`] }
      : scanDecision;
    return finish(decision, { quoteRequestId: quote?.requestId });
  }
  if (!quote) {
    return finish(blockAt(scanDecision, "simulation", [`uniswap: no route — quote failed (${quoteError ?? "unknown"})`]));
  }
  const out = quotedOut(quote);
  const usdValue = usdValueFromQuote(quote, intent);
  const quoteMeta = { quotedOut: out, usdValue, quoteRequestId: quote.requestId, routeString: quote.quote.routeString };

  // 3. Funds: ensure the swapper holds amountIn of tokenIn (wrap WETH if needed).
  const balanceIn = await tokenBalance(reader, intent.tokenIn, intent.swapper);
  if (balanceIn < intent.amountIn) {
    const weth = CHAIN_WETH[intent.chainId];
    const canWrap = (deps.autoWrap ?? true) && weth && intent.tokenIn.toLowerCase() === weth.toLowerCase();
    if (!canWrap) {
      return finish(
        blockAt(scanDecision, "execution", [
          `execution: insufficient tokenIn balance (${balanceIn} < ${intent.amountIn})`,
        ]),
        quoteMeta,
      );
    }
    const needed = intent.amountIn - balanceIn;
    const ethBalance = await reader.getBalance(intent.swapper);
    const gasReserve = 2_000_000_000_000_000n; // 0.002 ETH kept for gas
    if (ethBalance < needed + gasReserve) {
      return finish(
        blockAt(scanDecision, "execution", [
          `execution: insufficient ETH to wrap ${needed} WETH and keep gas reserve (balance ${ethBalance})`,
        ]),
        quoteMeta,
      );
    }
    const wrapHash = await wallet.sendTransaction({
      to: weth,
      data: encodeFunctionData({ abi: WETH_ABI, functionName: "deposit" }),
      value: needed,
    });
    const wrapReceipt = await wallet.waitReceipt(wrapHash);
    setupTxs.push({ label: "wrap WETH", hash: wrapHash });
    if (wrapReceipt.status !== "success") {
      return finish(blockAt(scanDecision, "execution", ["execution: WETH wrap transaction reverted"]), quoteMeta);
    }
  }

  // 4. Approval: ask the API, but never broadcast its unlimited approval.
  //    Sentinel approves Permit2 for the exact amountIn itself.
  const setupReasons: string[] = [];
  try {
    const approval = await uniswap.checkApproval({
      walletAddress: intent.swapper,
      token: intent.tokenIn,
      amount: intent.amountIn.toString(),
      chainId: intent.chainId,
    });
    if (approval.approval) {
      setupReasons.push(
        "approval: API returned an approval transaction (unlimited amount observed live); Sentinel sends an exact-amount approval instead",
      );
    }
  } catch {
    setupReasons.push("approval: check_approval unavailable; proceeding on on-chain allowance read");
  }
  const allowance = await readUint(
    reader,
    intent.tokenIn,
    encodeFunctionData({ abi: ERC20_ABI, functionName: "allowance", args: [intent.swapper, PERMIT2_ADDRESS] }),
  );
  if (allowance < intent.amountIn) {
    const approveHash = await wallet.sendTransaction({
      to: intent.tokenIn,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "approve",
        args: [PERMIT2_ADDRESS, intent.amountIn],
      }),
    });
    const approveReceipt = await wallet.waitReceipt(approveHash);
    setupTxs.push({ label: "approve Permit2 (exact amount)", hash: approveHash });
    if (approveReceipt.status !== "success") {
      return finish(blockAt(scanDecision, "execution", ["execution: Permit2 approval transaction reverted"]), quoteMeta);
    }
    setupReasons.push(`approval: Permit2 approved for exact amountIn ${intent.amountIn}`);
  } else {
    setupReasons.push("approval: existing Permit2 allowance covers amountIn");
  }

  // 5. Permit: verify + re-scope before signing anything.
  let swapQuote = quote;
  let signature: Hex | undefined;
  if (quote.permitData) {
    const nonce = await readPermit2Nonce(reader, intent.swapper, intent.tokenIn, quote.permitData.values.spender);
    const check = rescopePermit(quote.permitData, {
      chainId: intent.chainId,
      tokenIn: intent.tokenIn,
      amountIn: intent.amountIn,
      nonce,
    });
    if (!check.ok || !check.permit) {
      return finish(blockAt(scanDecision, "simulation", check.reasons), quoteMeta);
    }
    setupReasons.push(...check.reasons);
    signature = await wallet.signTypedData(permitTypedData(check.permit));
    swapQuote = { ...quote, permitData: check.permit };
  }

  // 6. Build the swap transaction, then simulate it exactly as broadcast.
  const { swap } = await uniswap.swap(swapQuote, signature);
  if (policy.requireSimulation) {
    const simulation = await simulateSwap(reader, {
      chainId: intent.chainId,
      swapTx: swap,
      swapper: intent.swapper,
      tokenOut: intent.tokenOut,
      quotedOut: out,
      amountIn: intent.amountIn,
      policy,
    });
    if (!simulation.ok) {
      return finish(
        blockAt(scanDecision, "simulation", [...setupReasons, ...simulation.reasons], { simulation }),
        quoteMeta,
      );
    }
    scanDecision.simulation = simulation;
    scanDecision.reasons.push(...setupReasons, ...simulation.reasons);
  } else {
    scanDecision.reasons.push(...setupReasons, "simulation: skipped by policy (requireSimulation=false)");
  }

  // 7. Spend governor.
  const governorResult = governor.check(intent, usdValue ?? Number.NaN);
  scanDecision.governor = governorResult;
  if (!governorResult.allowed) {
    return finish(blockAt(scanDecision, "governor", governorResult.reasons), quoteMeta);
  }
  scanDecision.reasons.push(...governorResult.reasons);

  // 8. Broadcast + verify by receipt and balance delta (receipt is truth).
  const balanceOutBefore = await tokenBalance(reader, intent.tokenOut, intent.swapper);
  const txHash = await wallet.sendTransaction({
    to: swap.to,
    data: swap.data,
    value: BigInt(swap.value ?? "0"),
  });
  const receipt = await wallet.waitReceipt(txHash);
  if (receipt.status !== "success") {
    const decision: GateDecision = {
      ...scanDecision,
      stage: "execution",
      decidedAt: new Date().toISOString(),
      reasons: [...scanDecision.reasons, "execution: swap transaction reverted on-chain; no spend recorded"],
      execution: { txHash, status: "reverted", quotedOut: out.toString(), blockNumber: receipt.blockNumber.toString() },
    };
    return finish(decision, { ...quoteMeta, txHash });
  }
  const balanceOutAfter = await tokenBalanceAtBlock(
    reader,
    intent.tokenOut,
    intent.swapper,
    receipt.blockNumber,
    balanceOutBefore,
  );
  const actualOut = balanceOutAfter - balanceOutBefore;
  governor.recordSpend({ tokenOut: intent.tokenOut, usdValue: governorResult.usdValue, txHash });
  const decision: GateDecision = {
    ...scanDecision,
    stage: "execution",
    decidedAt: new Date().toISOString(),
    reasons: [
      ...scanDecision.reasons,
      `execution: swap confirmed in block ${receipt.blockNumber}; received ${actualOut} tokenOut base units (quoted ${out})`,
    ],
    execution: {
      txHash,
      status: "success",
      quotedOut: out.toString(),
      actualOut: actualOut.toString(),
      blockNumber: receipt.blockNumber.toString(),
    },
  };
  return finish(decision, { ...quoteMeta, txHash, actualOut });
}
