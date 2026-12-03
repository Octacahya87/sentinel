import { canonicalJson, DEFAULT_POLICY, policyHash } from "../gate/policy.js";
import { LIVE_DEMO_URL } from "./addresses.js";

/** Text-record schema for sentinel.octacahya.eth (see ens-live-demo-spec). */
export const RECORD_KEYS = {
  description: "description",
  url: "url",
  policy: "com.sentinel.policy",
  attestation: "com.sentinel.attestation",
  verdict: "com.sentinel.verdict",
  capabilities: "com.sentinel.capabilities",
  payment: "com.sentinel.payment",
} as const;

export function initialRecords(): Record<string, string> {
  return {
    [RECORD_KEYS.description]:
      "Sentinel — guarded onchain trading agent: every swap is scanned, simulated, and governed before execution.",
    [RECORD_KEYS.url]: LIVE_DEMO_URL,
    [RECORD_KEYS.policy]: canonicalJson(DEFAULT_POLICY),
    [RECORD_KEYS.capabilities]: canonicalJson({
      agent: "sentinel",
      version: "0.1.0",
      capabilities: ["token-scan", "swap-simulation", "spend-governor", "ens-attestation"],
      repo: "https://github.com/Octacahya87/sentinel",
      policyHash: policyHash(DEFAULT_POLICY),
    }),
    [RECORD_KEYS.payment]: canonicalJson({ asset: "USDC", chain: "sepolia", chainId: 11155111 }),
  };
}
