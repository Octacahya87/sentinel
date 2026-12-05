import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Minimal .env loader (no dependency): KEY=value lines, never overrides real env. */
export function loadEnv(path = resolve(process.cwd(), ".env")): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const [, key, raw] = m;
    if (process.env[key] === undefined) process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
}

export interface SentinelConfig {
  sepoliaRpcUrl: string;
  unichainSepoliaRpcUrl: string;
  mainnetRpcUrl: string;
  buildPrivateKey?: `0x${string}`;
  uniswapApiKey?: string;
  externalVerdictEnabled: boolean;
  externalVerdictUrl?: string;
}

export function getConfig(): SentinelConfig {
  loadEnv();
  const pk = process.env.BUILD_PRIVATE_KEY;
  return {
    sepoliaRpcUrl: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
    unichainSepoliaRpcUrl: process.env.UNICHAIN_SEPOLIA_RPC_URL ?? "https://sepolia.unichain.org",
    mainnetRpcUrl: process.env.MAINNET_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
    buildPrivateKey: pk && /^0x[0-9a-fA-F]{64}$/.test(pk) ? (pk as `0x${string}`) : undefined,
    uniswapApiKey: process.env.UNISWAP_API_KEY || undefined,
    externalVerdictEnabled: process.env.EXTERNAL_VERDICT_ENABLED === "true",
    externalVerdictUrl: process.env.EXTERNAL_VERDICT_URL || undefined,
  };
}

/** Well-known chains Sentinel demos against. */
export const CHAINS = {
  sepolia: { id: 11155111, name: "Ethereum Sepolia" },
  mainnet: { id: 1, name: "Ethereum" },
  unichainSepolia: { id: 1301, name: "Unichain Sepolia" },
} as const;
