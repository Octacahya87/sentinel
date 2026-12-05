import { encodeAbiParameters, encodeFunctionData, type Address, type Hex } from "viem";
import type { ChainReader } from "../src/chain/reader.js";
import type { WalletLike } from "../src/execution/execute.js";
import type { permitTypedData } from "../src/execution/permit.js";
import { PERMIT2_ADDRESS, UNIVERSAL_ROUTERS } from "../src/gate/simulate.js";
import { EIP1967, selectorOf } from "../src/scanner/checks.js";
import type { ApprovalResponse, PermitData, QuoteRequest, QuoteResponse, SwapTransaction } from "../src/uniswap/client.js";
import { UniswapApiError } from "../src/uniswap/client.js";

export const SAFE = "0x0000000000000000000000000000000000000001" as Address;
export const MINTABLE = "0x0000000000000000000000000000000000000002" as Address;
export const HONEYPOT = "0x0000000000000000000000000000000000000003" as Address;
export const PROXY_TOKEN = "0x0000000000000000000000000000000000000004" as Address;
export const PAIR = "0x0000000000000000000000000000000000000005" as Address;
export const OWNER = "0x00000000000000000000000000000000000000aa" as Address;
export const HOLDER = "0x00000000000000000000000000000000000000bb" as Address;
export const ZERO = "0x0000000000000000000000000000000000000000" as Address;
export const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;
/** Real Sepolia demo addresses, for execution-path tests (governor USD valuation keys off USDC). */
export const WETH = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14" as Address;
export const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;
export const ROUTER = UNIVERSAL_ROUTERS[11155111][0];

function bytecodeWith(signatures: string[]): Hex {
  const selectors = signatures.map((s) => selectorOf(s).slice(2)).join("");
  return `0x6080604052348015600f57600080fd5b50${selectors}00` as Hex;
}

function word(value: bigint): Hex {
  return encodeAbiParameters([{ type: "uint256" }], [value]);
}

function addrWord(data: Hex, wordIndex: number): string {
  return `0x${data.slice(10 + wordIndex * 64 + 24, 10 + (wordIndex + 1) * 64)}`.toLowerCase();
}

export interface FakeTokenSpec {
  signatures: string[];
  owner?: Address;
  proxyImpl?: Address;
  /** Proxy exposed only via implementation() getter (FiatTokenProxy style), EIP-1967 slot empty. */
  getterOnlyProxy?: boolean;
  /** Revert transfer(to=pair) unless from is owner — the classic honeypot trap. */
  blockSells?: boolean;
  /** Revert sells above this amount (threshold honeypot: dust sells pass). */
  blockSellsAbove?: bigint;
  pairBalance?: bigint;
  holderBalance?: bigint;
  /** For pair contracts: token0/token1 the pair reports. */
  pairTokens?: [Address, Address];
  /** LP balance held by the dead address (burned share numerator). */
  lpBurned?: bigint;
}

export class FakeChainReader implements ChainReader {
  readonly chainId = 11155111;
  private tokens = new Map<string, FakeTokenSpec>();
  private balances = new Map<string, bigint>();
  private allowances = new Map<string, bigint>();
  private permit2Nonces = new Map<string, bigint>();
  private ethBalances = new Map<string, bigint>();
  /** When true, Universal Router eth_call + estimateGas revert. */
  swapReverts = false;

  addToken(address: Address, spec: FakeTokenSpec): this {
    this.tokens.set(address.toLowerCase(), spec);
    if (spec.pairBalance !== undefined) this.setBalance(address, PAIR, spec.pairBalance);
    if (spec.holderBalance !== undefined) this.setBalance(address, HOLDER, spec.holderBalance);
    return this;
  }

  setBalance(token: Address, who: Address, amount: bigint): void {
    this.balances.set(`${token.toLowerCase()}|${who.toLowerCase()}`, amount);
  }

