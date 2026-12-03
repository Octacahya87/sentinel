import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { getConfig } from "../config.js";
import { AGENT_NAME } from "./addresses.js";
import { RECORD_KEYS } from "./records.js";

export interface EnsVerification {
  name: string;
  resolvedAddress: string | null;
  records: Record<string, string | null>;
  verifiedAt: string;
}

/** Live resolution proof via the Universal Resolver (viem ENS actions on Sepolia). */
export async function verifyEns(name = AGENT_NAME): Promise<EnsVerification> {
  const cfg = getConfig();
  const client = createPublicClient({ chain: sepolia, transport: http(cfg.sepoliaRpcUrl) });
  const resolvedAddress = await client.getEnsAddress({ name });
  const records: Record<string, string | null> = {};
  for (const key of Object.values(RECORD_KEYS)) {
    records[key] = await client.getEnsText({ name, key });
  }
  return { name, resolvedAddress, records, verifiedAt: new Date().toISOString() };
}
