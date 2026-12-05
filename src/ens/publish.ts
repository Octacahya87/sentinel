import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import type { AttestationIndexEntry } from "../attestation/attestation.js";
import { getConfig, loadEnv } from "../config.js";
import { PERMISSIONED_RESOLVER_ABI } from "./abis.js";
import { AGENT_NAME, dnsEncode } from "./addresses.js";
import { loadDeployment } from "./register.js";
import { initialRecords, RECORD_KEYS } from "./records.js";

/**
 * The agent key (EAC-delegated) publishes its own attestation hash + verdict.
 * The name owner never signs these updates — that separation is the ENSv2
 * Enhanced Access Control story judges are asked to reward.
 */
export async function publishAttestationToEns(entry: AttestationIndexEntry): Promise<{ attestationTx: Hex; verdictTx: Hex }> {
  loadEnv();
  const deployment = loadDeployment();
  if (!deployment) throw new Error("ens/deployment.json missing — run ens:register first");
  const agentPk = process.env.AGENT_PRIVATE_KEY as Hex | undefined;
  if (!agentPk) throw new Error("AGENT_PRIVATE_KEY missing in .env");
  const cfg = getConfig();
  const account = privateKeyToAccount(agentPk);
  const transport = http(cfg.sepoliaRpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const dns = dnsEncode(AGENT_NAME);

  const attestationTx = await wallet.writeContract({
    address: deployment.resolver,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "setText",
    args: [dns, RECORD_KEYS.attestation, entry.hash],
  });
  await publicClient.waitForTransactionReceipt({ hash: attestationTx });

  const verdictValue = `gate:${entry.gateDecision} scan:${entry.verdict} ${entry.token} ${entry.timestamp}`;
  const verdictTx = await wallet.writeContract({
    address: deployment.resolver,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "setText",
    args: [dns, RECORD_KEYS.verdict, verdictValue],
  });
  await publicClient.waitForTransactionReceipt({ hash: verdictTx });
  return { attestationTx, verdictTx };
}

/**
 * The name owner (build key) republishes the risk policy + capabilities
 * records when the policy version changes. Policy records are owner-held
 * by design: the EAC-delegated agent key can update attestations, never
 * the policy it is judged against.
 */
export async function publishPolicyToEns(): Promise<{ policyTx: Hex; capabilitiesTx: Hex }> {
  loadEnv();
  const deployment = loadDeployment();
  if (!deployment) throw new Error("ens/deployment.json missing — run ens:register first");
  const cfg = getConfig();
  if (!cfg.buildPrivateKey) throw new Error("BUILD_PRIVATE_KEY missing in .env");
  const account = privateKeyToAccount(cfg.buildPrivateKey);
  const transport = http(cfg.sepoliaRpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const dns = dnsEncode(AGENT_NAME);
  const records = initialRecords();

  const policyTx = await wallet.writeContract({
    address: deployment.resolver,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "setText",
    args: [dns, RECORD_KEYS.policy, records[RECORD_KEYS.policy]],
  });
  await publicClient.waitForTransactionReceipt({ hash: policyTx });

  const capabilitiesTx = await wallet.writeContract({
    address: deployment.resolver,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "setText",
    args: [dns, RECORD_KEYS.capabilities, records[RECORD_KEYS.capabilities]],
  });
  await publicClient.waitForTransactionReceipt({ hash: capabilitiesTx });
  return { policyTx, capabilitiesTx };
}