  balanceOf(token: Address, who: Address): bigint {
    return this.balances.get(`${token.toLowerCase()}|${who.toLowerCase()}`) ?? 0n;
  }

  setAllowance(token: Address, owner: Address, spender: Address, amount: bigint): void {
    this.allowances.set(`${token.toLowerCase()}|${owner.toLowerCase()}|${spender.toLowerCase()}`, amount);
  }

  setEthBalance(who: Address, amount: bigint): void {
    this.ethBalances.set(who.toLowerCase(), amount);
  }

  async getCode(address: Address): Promise<Hex | undefined> {
    const spec = this.tokens.get(address.toLowerCase());
    if (!spec) return "0x";
    return bytecodeWith(spec.signatures);
  }

  async getStorageAt(address: Address, slot: Hex): Promise<Hex> {
    const spec = this.tokens.get(address.toLowerCase());
    if (spec?.proxyImpl && !spec.getterOnlyProxy && slot.toLowerCase() === EIP1967.implementation) {
      return encodeAbiParameters([{ type: "address" }], [spec.proxyImpl]);
    }
    return `0x${"0".repeat(64)}` as Hex;
  }

  /** Simulate a lagging RPC backend: block-tagged balanceOf reads return a stale value N times. */
  balanceLag: { reads: number; stale: bigint } | undefined;

  async call(args: { to: Address; data: Hex; from?: Address; value?: bigint; blockNumber?: bigint }): Promise<Hex> {
    const selector = args.data.slice(0, 10).toLowerCase();
    if (args.blockNumber !== undefined && this.balanceLag && this.balanceLag.reads > 0 && selector === selectorOf("balanceOf(address)")) {
      this.balanceLag.reads -= 1;
      return word(this.balanceLag.stale);
    }
    // Universal Router simulation surface
    if (args.to.toLowerCase() === ROUTER.toLowerCase()) {
      if (this.swapReverts) throw new Error("execution reverted: TooLittleReceived");
      return "0x";
    }
    // Permit2 allowance read
    if (args.to.toLowerCase() === PERMIT2_ADDRESS.toLowerCase()) {
      if (selector === selectorOf("allowance(address,address,address)")) {
        const owner = addrWord(args.data, 0);
        const token = addrWord(args.data, 1);
        const spender = addrWord(args.data, 2);
        const nonce = this.permit2Nonces.get(`${owner}|${token}|${spender}`) ?? 0n;
        return encodeAbiParameters(
          [{ type: "uint160" }, { type: "uint48" }, { type: "uint48" }],
          [0n, 0, Number(nonce)],
        );
      }
      throw new Error("execution reverted: unknown Permit2 selector");
    }

    const spec = this.tokens.get(args.to.toLowerCase());
    if (selector === selectorOf("owner()")) {
      if (!spec?.owner) throw new Error("execution reverted: no owner()");
      return encodeAbiParameters([{ type: "address" }], [spec.owner]);
    }
    if (selector === selectorOf("transfer(address,uint256)")) {
      const to = addrWord(args.data, 0);
      const amount = BigInt(`0x${args.data.slice(74, 138)}`);
      const from = (args.from ?? ZERO).toLowerCase();
      if (amount > this.balanceOf(args.to, from as Address)) {
        throw new Error("execution reverted: balance");
      }
      const isSell = to === PAIR.toLowerCase() && from !== spec?.owner?.toLowerCase();
      if (spec?.blockSells && isSell) throw new Error("execution reverted: selling disabled");
      if (spec?.blockSellsAbove !== undefined && isSell && amount > spec.blockSellsAbove) {
        throw new Error("execution reverted: sell amount too large");
      }
      return word(1n);
    }
    if (selector === selectorOf("balanceOf(address)")) {
      const who = addrWord(args.data, 0);
      if (who === DEAD.toLowerCase() && spec?.lpBurned !== undefined) return word(spec.lpBurned);
      return word(this.balanceOf(args.to, who as Address));
    }
    if (selector === selectorOf("allowance(address,address)")) {
      const owner = addrWord(args.data, 0);
      const spender = addrWord(args.data, 1);
      return word(this.allowances.get(`${args.to.toLowerCase()}|${owner}|${spender}`) ?? 0n);
    }
    if (selector === selectorOf("token0()") || selector === selectorOf("token1()")) {
      if (!spec?.pairTokens) throw new Error("execution reverted: no token0/token1");
      const idx = selector === selectorOf("token0()") ? 0 : 1;
      return encodeAbiParameters([{ type: "address" }], [spec.pairTokens[idx]]);
    }
    if (selector === selectorOf("implementation()")) {
      if (!spec?.proxyImpl) throw new Error("execution reverted: no implementation()");
      return encodeAbiParameters([{ type: "address" }], [spec.proxyImpl]);
    }
    if (selector === selectorOf("totalSupply()")) return word(1_000_000n);
    if (selector === selectorOf("approve(address,uint256)")) return word(1n);
    if (selector === selectorOf("deposit()")) return "0x";
    throw new Error(`execution reverted: unknown selector ${selector}`);
  }

