import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  parseEventLogs,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { getConfig } from "../config.js";
import {
  ERC20_ABI,
  ETH_REGISTRAR_ABI,
  NAME_OWNER_BITMAP,
  PERMISSIONED_RESOLVER_ABI,
  REGISTRY_ADMIN_BITMAP,
  RESOLVER_ADMIN_BITMAP,
  USER_REGISTRY_ABI,
  VERIFIABLE_FACTORY_ABI,
} from "./abis.js";
import { AGENT_NAME, dnsEncode, PARENT_NAME, SEPOLIA_ENS } from "./addresses.js";
import { initialRecords, RECORD_KEYS } from "./records.js";

export interface EnsDeployment {
  parentName: string;
  agentName: string;
  owner: Address;
  agentAddress: Address;
  resolver: Address;
  subregistry: Address;
  txs: Record<string, Hex>;
  registeredAt: string;
}

const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const DURATION = 31_536_000n; // 1 year

function clients() {
  const cfg = getConfig();
  if (!cfg.buildPrivateKey) throw new Error("BUILD_PRIVATE_KEY missing in .env");
  const account = privateKeyToAccount(cfg.buildPrivateKey);
  const transport = http(cfg.sepoliaRpcUrl);
  return {
    cfg,
    account,
    publicClient: createPublicClient({ chain: sepolia, transport }),
    wallet: createWalletClient({ account, chain: sepolia, transport }),
  };
}

/** Separate agent keypair: holds only EAC rights to update attestation records. */
function ensureAgentKey(): { address: Address; privateKey: Hex } {
  const existing = process.env.AGENT_PRIVATE_KEY;
  if (existing && /^0x[0-9a-fA-F]{64}$/.test(existing)) {
    return { address: privateKeyToAccount(existing as Hex).address, privateKey: existing as Hex };
  }
  const pk = generatePrivateKey();
  appendFileSync(".env", `AGENT_PRIVATE_KEY=${pk}\n`);
  process.env.AGENT_PRIVATE_KEY = pk;
  return { address: privateKeyToAccount(pk).address, privateKey: pk };
}

