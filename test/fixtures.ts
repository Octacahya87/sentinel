import { encodeAbiParameters, type Address, type Hex } from "viem";
import type { ChainReader } from "../src/chain/reader.js";
import { EIP1967, selectorOf } from "../src/scanner/checks.js";

export const SAFE = "0x0000000000000000000000000000000000000001" as Address;
export const MINTABLE = "0x0000000000000000000000000000000000000002" as Address;
export const HONEYPOT = "0x0000000000000000000000000000000000000003" as Address;
export const PROXY_TOKEN = "0x0000000000000000000000000000000000000004" as Address;
export const PAIR = "0x0000000000000000000000000000000000000005" as Address;
export const OWNER = "0x00000000000000000000000000000000000000aa" as Address;
export const HOLDER = "0x00000000000000000000000000000000000000bb" as Address;
export const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function bytecodeWith(signatures: string[]): Hex {
  const selectors = signatures.map((s) => selectorOf(s).slice(2)).join("");
  return `0x6080604052348015600f57600080fd5b50${selectors}00` as Hex;
}

function word(value: bigint): Hex {
  return encodeAbiParameters([{ type: "uint256" }], [value]);
}

export interface FakeTokenSpec {
  signatures: string[];
  owner?: Address;
  proxyImpl?: Address;
  /** Proxy exposed only via implementation() getter (FiatTokenProxy style), EIP-1967 slot empty. */
  getterOnlyProxy?: boolean;
  /** Revert transfer(to=pair) unless from is owner — the classic honeypot trap. */
  blockSells?: boolean;
  pairBalance?: bigint;
  holderBalance?: bigint;
}

export class FakeChainReader implements ChainReader {
  readonly chainId = 11155111;
  private tokens = new Map<string, FakeTokenSpec>();

  addToken(address: Address, spec: FakeTokenSpec): this {
    this.tokens.set(address.toLowerCase(), spec);
    return this;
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

  async call(args: { to: Address; data: Hex; from?: Address }): Promise<Hex> {
    const spec = this.tokens.get(args.to.toLowerCase());
    const selector = args.data.slice(0, 10).toLowerCase();
    if (selector === selectorOf("owner()")) {
      if (!spec?.owner) throw new Error("execution reverted: no owner()");
      return encodeAbiParameters([{ type: "address" }], [spec.owner]);
    }
    if (selector === selectorOf("transfer(address,uint256)")) {
      const to = `0x${args.data.slice(34, 74)}`.toLowerCase();
      if (spec?.blockSells && to === PAIR.toLowerCase() && args.from?.toLowerCase() !== spec.owner?.toLowerCase()) {
        throw new Error("execution reverted: selling disabled");
      }
      return word(1n);
    }
    if (selector === selectorOf("balanceOf(address)")) {
      const who = `0x${args.data.slice(34, 74)}`.toLowerCase();
      if (who === PAIR.toLowerCase()) return word(spec?.pairBalance ?? 0n);
      if (who === HOLDER.toLowerCase()) return word(spec?.holderBalance ?? 0n);
      return word(0n);
    }
    if (selector === selectorOf("implementation()")) {
      if (!spec?.proxyImpl) throw new Error("execution reverted: no implementation()");
      return encodeAbiParameters([{ type: "address" }], [spec.proxyImpl]);
    }
    if (selector === selectorOf("totalSupply()")) return word(1_000_000n);
    throw new Error(`execution reverted: unknown selector ${selector}`);
  }

  async getBalance(): Promise<bigint> {
    return 0n;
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
    });
}

export const fullSource = async () => ({ status: "full" as const, abi: [] });
export const noSource = async () => ({ status: "none" as const });
