import { mkdirSync, writeFileSync } from "node:fs";
import {
  createPublicClient,
  encodeFunctionData,
  http,
  keccak256,
  namehash,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import { getConfig } from "../config.js";
import {
  ETH_REGISTRAR_ABI,
  NAME_OWNER_BITMAP,
  PERMISSIONED_RESOLVER_ABI,
  REGISTRY_ADMIN_BITMAP,
  RESOLVER_ADMIN_BITMAP,
  USER_REGISTRY_ABI,
  VERIFIABLE_FACTORY_ABI,
} from "./abis.js";
import { AGENT_NAME, dnsEncode, MAINNET_ENS, PARENT_NAME } from "./addresses.js";
import { initialRecords, RECORD_KEYS } from "./records.js";

/**
 * Mainnet mirror payload for octacahya.eth — PREPARED AND SIMULATED ONLY.
 * Broadcasting requires Octa's WalletConnect signature on Day 3; this module
 * never sends a mainnet transaction.
 *
 * Day-1 finding (2026-12-04): the v1 octacahya.eth registration EXPIRED on
 * 2025-12-25 (NameWrapper token burned, owner 0x0). The name is available
 * again on the ENSv2 mainnet registrar for ~$8 USDC/year. The mirror is
 * therefore a full ENSv2 registration (resolver + subregistry + commit +
 * register + subname + records + EAC), mirroring the Sepolia flow.
 * Payment options for Day 3: Hacker Pack free-ENS perk (fee waived if the
 * online-event claim is honored) or ~8 USDC. Sepolia carries the ENSv2
 * prize requirement either way; mainnet is bonus points.
 */
export const OCTA_MAINNET = "0x9b3302dCb07aD4D0a7bD54F3c8a6724f55621217" as Address;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const DURATION = 31_536_000n;

export interface MirrorStep {
  description: string;
  to: Address;
  data: Hex;
  simulated: "ok" | "reverted" | "skipped-dependent";
  gasEstimate?: string;
  note?: string;
}

export interface MirrorPayload {
  parentName: string;
  agentName: string;
  signer: Address;
  nameState: string;
  registerPriceUsdc?: string;
  steps: MirrorStep[];
  totalGasEstimate: string;
  preparedAt: string;
}

export async function buildAndSimulateMirror(agentAddress: Address): Promise<MirrorPayload> {
  const cfg = getConfig();
  const client = createPublicClient({ chain: mainnet, transport: http(cfg.mainnetRpcUrl) });
  const label = PARENT_NAME.split(".")[0];

  const available = await client.readContract({
    address: MAINNET_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "isAvailable",
    args: [label],
  });
  let priceUsdc: string | undefined;
  if (available) {
    const [base, premium] = await client.readContract({
      address: MAINNET_ENS.ethRegistrar,
      abi: ETH_REGISTRAR_ABI,
      functionName: "getRegisterPrice",
      args: [label, DURATION, MAINNET_ENS.usdc],
    });
    priceUsdc = ((Number(base + premium)) / 1e6).toFixed(6);
  }

  const steps: MirrorStep[] = [];
  let totalGas = 0n;
  const simulate = async (step: MirrorStep): Promise<MirrorStep> => {
    try {
      const gas = await client.estimateGas({ account: OCTA_MAINNET, to: step.to, data: step.data });
      totalGas += gas;
      return { ...step, simulated: "ok", gasEstimate: gas.toString() };
    } catch (err) {
      return { ...step, simulated: "reverted", note: (err as Error).message.slice(0, 160) };
    }
  };
  const dependent = (step: MirrorStep, note: string): MirrorStep => ({ ...step, simulated: "skipped-dependent", note });

  // 1) Deploy Permissioned Resolver proxy (mainnet VerifiableFactory).
  const resolverInit = encodeFunctionData({
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "initialize",
    args: [[{ account: OCTA_MAINNET, roleBitmap: RESOLVER_ADMIN_BITMAP }], []],
  });
  const resolverSalt = BigInt(keccak256(toBytes("sentinel:mainnet-resolver")));
  steps.push(
    await simulate({
      description: "Deploy Permissioned Resolver proxy (VerifiableFactory)",
      to: MAINNET_ENS.verifiableFactory,
      data: encodeFunctionData({
        abi: VERIFIABLE_FACTORY_ABI,
        functionName: "deployProxy",
        args: [MAINNET_ENS.permissionedResolverImpl, resolverSalt, resolverInit],
      }),
      simulated: "skipped-dependent",
    }),
  );

  // 2) Deploy UserRegistry subregistry proxy.
  const registryInit = encodeFunctionData({
    abi: USER_REGISTRY_ABI,
    functionName: "initialize",
    args: [[{ account: OCTA_MAINNET, roleBitmap: REGISTRY_ADMIN_BITMAP }]],
  });
  const registrySalt = BigInt(keccak256(toBytes("sentinel:mainnet-subregistry")));
  steps.push(
    await simulate({
      description: "Deploy UserRegistry subregistry proxy (VerifiableFactory)",
      to: MAINNET_ENS.verifiableFactory,
      data: encodeFunctionData({
        abi: VERIFIABLE_FACTORY_ABI,
        functionName: "deployProxy",
        args: [MAINNET_ENS.userRegistryImpl, registrySalt, registryInit],
      }),
      simulated: "skipped-dependent",
    }),
  );

  // Resolver/subregistry addresses are CREATE2-determined at signing time;
  // commit/register payloads below use placeholders resolved on Day 3.
  const placeholderResolver = "0x0000000000000000000000000000000000000001" as Address;
  const placeholderRegistry = "0x0000000000000000000000000000000000000002" as Address;
  const secret = keccak256(toBytes("sentinel:mainnet-secret-placeholder"));

  // 3) Commit (permissionless; simulated with placeholder commitment inputs).
  const commitment = await client.readContract({
    address: MAINNET_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "makeCommitment",
    args: [label, OCTA_MAINNET, secret, placeholderRegistry, placeholderResolver, DURATION, ZERO32],
  });
  steps.push(
    await simulate({
      description: "Commit registration commitment (ETHRegistrar.commit)",
      to: MAINNET_ENS.ethRegistrar,
      data: encodeFunctionData({ abi: ETH_REGISTRAR_ABI, functionName: "commit", args: [commitment] }),
      simulated: "skipped-dependent",
      note: "commitment recomputed with real proxy addresses at signing time",
    }),
  );

  // 4) Register (needs USDC approval or perk; depends on commit aging).
  steps.push(
    dependent(
      {
        description: `Register ${PARENT_NAME} for 1 year (ETHRegistrar.register, pays ~${priceUsdc ?? "?"} USDC)`,
        to: MAINNET_ENS.ethRegistrar,
        data: encodeFunctionData({
          abi: ETH_REGISTRAR_ABI,
          functionName: "register",
          args: [label, OCTA_MAINNET, secret, placeholderRegistry, placeholderResolver, DURATION, MAINNET_ENS.usdc, ZERO32],
        }),
        simulated: "skipped-dependent",
      },
      "depends on commit age + USDC approve (or Hacker Pack perk); re-simulate at signing time",
    ),
  );

  // 5) Subname + records + EAC (depend on registration).
  const expiry = BigInt(Math.floor(Date.now() / 1000)) + DURATION;
  steps.push(
    dependent(
      {
        description: `Register ${AGENT_NAME} subname on the subregistry`,
        to: placeholderRegistry,
        data: encodeFunctionData({
          abi: USER_REGISTRY_ABI,
          functionName: "register",
          args: ["sentinel", OCTA_MAINNET, "0x0000000000000000000000000000000000000000", placeholderResolver, NAME_OWNER_BITMAP, expiry],
        }),
        simulated: "skipped-dependent",
      },
      "depends on step 4",
    ),
  );
  const records = initialRecords();
  const agentDns = dnsEncode(AGENT_NAME);
  const recordCalls: Hex[] = [
    encodeFunctionData({ abi: PERMISSIONED_RESOLVER_ABI, functionName: "setAddress", args: [agentDns, 60n, agentAddress] }),
    ...Object.entries(records).map(([key, value]) =>
      encodeFunctionData({ abi: PERMISSIONED_RESOLVER_ABI, functionName: "setText", args: [agentDns, key, value] }),
    ),
  ];
  steps.push(
    dependent(
      {
        description: `Set addr + ${Object.keys(records).length} text records on ${AGENT_NAME} (resolver multicall)`,
        to: placeholderResolver,
        data: encodeFunctionData({ abi: PERMISSIONED_RESOLVER_ABI, functionName: "multicall", args: [recordCalls] }),
        simulated: "skipped-dependent",
      },
      "depends on step 5; attestation/verdict records follow the same EAC delegation as Sepolia",
    ),
  );
  steps.push(
    dependent(
      {
        description: `EAC: delegate ${RECORD_KEYS.attestation} + ${RECORD_KEYS.verdict} writes to agent ${agentAddress}`,
        to: placeholderResolver,
        data: encodeFunctionData({
          abi: PERMISSIONED_RESOLVER_ABI,
          functionName: "grantSetterRoles",
          args: [
            encodeFunctionData({
              abi: PERMISSIONED_RESOLVER_ABI,
              functionName: "setText",
              args: [agentDns, RECORD_KEYS.attestation, ""],
            }),
            agentAddress,
          ],
        }),
        simulated: "skipped-dependent",
      },
      "one call per key (attestation, verdict); depends on step 6",
    ),
  );

  const payload: MirrorPayload = {
    parentName: PARENT_NAME,
    agentName: AGENT_NAME,
    signer: OCTA_MAINNET,
    nameState: available
      ? "v1 registration expired 2025-12-25; name AVAILABLE on ENSv2 mainnet registrar"
      : "name not available on ENSv2 mainnet registrar",
    registerPriceUsdc: priceUsdc,
    steps,
    totalGasEstimate: totalGas.toString(),
    preparedAt: new Date().toISOString(),
  };
  mkdirSync("ens", { recursive: true });
  writeFileSync("ens/mainnet-mirror-payload.json", JSON.stringify(payload, null, 2));
  return payload;
}
