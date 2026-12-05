import { createPublicClient, http, type Address, type Chain, type Hex, type PublicClient } from "viem";
import { mainnet, sepolia, unichainSepolia } from "viem/chains";

/**
 * The scanner never talks to viem directly. It depends on this narrow
 * interface so unit tests can inject a fake chain and live runs use RPC.
 */
export interface ChainReader {
  chainId: number;
  getCode(address: Address): Promise<Hex | undefined>;
  getStorageAt(address: Address, slot: Hex): Promise<Hex>;
  /**
   * eth_call; resolves with return data, rejects on revert.
   * blockNumber reads state at that block — used after a receipt so a
   * lagging RPC backend cannot report pre-trade state.
   */
  call(args: { to: Address; data: Hex; from?: Address; value?: bigint; blockNumber?: bigint }): Promise<Hex>;
  /** eth_estimateGas; rejects when the call would revert. */
  estimateGas(args: { to: Address; data: Hex; from?: Address; value?: bigint }): Promise<bigint>;
  getBalance(address: Address): Promise<bigint>;
}

const KNOWN_CHAINS: Record<number, Chain> = {
  [sepolia.id]: sepolia,
  [mainnet.id]: mainnet,
  [unichainSepolia.id]: unichainSepolia,
};

export class ViemChainReader implements ChainReader {
  readonly client: PublicClient;
  constructor(
    readonly chainId: number,
    rpcUrl: string,
  ) {
    this.client = createPublicClient({
      chain: KNOWN_CHAINS[chainId],
      transport: http(rpcUrl, { retryCount: 2, timeout: 20_000 }),
    }) as PublicClient;
  }

  async getCode(address: Address): Promise<Hex | undefined> {
    return this.client.getCode({ address });
  }

  async getStorageAt(address: Address, slot: Hex): Promise<Hex> {
    const v = await this.client.getStorageAt({ address, slot });
    return (v ?? "0x0000000000000000000000000000000000000000000000000000000000000000") as Hex;
  }

  async call(args: { to: Address; data: Hex; from?: Address; value?: bigint; blockNumber?: bigint }): Promise<Hex> {
    const { data } = await this.client.call({
      to: args.to,
      data: args.data,
      account: args.from,
      value: args.value,
      blockNumber: args.blockNumber,
    });
    return data ?? "0x";
  }

  async estimateGas(args: { to: Address; data: Hex; from?: Address; value?: bigint }): Promise<bigint> {
    return this.client.estimateGas({
      to: args.to,
      data: args.data,
      account: args.from,
      value: args.value,
    });
  }

  async getBalance(address: Address): Promise<bigint> {
    return this.client.getBalance({ address });
  }
}
