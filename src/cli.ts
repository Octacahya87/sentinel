import type { Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildAttestation, publishAttestation } from "./attestation/attestation.js";
import { ViemChainReader } from "./chain/reader.js";
import { getConfig } from "./config.js";
import { buildAndSimulateMirror } from "./ens/mirror.js";
import { publishAttestationToEns } from "./ens/publish.js";
import { loadDeployment, registerEns } from "./ens/register.js";
import { verifyEns } from "./ens/verify.js";
import { evaluateGate } from "./gate/gate.js";
import { DEFAULT_POLICY } from "./gate/policy.js";
import { ExternalVerdictProvider, InternalScannerProvider } from "./gate/verdict.js";
import { scanToken } from "./scanner/scanner.js";
import { SEPOLIA_DEMO, UniswapClient } from "./uniswap/client.js";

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
    default:
      console.log("usage: sentinel <scan|gate-demo|ens-register|ens-verify|mirror-simulate|uniswap-smoke> [token] [--pair 0x...]");
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
