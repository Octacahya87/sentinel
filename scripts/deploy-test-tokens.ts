import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import solc from "solc";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { getConfig, loadEnv } from "../src/config.js";

/** Compiles contracts/*.sol with solc-js and deploys the demo set to Sepolia. */
function compile(file: string): Record<string, { abi: unknown[]; bytecode: Hex }> {
  const source = readFileSync(`contracts/${file}`, "utf8");
  const input = {
    language: "Solidity",
    sources: { [file]: { content: source } },
    settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity: string; formattedMessage: string }>;
    contracts: Record<string, Record<string, { abi: unknown[]; evm: { bytecode: { object: string } } }>>;
  };
  const errors = (output.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const out: Record<string, { abi: unknown[]; bytecode: Hex }> = {};
  for (const [name, c] of Object.entries(output.contracts[file])) {
    out[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` as Hex };
  }
  return out;
}

async function main(): Promise<void> {
  loadEnv();
  const cfg = getConfig();
  if (!cfg.buildPrivateKey) throw new Error("BUILD_PRIVATE_KEY missing");
  const account = privateKeyToAccount(cfg.buildPrivateKey);
  const agentPk = process.env.AGENT_PRIVATE_KEY as Hex | undefined;
  if (!agentPk) throw new Error("AGENT_PRIVATE_KEY missing — run ens:register first (it generates the agent key)");
  const holder = privateKeyToAccount(agentPk).address;
  const transport = http(cfg.sepoliaRpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const wallet = createWalletClient({ account, chain: sepolia, transport });

  const tokens = compile("TestTokens.sol");
  const pairCompiled = compile("DemoPair.sol");
  const txs: Record<string, Hex> = {};
  const addresses: Record<string, Address> = {};

  for (const name of ["SafeToken", "MintableToken", "HoneypotToken"]) {
    const { abi, bytecode } = tokens[name];
    const hash = await wallet.deployContract({ abi: abi as never, bytecode });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    addresses[name] = receipt.contractAddress as Address;
    txs[`deploy:${name}`] = hash;
    console.log(`${name} ${addresses[name]} tx ${hash}`);
  }

  const pairHash = await wallet.deployContract({
    abi: pairCompiled.DemoPair.abi as never,
    bytecode: pairCompiled.DemoPair.bytecode,
    args: [addresses.SafeToken, "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", 1_000_000n, 1_000_000n, 1_000_000n, 9_000n],
  });
  const pairReceipt = await publicClient.waitForTransactionReceipt({ hash: pairHash });
  addresses.DemoPair = pairReceipt.contractAddress as Address;
  txs["deploy:DemoPair"] = pairHash;
  console.log(`DemoPair ${addresses.DemoPair} tx ${pairHash}`);

  // Wire the honeypot: pair sink holds HONEY, agent holder holds HONEY (non-owner seller).
  const honeyAbi = tokens.HoneypotToken.abi as never;
  const setPairTx = await wallet.writeContract({ address: addresses.HoneypotToken, abi: honeyAbi, functionName: "setPair", args: [addresses.DemoPair] });
  await publicClient.waitForTransactionReceipt({ hash: setPairTx });
  txs["honeypot:setPair"] = setPairTx;

  for (const [token, to] of [
    [addresses.HoneypotToken, addresses.DemoPair],
    [addresses.HoneypotToken, holder],
    [addresses.SafeToken, addresses.DemoPair],
    [addresses.SafeToken, holder],
    [addresses.MintableToken, addresses.DemoPair],
    [addresses.MintableToken, holder],
  ] as Array<[Address, Address]>) {
    const tx = await wallet.writeContract({ address: token, abi: honeyAbi, functionName: "transfer", args: [to, 10_000n * 10n ** 18n] });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    txs[`fund:${token.slice(0, 8)}->${to.slice(0, 8)}`] = tx;
  }

  mkdirSync("deployments", { recursive: true });
  const record = { chainId: sepolia.id, deployer: account.address, holder, addresses, txs, deployedAt: new Date().toISOString() };
  writeFileSync("deployments/test-tokens.json", JSON.stringify(record, null, 2));
  console.log("wrote deployments/test-tokens.json");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