  async estimateGas(args: { to: Address; data: Hex; from?: Address; value?: bigint }): Promise<bigint> {
    if (args.to.toLowerCase() === ROUTER.toLowerCase() && this.swapReverts) {
      throw new Error("execution reverted: TooLittleReceived");
    }
    return 250_000n;
  }

  async getBalance(address: Address): Promise<bigint> {
    return this.ethBalances.get(address.toLowerCase()) ?? 0n;
  }
}

export function standardFixtures(): FakeChainReader {
  return new FakeChainReader()
    .addToken(SAFE, {
      signatures: ["transfer(address,uint256)", "approve(address,uint256)", "balanceOf(address)"],
      pairBalance: 500_000n,
      holderBalance: 10_000n,
    })
    .addToken(MINTABLE, {
      signatures: ["transfer(address,uint256)", "mint(address,uint256)", "owner()"],
      owner: OWNER,
      pairBalance: 500_000n,
      holderBalance: 10_000n,
    })
    .addToken(HONEYPOT, {
      signatures: ["transfer(address,uint256)", "addToBlacklist(address)", "setPair(address)", "owner()"],
      owner: OWNER,
      blockSells: true,
      pairBalance: 500_000n,
      holderBalance: 10_000n,
    })
    .addToken(PROXY_TOKEN, {
      signatures: ["transfer(address,uint256)"],
      proxyImpl: "0x00000000000000000000000000000000000000cc" as Address,
    })
    .addToken(PAIR, {
      signatures: ["getReserves()", "totalSupply()", "balanceOf(address)", "token0()", "token1()"],
      pairTokens: [SAFE, WETH],
      lpBurned: 900_000n,
    });
}

/** Execution-path fixtures: WETH + USDC at their real Sepolia addresses. */
export function executionFixtures(): FakeChainReader {
  const reader = standardFixtures()
    .addToken(WETH, {
      signatures: ["transfer(address,uint256)", "approve(address,uint256)", "balanceOf(address)", "deposit()"],
    })
    .addToken(USDC, {
      signatures: ["transfer(address,uint256)", "approve(address,uint256)", "balanceOf(address)"],
    });
  reader.setEthBalance(HOLDER, 20_000_000_000_000_000n); // 0.02 ETH
  return reader;
}

export const fullSource = async () => ({ status: "full" as const, abi: [] });
export const noSource = async () => ({ status: "none" as const });

// ---------- Fake Uniswap + wallet for execution tests ----------

const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

export function fakePermitData(spender: Address = ROUTER): PermitData {
  return {
    domain: { name: "Permit2", chainId: 11155111, verifyingContract: PERMIT2_ADDRESS },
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
    values: {
      details: { token: WETH, amount: MAX_UINT160.toString(), expiration: "1799022291", nonce: "0" },
      spender,
      sigDeadline: "1796432091",
    },
  };
}

