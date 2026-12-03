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

export interface QuoteResponse {
  routing: string;
  quote: Record<string, unknown> & { output?: { amount?: string } };
  permitData?: unknown;
  [key: string]: unknown;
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

  checkApproval(req: { walletAddress: Address; token: Address; amount: string; chainId: number }): Promise<unknown> {
    return this.post("/check_approval", req);
  }
}

/** Sepolia demo pair (verified 2 Dec): WETH -> USDC. */
export const SEPOLIA_DEMO = {
  chainId: 11155111,
  weth: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14" as Address,
  usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address,
} as const;
