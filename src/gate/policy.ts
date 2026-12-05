import { keccak256, toBytes, type Address, type Hex } from "viem";

/**
 * The risk policy Sentinel publishes to ENS (com.sentinel.policy).
 * Canonical JSON -> keccak256 hash is what attestations bind to.
 * Policy v2 (Day 2): adds the spend-governor switches (allowlist-only mode,
 * manual kill switch) so the policy published on ENS fully describes the
 * gate that actually runs — scan, simulation, and governor.
 */
export interface RiskPolicy {
  version: string;
  /** Check ids whose BLOCK always blocks execution. */
  blockOn: string[];
  /** Treat WARN checks as blocking (strict mode). Default false: warn-and-proceed. */
  strictWarnings: boolean;
  /** Maximum tolerated slippage in basis points; enforced on the swap calldata's amountOutMinimum. */
  maxSlippageBps: number;
  /** Governor: maximum USD value of a single trade. */
  perTradeCapUsd: number;
  /** Governor: maximum cumulative USD value executed per UTC day. */
  dailyCapUsd: number;
  /**
   * Canonical assets whose scans are recorded + attested but do not block
   * (e.g. Circle USDC is an upgradeable proxy by design). Everything not
   * listed is fully gated.
   */
  allowlist: Address[];
  /**
   * Governor allowlist mode. false (default): any token that passes the
   * scan may execute; allowlisted tokens are the canonical fast path.
   * true: only allowlisted tokenOut may execute, even with a PASS scan.
   */
  allowlistOnly: boolean;
  /** Governor manual kill switch: true halts every execution immediately. */
  killSwitch: boolean;
  requireSimulation: boolean;
  externalVerdict: { enabled: boolean; provider: string; failClosed: boolean };
}

export const DEFAULT_POLICY: RiskPolicy = {
  version: "sentinel-policy/3",
  blockOn: ["contract", "proxy", "owner-powers", "honeypot"],
  strictWarnings: false,
  maxSlippageBps: 50,
  perTradeCapUsd: 100,
  dailyCapUsd: 500,
  // Canonical demo assets per chain: WETH + Circle USDC (upgradeable proxy
  // by design). v3 adds the Unichain Sepolia pair after the gate correctly
  // BLOCKED an Unichain USDC trade whose token was not yet allowlisted.
  allowlist: [
    "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", // WETH, Ethereum Sepolia
    "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", // USDC, Ethereum Sepolia
    "0x4200000000000000000000000000000000000006", // WETH9, Unichain Sepolia
    "0x31d0220469e10c4E71834a79b1f276d740d3768F", // USDC, Unichain Sepolia
  ],
  allowlistOnly: false,
  killSwitch: false,
  requireSimulation: true,
  externalVerdict: { enabled: false, provider: "external-x402", failClosed: false },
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