const UR_ABI = [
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
] as const;

/** Build Universal Router calldata: optional PERMIT2_PERMIT + V3_SWAP_EXACT_IN. */
export function buildSwapCalldata(args: {
  swapper: Address;
  amountIn: bigint;
  minOut: bigint;
  permit?: PermitData;
}): Hex {
  const inputs: Hex[] = [];
  let commands = "0x";
  if (args.permit) {
    commands += "0a";
    inputs.push(
      encodeAbiParameters(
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
        [
          [
            [
              args.permit.values.details.token,
              BigInt(args.permit.values.details.amount),
              Number(args.permit.values.details.expiration),
              Number(args.permit.values.details.nonce),
            ],
            args.permit.values.spender,
            BigInt(args.permit.values.sigDeadline),
          ],
          "0x1234",
        ],
      ),
    );
  }
  commands += "00";
  const path = `0x${WETH.slice(2)}0001f4${USDC.slice(2)}` as Hex;
  inputs.push(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes" },
        { type: "bool" },
      ],
      [args.swapper, args.amountIn, args.minOut, path, true],
    ),
  );
  return encodeFunctionData({ abi: UR_ABI, functionName: "execute", args: [commands as Hex, inputs] });
}

/**
 * Split-route calldata as observed live on Unichain Sepolia: several
 * V3_SWAP_EXACT_IN legs with amountOutMinimum = 0 paying MSG_SENDER,
 * then a SWEEP enforcing the aggregate floor for tokenOut.
 */
export function buildSplitSwapCalldata(args: {
  legs: Array<{ amountIn: bigint }>;
  sweepMinOut: bigint;
  permit?: PermitData;
}): Hex {
  const inputs: Hex[] = [];
  let commands = "0x";
  if (args.permit) {
    commands += "0a";
    inputs.push(
      encodeAbiParameters(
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
        [
          [
            [
              args.permit.values.details.token,
              BigInt(args.permit.values.details.amount),
              Number(args.permit.values.details.expiration),
              Number(args.permit.values.details.nonce),
            ],
            args.permit.values.spender,
            BigInt(args.permit.values.sigDeadline),
          ],
          "0x1234",
        ],
      ),
    );
  }
  const path = `0x${WETH.slice(2)}0001f4${USDC.slice(2)}` as Hex;
  for (const leg of args.legs) {
    commands += "00";
    inputs.push(
      encodeAbiParameters(
        [
          { type: "address" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "bytes" },
          { type: "bool" },
        ],
        ["0x0000000000000000000000000000000000000002", leg.amountIn, 0n, path, true],
      ),
    );
  }
  commands += "04";
  inputs.push(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint256" }],
      [USDC, "0x0000000000000000000000000000000000000002", args.sweepMinOut],
    ),
  );
  return encodeFunctionData({ abi: UR_ABI, functionName: "execute", args: [commands as Hex, inputs] });
}

export class FakeUniswap {
  quotedOutAmount = 47_063_333n;
  permitSpender: Address = ROUTER;
  quoteError: Error | undefined;
  swapMinOutOverride: bigint | undefined;
  routerOverride: Address | undefined;
  lastQuoteRequest: QuoteRequest | undefined;

  async quote(req: QuoteRequest): Promise<QuoteResponse> {
    this.lastQuoteRequest = req;
    if (this.quoteError) throw this.quoteError;
    const min = (this.quotedOutAmount * 995n) / 1000n;
    return {
      routing: "CLASSIC",
      requestId: "fake-request-id",
      permitData: fakePermitData(this.permitSpender),
      quote: {
        chainId: req.tokenInChainId,
        swapper: req.swapper,
        tradeType: "EXACT_INPUT",
        input: { amount: req.amount, token: req.tokenIn, maximumAmount: req.amount },
        output: { amount: this.quotedOutAmount.toString(), minimumAmount: min.toString(), token: req.tokenOut },
        routeString: "[v3] 100.00% = [0.05%] 0x3289680dD4d6C10bb19b899729cda5eEF58AEfF1",
      },
    };
  }

