import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { formatEther, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia, unichainSepolia } from "viem/chains";
import { buildAttestation, publishAttestation } from "./attestation/attestation.js";
import { ViemChainReader } from "./chain/reader.js";
import { getConfig } from "./config.js";
import { buildAndSimulateMirror } from "./ens/mirror.js";
import { publishAttestationToEns, publishPolicyToEns } from "./ens/publish.js";
import { loadDeployment, registerEns } from "./ens/register.js";
import { verifyEns } from "./ens/verify.js";
import { executeTrade, type ExecutionOutcome } from "./execution/execute.js";
import { createLiveWallet } from "./execution/live.js";
import { evaluateGate } from "./gate/gate.js";
import { externalKillSwitchEngaged, FileGovernorStore, SpendGovernor } from "./gate/governor.js";
import { DEFAULT_POLICY, policyHash } from "./gate/policy.js";
import { ExternalVerdictProvider, InternalScannerProvider, type TradeIntent } from "./gate/verdict.js";
import { scanToken } from "./scanner/scanner.js";
import { SEPOLIA_DEMO, UNICHAIN_SEPOLIA_DEMO, UniswapClient } from "./uniswap/client.js";

const [command, ...rest] = process.argv.slice(2);
const arg = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

async function main(): Promise<void> {
  const cfg = getConfig();
  switch (command) {
    case "scan": {
      const token = (rest[0] ?? SEPOLIA_DEMO.usdc) as Address;
      const reader = new ViemChainReader(SEPOLIA_DEMO.chainId, cfg.sepoliaRpcUrl);
      const report = await scanToken(
        { chainId: SEPOLIA_DEMO.chainId, token, pair: arg("pair") as Address | undefined },
        { reader },
      );
      console.log(JSON.stringify(report, null, 2));
      break;
    }
    case "gate-demo": {
      // Full Day-1 gate path: scan tokenOut -> decision -> attestation file -> ENS publish.
      const reader = new ViemChainReader(SEPOLIA_DEMO.chainId, cfg.sepoliaRpcUrl);
      // The agent key is the trader (non-owner), so honeypot sell simulations bite.
      const agentPk = process.env.AGENT_PRIVATE_KEY as `0x${string}` | undefined;
      const swapper = agentPk
        ? privateKeyToAccount(agentPk).address
        : cfg.buildPrivateKey
          ? privateKeyToAccount(cfg.buildPrivateKey).address
          : ("0x0000000000000000000000000000000000000000" as Address);
      const intent = {
        chainId: SEPOLIA_DEMO.chainId,
        tokenIn: SEPOLIA_DEMO.weth,
        tokenOut: (rest[0] ?? SEPOLIA_DEMO.usdc) as Address,
        amountIn: 1_000_000_000_000_000n,
        pair: arg("pair") as Address | undefined,
        swapper,
      };
      const external =
        cfg.externalVerdictEnabled && cfg.externalVerdictUrl
          ? new ExternalVerdictProvider(cfg.externalVerdictUrl)
          : undefined;
      const decision = await evaluateGate(intent, new InternalScannerProvider(reader), DEFAULT_POLICY, external);
      console.log(`gate decision: ${decision.decision}`);
      for (const r of decision.reasons) console.log(` - ${r}`);
      const entry = publishAttestation(buildAttestation(intent, decision, DEFAULT_POLICY));
      console.log(`attestation ${entry.hash} -> attestations/${entry.file}`);
      if (loadDeployment()) {
        const txs = await publishAttestationToEns(entry);
        console.log(`ENS attestation tx ${txs.attestationTx}`);
        console.log(`ENS verdict tx ${txs.verdictTx}`);
      } else {
        console.log("ENS not registered yet; attestation kept local");
      }
      break;
    }
    case "ens-register": {
      const deployment = await registerEns();
      console.log(JSON.stringify(deployment, null, 2));
      break;
    }
    case "ens-verify": {
      console.log(JSON.stringify(await verifyEns(), null, 2));
      break;
    }
    case "mirror-simulate": {
      const deployment = loadDeployment();
      const agent = deployment?.agentAddress ?? (arg("agent") as Address | undefined);
      if (!agent) throw new Error("no agent address: run ens-register first or pass --agent");
      const payload = await buildAndSimulateMirror(agent);
      console.log(JSON.stringify(payload, null, 2));
      break;
    }
    case "uniswap-smoke": {
      if (!cfg.uniswapApiKey) throw new Error("UNISWAP_API_KEY missing in .env");
      const client = new UniswapClient(cfg.uniswapApiKey);
      const swapper = cfg.buildPrivateKey
        ? privateKeyToAccount(cfg.buildPrivateKey).address
        : ("0x0000000000000000000000000000000000000000" as Address);
      const quote = await client.quote({
        tokenIn: SEPOLIA_DEMO.weth,
        tokenOut: SEPOLIA_DEMO.usdc,
        tokenInChainId: SEPOLIA_DEMO.chainId,
        tokenOutChainId: SEPOLIA_DEMO.chainId,
        amount: "1000000000000000",
        type: "EXACT_INPUT",
        swapper,
        slippageTolerance: 0.5,
      });
      console.log(`routing: ${quote.routing}`);
      console.log(`quoted output: ${quote.quote.output?.amount ?? "(see raw)"}`);
      console.log(JSON.stringify(quote, null, 2).slice(0, 2000));
      break;
    }
    case "ens-publish-policy": {
      const txs = await publishPolicyToEns();
      console.log(`policy ${DEFAULT_POLICY.version} hash ${policyHash(DEFAULT_POLICY)}`);
      console.log(`ENS policy tx ${txs.policyTx}`);
      console.log(`ENS capabilities tx ${txs.capabilitiesTx}`);
      break;
    }
    case "governor-status": {
      const governor = new SpendGovernor(DEFAULT_POLICY, new FileGovernorStore(), {
        killSwitchOverride: () => externalKillSwitchEngaged(),
      });
      console.log(
        JSON.stringify(
          {
            policyVersion: DEFAULT_POLICY.version,
            perTradeCapUsd: DEFAULT_POLICY.perTradeCapUsd,
            dailyCapUsd: DEFAULT_POLICY.dailyCapUsd,
            spentTodayUsd: governor.spentTodayUsd(),
            killSwitchEngaged: governor.killSwitchEngaged(),
            allowlistOnly: DEFAULT_POLICY.allowlistOnly,
          },
          null,
          2,
        ),
      );
      break;
    }
    case "execute-demo": {
      // Day-2 end-to-end demo: BLOCK refusal first (Sepolia honeypot),
      // then a real guarded Uniswap execution. Every outcome is attested
      // and published to ENS; evidence lands in executions/.
      if (!cfg.uniswapApiKey) throw new Error("UNISWAP_API_KEY missing in .env");
      const agentPk = process.env.AGENT_PRIVATE_KEY as Hex | undefined;
      if (!agentPk) throw new Error("AGENT_PRIVATE_KEY missing in .env");
      const agent = privateKeyToAccount(agentPk);
      const chainName = arg("chain") ?? "sepolia";
      const amountIn = parseEther(arg("amount-eth") ?? "0.001");
      const only = arg("only");
      const chain =
        chainName === "unichain-sepolia"
          ? { viem: unichainSepolia, rpc: cfg.unichainSepoliaRpcUrl, demo: UNICHAIN_SEPOLIA_DEMO, label: "Unichain Sepolia" }
          : { viem: sepolia, rpc: cfg.sepoliaRpcUrl, demo: SEPOLIA_DEMO, label: "Ethereum Sepolia" };
      const reader = new ViemChainReader(chain.demo.chainId, chain.rpc);
      const wallet = createLiveWallet(agent, chain.viem, chain.rpc);
      const governor = new SpendGovernor(DEFAULT_POLICY, new FileGovernorStore(), {
        killSwitchOverride: () => externalKillSwitchEngaged(),
      });
      const deps = {
        reader,
        uniswap: new UniswapClient(cfg.uniswapApiKey),
        wallet,
        policy: DEFAULT_POLICY,
        governor,
      };
      const evidence: Record<string, unknown> = {
        chain: chain.label,
        chainId: chain.demo.chainId,
        agent: agent.address,
        amountInWei: amountIn.toString(),
        policyHash: policyHash(DEFAULT_POLICY),
        startedAt: new Date().toISOString(),
        runs: [] as unknown[],
      };
      const runs = evidence.runs as Array<Record<string, unknown>>;
      const runOne = async (label: string, intent: TradeIntent): Promise<ExecutionOutcome> => {
        console.log(`\n=== ${label} ===`);
        const outcome = await executeTrade(intent, deps);
        console.log(`decision: ${outcome.decision.decision} (stage ${outcome.decision.stage})`);
        for (const r of outcome.decision.reasons) console.log(` - ${r}`);
        console.log(`attestation ${outcome.entry.hash} -> attestations/${outcome.entry.file}`);
        if (outcome.txHash) console.log(`swap tx ${outcome.txHash}`);
        for (const s of outcome.setupTxs) console.log(`setup tx (${s.label}) ${s.hash}`);
        const ensTxs = await publishAttestationToEns(outcome.entry);
        console.log(`ENS attestation tx ${ensTxs.attestationTx}`);
        console.log(`ENS verdict tx ${ensTxs.verdictTx}`);
        runs.push({
          label,
          decision: outcome.decision.decision,
          stage: outcome.decision.stage,
          reasons: outcome.decision.reasons,
          attestationHash: outcome.entry.hash,
          attestationFile: outcome.entry.file,
          txHash: outcome.txHash ?? null,
          setupTxs: outcome.setupTxs,
          quotedOut: outcome.quotedOut?.toString() ?? null,
          actualOut: outcome.actualOut?.toString() ?? null,
          usdValue: outcome.usdValue ?? null,
          quoteRequestId: outcome.quoteRequestId ?? null,
          routeString: outcome.routeString ?? null,
          ensAttestationTx: ensTxs.attestationTx,
          ensVerdictTx: ensTxs.verdictTx,
        });
        return outcome;
      };

      console.log(`agent ${agent.address} on ${chain.label}; balance ${formatEther(await reader.getBalance(agent.address))} ETH`);
      if (chain.demo.chainId === SEPOLIA_DEMO.chainId && only !== "pass") {
        const tokens = JSON.parse(readFileSync("deployments/test-tokens.json", "utf8")) as {
          addresses: Record<string, Address>;
        };
        await runOne("BLOCK demo — honeypot intent (WETH -> HONEY)", {
          chainId: chain.demo.chainId,
          tokenIn: chain.demo.weth,
          tokenOut: tokens.addresses.HoneypotToken,
          amountIn,
          pair: tokens.addresses.DemoPair,
          swapper: agent.address,
        });
      }
      if (only !== "block") {
        await runOne(`PASS demo — guarded execution (WETH -> USDC) on ${chain.label}`, {
          chainId: chain.demo.chainId,
          tokenIn: chain.demo.weth,
          tokenOut: chain.demo.usdc,
          amountIn,
          swapper: agent.address,
        });
      }
      evidence.finishedAt = new Date().toISOString();
      evidence.agentBalanceAfterEth = formatEther(await reader.getBalance(agent.address));
      evidence.governorSpentTodayUsd = governor.spentTodayUsd();
      mkdirSync("executions", { recursive: true });
      const evidencePath = `executions/${chain.demo.chainId}-latest.json`;
      writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
      console.log(`\nevidence -> ${evidencePath}`);
      break;
    }
    default:
      console.log(
        "usage: sentinel <scan|gate-demo|execute-demo|governor-status|ens-register|ens-verify|ens-publish-policy|mirror-simulate|uniswap-smoke> [--chain sepolia|unichain-sepolia] [--amount-eth 0.001] [--only pass|block]",
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