async function deployProxy(
  wallet: ReturnType<typeof clients>["wallet"],
  publicClient: ReturnType<typeof clients>["publicClient"],
  implementation: Address,
  initData: Hex,
  saltSeed: string,
): Promise<{ proxy: Address; tx: Hex }> {
  const salt = BigInt(keccak256(toBytes(`sentinel:${saltSeed}`)));
  const { result } = await publicClient.simulateContract({
    address: SEPOLIA_ENS.verifiableFactory,
    abi: VERIFIABLE_FACTORY_ABI,
    functionName: "deployProxy",
    args: [implementation, salt, initData],
    account: wallet.account,
  });
  const tx = await wallet.writeContract({
    address: SEPOLIA_ENS.verifiableFactory,
    abi: VERIFIABLE_FACTORY_ABI,
    functionName: "deployProxy",
    args: [implementation, salt, initData],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
  const events = parseEventLogs({ abi: VERIFIABLE_FACTORY_ABI, logs: receipt.logs, eventName: "ProxyDeployed" });
  const proxy = (events[0]?.args.proxyAddress ?? result) as Address;
  return { proxy, tx };
}

/** MockUSDC mint signature is discovered from Sourcify so we never guess an ABI. */
async function mintMockUsdc(
  wallet: ReturnType<typeof clients>["wallet"],
  publicClient: ReturnType<typeof clients>["publicClient"],
  amount: bigint,
): Promise<Hex> {
  const res = await fetch(
    `https://sourcify.dev/server/v2/contract/11155111/${SEPOLIA_ENS.mockUsdc}?fields=abi`,
    { signal: AbortSignal.timeout(15_000) },
  );
  const json = (await res.json()) as { abi?: Array<{ type?: string; name?: string; inputs?: Array<{ type: string }> }> };
  const mint = (json.abi ?? []).find((e) => e.type === "function" && e.name === "mint");
  if (!mint) throw new Error("MockUSDC mint() not found in Sourcify ABI");
  const inputs = mint.inputs ?? [];
  const args = inputs.map((i) => (i.type === "address" ? wallet.account.address : amount));
  const abi = [{ type: "function", name: "mint", stateMutability: "nonpayable", inputs, outputs: [] }] as const;
  const tx = await wallet.writeContract({ address: SEPOLIA_ENS.mockUsdc, abi, functionName: "mint", args: args as never });
  await publicClient.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/**
 * Full Sepolia ENSv2 registration:
 * resolver proxy -> subregistry proxy -> MockUSDC -> commit -> register
 * octacahya.eth -> register sentinel subname -> records -> EAC delegation.
 * Idempotent-ish: re-running after success re-checks availability and stops.
 */
export async function registerEns(): Promise<EnsDeployment> {
  const { account, publicClient, wallet } = clients();
  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`build account ${account.address} balance ${balance} wei`);
  if (balance === 0n) throw new Error("build account has no Sepolia ETH — fund it first (faucet ladder)");

  const label = PARENT_NAME.split(".")[0];
  const available = await publicClient.readContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "isAvailable",
    args: [label],
  });
  if (!available) throw new Error(`${PARENT_NAME} not available on Sepolia ENSv2`);
  console.log(`${PARENT_NAME} available`);

  const agent = ensureAgentKey();
  const txs: Record<string, Hex> = {};

  const resolverInit = encodeFunctionData({
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "initialize",
    args: [[{ account: account.address, roleBitmap: RESOLVER_ADMIN_BITMAP }], []],
  });
  const resolverDeploy = await deployProxy(wallet, publicClient, SEPOLIA_ENS.permissionedResolverImpl, resolverInit, "resolver");
  txs.resolverDeploy = resolverDeploy.tx;
  console.log(`resolver ${resolverDeploy.proxy}`);

  const registryInit = encodeFunctionData({
    abi: USER_REGISTRY_ABI,
    functionName: "initialize",
    args: [[{ account: account.address, roleBitmap: REGISTRY_ADMIN_BITMAP }]],
  });
  const registryDeploy = await deployProxy(wallet, publicClient, SEPOLIA_ENS.userRegistryImpl, registryInit, "subregistry");
  txs.subregistryDeploy = registryDeploy.tx;
  console.log(`subregistry ${registryDeploy.proxy}`);

  const [base, premium] = await publicClient.readContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "getRegisterPrice",
    args: [label, DURATION, SEPOLIA_ENS.mockUsdc],
  });
  const price = base + premium;
  console.log(`register price ${price} MockUSDC base units`);
  txs.mockUsdcMint = await mintMockUsdc(wallet, publicClient, price * 2n + 1_000_000n);

  const approveTx = await wallet.writeContract({
    address: SEPOLIA_ENS.mockUsdc,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [SEPOLIA_ENS.ethRegistrar, price],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });
  txs.approve = approveTx;

  const secret = keccak256(toBytes(`sentinel-secret:${account.address}:${Date.now()}`));
  const commitment = await publicClient.readContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "makeCommitment",
    args: [label, account.address, secret, registryDeploy.proxy, resolverDeploy.proxy, DURATION, ZERO32],
  });
  const commitTx = await wallet.writeContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "commit",
    args: [commitment],
  });
  await publicClient.waitForTransactionReceipt({ hash: commitTx });
  txs.commit = commitTx;

  const minAge = await publicClient.readContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "MIN_COMMITMENT_AGE",
  });
  console.log(`waiting ${minAge}s commitment age...`);
  await new Promise((r) => setTimeout(r, (Number(minAge) + 5) * 1000));

  const registerTx = await wallet.writeContract({
    address: SEPOLIA_ENS.ethRegistrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "register",
    args: [label, account.address, secret, registryDeploy.proxy, resolverDeploy.proxy, DURATION, SEPOLIA_ENS.mockUsdc, ZERO32],
  });
  await publicClient.waitForTransactionReceipt({ hash: registerTx });
  txs.registerParent = registerTx;
  console.log(`registered ${PARENT_NAME}`);

  const setParentTx = await wallet.writeContract({
    address: registryDeploy.proxy,
    abi: USER_REGISTRY_ABI,
    functionName: "setParent",
    args: [SEPOLIA_ENS.ethRegistry, label],
  });
  await publicClient.waitForTransactionReceipt({ hash: setParentTx });
  txs.setParent = setParentTx;

  const expiry = BigInt(Math.floor(Date.now() / 1000)) + DURATION;
  const subTx = await wallet.writeContract({
    address: registryDeploy.proxy,
    abi: USER_REGISTRY_ABI,
    functionName: "register",
    args: ["sentinel", account.address, "0x0000000000000000000000000000000000000000", resolverDeploy.proxy, NAME_OWNER_BITMAP, expiry],
  });
  await publicClient.waitForTransactionReceipt({ hash: subTx });
  txs.registerSubname = subTx;
  console.log(`registered ${AGENT_NAME}`);

  const agentDns = dnsEncode(AGENT_NAME);
  const records = initialRecords();
  const calls: Hex[] = [
    encodeFunctionData({ abi: PERMISSIONED_RESOLVER_ABI, functionName: "setAddress", args: [agentDns, 60n, agent.address] }),
    ...Object.entries(records).map(([key, value]) =>
      encodeFunctionData({ abi: PERMISSIONED_RESOLVER_ABI, functionName: "setText", args: [agentDns, key, value] }),
    ),
    encodeFunctionData({
      abi: PERMISSIONED_RESOLVER_ABI,
      functionName: "setText",
      args: [dnsEncode(PARENT_NAME), RECORD_KEYS.description, records[RECORD_KEYS.description]],
    }),
  ];
  const recordsTx = await wallet.writeContract({
    address: resolverDeploy.proxy,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "multicall",
    args: [calls],
  });
  await publicClient.waitForTransactionReceipt({ hash: recordsTx });
  txs.records = recordsTx;

  // EAC: the agent key may update only its attestation + verdict records.
  // grantSetterRoles derives the resource+role from a setter-call template.
  for (const key of [RECORD_KEYS.attestation, RECORD_KEYS.verdict]) {
    const template = encodeFunctionData({
      abi: PERMISSIONED_RESOLVER_ABI,
      functionName: "setText",
      args: [agentDns, key, ""],
    });
    const tx = await wallet.writeContract({
      address: resolverDeploy.proxy,
      abi: PERMISSIONED_RESOLVER_ABI,
      functionName: "grantSetterRoles",
      args: [template, agent.address],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    txs[`eac:${key}`] = tx;
  }
  console.log(`EAC delegated attestation/verdict writes to agent ${agent.address}`);

  // The agent key needs gas to publish attestations; top it up from the build account.
  const agentBalance = await publicClient.getBalance({ address: agent.address });
  if (agentBalance < 5_000_000_000_000_000n) {
    const fundTx = await wallet.sendTransaction({ to: agent.address, value: 20_000_000_000_000_000n });
    await publicClient.waitForTransactionReceipt({ hash: fundTx });
    txs.fundAgent = fundTx;
    console.log(`funded agent with 0.02 Sepolia ETH (${fundTx})`);
  }

  const deployment: EnsDeployment = {
    parentName: PARENT_NAME,
    agentName: AGENT_NAME,
    owner: account.address,
    agentAddress: agent.address,
    resolver: resolverDeploy.proxy,
    subregistry: registryDeploy.proxy,
    txs,
    registeredAt: new Date().toISOString(),
  };
  mkdirSync("ens", { recursive: true });
  writeFileSync("ens/deployment.json", JSON.stringify(deployment, null, 2));
  return deployment;
}

export function loadDeployment(): EnsDeployment | undefined {
  if (!existsSync("ens/deployment.json")) return undefined;
  return JSON.parse(readFileSync("ens/deployment.json", "utf8")) as EnsDeployment;
}