  async swap(quote: QuoteResponse, _signature?: Hex): Promise<{ swap: SwapTransaction }> {
    const amountIn = BigInt(quote.quote.input?.amount ?? "0");
    const minOut = this.swapMinOutOverride ?? BigInt(quote.quote.output?.minimumAmount ?? "0");
    return {
      swap: {
        to: this.routerOverride ?? ROUTER,
        data: buildSwapCalldata({
          swapper: (quote.quote.swapper as Address) ?? HOLDER,
          amountIn,
          minOut,
          permit: quote.permitData ?? undefined,
        }),
        value: "0",
        chainId: 11155111,
      },
    };
  }

  async checkApproval(req: { walletAddress: Address; token: Address; amount: string; chainId: number }): Promise<ApprovalResponse> {
    // Mirrors the live API: an unlimited-amount approval transaction.
    return {
      requestId: "fake-approval-id",
      approval: {
        to: req.token,
        from: req.walletAddress,
        data: encodeFunctionData({
          abi: [
            {
              type: "function",
              name: "approve",
              stateMutability: "nonpayable",
              inputs: [{ type: "address" }, { type: "uint256" }],
              outputs: [{ type: "bool" }],
            },
          ],
          functionName: "approve",
          args: [PERMIT2_ADDRESS, MAX_UINT256],
        }),
        value: "0x00",
        chainId: req.chainId,
      },
    };
  }
}

export class FakeWallet implements WalletLike {
  readonly address = HOLDER;
  sends: Array<{ to: Address; data: Hex; value?: bigint }> = [];
  signCalls: Array<ReturnType<typeof permitTypedData>> = [];
  swapRevertsOnChain = false;
  /** Token amounts credited on a successful swap broadcast. */
  swapCredit: { token: Address; amount: bigint } = { token: USDC, amount: 47_000_000n };
  private counter = 0;

  constructor(private readonly reader: FakeChainReader) {}

  async signTypedData(args: ReturnType<typeof permitTypedData>): Promise<Hex> {
    this.signCalls.push(args);
    return `0x${"ab".repeat(65)}` as Hex;
  }

  async sendTransaction(tx: { to: Address; data: Hex; value?: bigint }): Promise<Hex> {
    this.sends.push(tx);
    const selector = tx.data.slice(0, 10).toLowerCase();
    if (selector === selectorOf("deposit()")) {
      const value = tx.value ?? 0n;
      this.reader.setEthBalance(this.address, (await this.reader.getBalance(this.address)) - value);
      this.reader.setBalance(tx.to, this.address, this.reader.balanceOf(tx.to, this.address) + value);
    } else if (selector === selectorOf("approve(address,uint256)")) {
      const spender = addrWord(tx.data, 0) as Address;
      const amount = BigInt(`0x${tx.data.slice(74, 138)}`);
      this.reader.setAllowance(tx.to, this.address, spender, amount);
    } else if (tx.to.toLowerCase() === ROUTER.toLowerCase()) {
      if (!this.swapRevertsOnChain) {
        this.reader.setBalance(
          this.swapCredit.token,
          this.address,
          this.reader.balanceOf(this.swapCredit.token, this.address) + this.swapCredit.amount,
        );
      }
    }
    this.counter += 1;
    return `0x${this.counter.toString(16).padStart(64, "0")}` as Hex;
  }

  async waitReceipt(_hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint }> {
    const last = this.sends[this.sends.length - 1];
    if (last?.to.toLowerCase() === ROUTER.toLowerCase() && this.swapRevertsOnChain) {
      return { status: "reverted", blockNumber: 12_000_000n };
    }
    return { status: "success", blockNumber: 12_000_000n };
  }

  swapSends(): number {
    return this.sends.filter((s) => s.to.toLowerCase() === ROUTER.toLowerCase()).length;
  }
}

export { UniswapApiError };
