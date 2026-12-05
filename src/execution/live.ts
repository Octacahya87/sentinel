import { createPublicClient, createWalletClient, http, type Chain, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { WalletLike } from "./execute.js";
import type { permitTypedData } from "./permit.js";

/** Live WalletLike over viem: signs Permit2 typed data, broadcasts via own RPC, waits for receipts. */
export function createLiveWallet(account: PrivateKeyAccount, chain: Chain, rpcUrl: string): WalletLike {
  const transport = http(rpcUrl, { retryCount: 2, timeout: 30_000 });
  const publicClient = createPublicClient({ chain, transport });
  const walletClient = createWalletClient({ account, chain, transport });
  return {
    address: account.address,
    async signTypedData(args: ReturnType<typeof permitTypedData>): Promise<Hex> {
      return account.signTypedData(args as never);
    },
    async sendTransaction(tx): Promise<Hex> {
      return walletClient.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ?? 0n });
    },
    async waitReceipt(hash: Hex) {
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
      return { status: receipt.status, blockNumber: receipt.blockNumber };
    },
  };
}
