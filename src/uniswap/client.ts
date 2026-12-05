import type { Address, Hex } from "viem";

/**
 * Uniswap Trading API client (trade-api.gateway.uniswap.org).
 * Flow: POST /v1/quote -> Sentinel gate sits HERE (scan + simulate + govern)
 * -> POST /v1/swap returns the transaction to sign -> broadcast via own RPC.
 * The gate never runs after signing; that ordering is the product.
 */
const BASE = "https://trade-api.gateway.uniswap.org/v1";

export interface QuoteRequest {
  tokenIn: Address;
  tokenOut: Address;
  tokenInChainId: number;
  tokenOutChainId: number;
  amount: string;
  type: "EXACT_INPUT" | "EXACT_OUTPUT";
  swapper: Address;
  slippageTolerance?: number;
}

export interface PermitData {
  domain: { name: string; chainId: number; verifyingContract: Address };
  types: Record<string, Array<{ name: string; type: string }>>;
  values: {
    details: { token: Address; amount: string; expiration: string; nonce: string };
    spender: Address;
    sigDeadline: string;
  };
}

export interface QuoteResponse {
  routing: string;
  requestId?: string;
  quote: Record<string, unknown> & {
    output?: { amount?: string; minimumAmount?: string; token?: string };
    input?: { amount?: string; maximumAmount?: string; token?: string };
    routeString?: string;
  };
  permitData?: PermitData | null;
  [key: string]: unknown;
}

export interface ApprovalResponse {
  approval: { to: Address; from: Address; data: Hex; value: string; chainId: number } | null;
  cancel?: unknown;
  requestId?: string;
}

/** Quoted output in tokenOut base units; throws when the API omits it. */
export function quotedOut(quote: QuoteResponse): bigint {
  const amount = quote.quote.output?.amount;
  if (!amount) throw new Error("quote response missing quote.output.amount");
  return BigInt(amount);
}

/** API-computed minimum output (after slippage), when present. */
export function quotedMinimumOut(quote: QuoteResponse): bigint | undefined {
  const min = quote.quote.output?.minimumAmount;
  return min ? BigInt(min) : undefined;
}

export interface SwapTransaction {
  to: Address;
  data: Hex;
  value: string;
  gasLimit?: string;
  chainId?: number;
}

export class UniswapApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Uniswap API ${status}: ${body.slice(0, 300)}`);
  }
}

export class UniswapClient {
  constructor(private readonly apiKey: string) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": this.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new UniswapApiError(res.status, text);
    return JSON.parse(text) as T;
  }

  quote(req: QuoteRequest): Promise<QuoteResponse> {
    return this.post<QuoteResponse>("/quote", req);
  }

  async swap(quote: QuoteResponse, signature?: Hex): Promise<{ swap: SwapTransaction }> {
    return this.post<{ swap: SwapTransaction }>("/swap", {
      quote: quote.quote,
      ...(quote.permitData ? { permitData: quote.permitData, signature } : {}),
    });
  }

  checkApproval(req: { walletAddress: Address; token: Address; amount: string; chainId: number }): Promise<ApprovalResponse> {
    return this.post<ApprovalResponse>("/check_approval", req);
  }
}

/** Sepolia demo pair (verified 2 Dec): WETH -> USDC. */
export const SEPOLIA_DEMO = {
  chainId: 11155111,
  weth: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14" as Address,
  usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address,
} as const;

/**
 * Unichain Sepolia demo pair (verified 5 Dec 2026 against Uniswap +
 * Circle docs): WETH9 predeploy -> Circle USDC. Universal Router 2.1.2
 * on 1301 is 0xDf38F24fE153761634Be942F9d859f3DBA857E95.
 */
export const UNICHAIN_SEPOLIA_DEMO = {
  chainId: 1301,
  weth: "0x4200000000000000000000000000000000000006" as Address,
  usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F" as Address,
} as const;

/** Canonical stablecoin per demo chain, for USD valuation in the governor. */
export const CHAIN_USDC: Record<number, { address: Address; decimals: number }> = {
  11155111: { address: SEPOLIA_DEMO.usdc, decimals: 6 },
  1301: { address: UNICHAIN_SEPOLIA_DEMO.usdc, decimals: 6 },
};
