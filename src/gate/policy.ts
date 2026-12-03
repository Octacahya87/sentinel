import { keccak256, toBytes, type Address, type Hex } from "viem";

/**
 * The risk policy Sentinel publishes to ENS (com.sentinel.policy).
 * Canonical JSON -> keccak256 hash is what attestations bind to.
 */
export interface RiskPolicy {
  version: string;
  /** Check ids whose BLOCK always blocks execution. */
  blockOn: string[];
  /** Treat WARN checks as blocking (strict mode). Default false: warn-and-proceed. */
  strictWarnings: boolean;
  maxSlippageBps: number;
  perTradeCapUsd: number;
  dailyCapUsd: number;
  /**
   * Canonical assets whose scans are recorded + attested but do not block
   * (e.g. Circle USDC is an upgradeable proxy by design). Everything not
   * listed is fully gated.
   */
  allowlist: Address[];
  requireSimulation: boolean;
  externalVerdict: { enabled: boolean; provider: string; failClosed: boolean };
}

export const DEFAULT_POLICY: RiskPolicy = {
  version: "sentinel-policy/1",
  blockOn: ["contract", "proxy", "owner-powers", "honeypot"],
  strictWarnings: false,
  maxSlippageBps: 50,
  perTradeCapUsd: 100,
  dailyCapUsd: 500,
  // Sepolia canonical demo pair: WETH + Circle USDC (upgradeable proxy by design).
  allowlist: [
    "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
    "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  ],
  requireSimulation: true,
  externalVerdict: { enabled: false, provider: "naysayer-x402", failClosed: false },
};

/** Deterministic JSON: sorted keys, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function policyHash(policy: RiskPolicy): Hex {
  return keccak256(toBytes(canonicalJson(policy)));
}
