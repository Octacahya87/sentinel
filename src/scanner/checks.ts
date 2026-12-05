import { encodeFunctionData, keccak256, toBytes, type Address, type Hex } from "viem";
import type { ChainReader } from "../chain/reader.js";
import { abiSignatures, type SourcifyResult } from "./sourcify.js";
import type { CheckResult, ScanContext } from "./types.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;

/** EIP-1967 storage slots. */
export const EIP1967 = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;

/** Owner powers that can directly confiscate or inflate. Presence + live owner = BLOCK. */
const CRITICAL_POWERS: Record<string, string[]> = {
  mint: ["mint(address,uint256)", "mint(uint256)", "mint()", "mintTo(address,uint256)"],
  blacklist: [
    "blacklist(address)",
    "addToBlacklist(address)",
    "setBlacklist(address,bool)",
    "blacklistAddress(address)",
    "setBlacklisted(address,bool)",
  ],
  confiscate: ["confiscate(address)", "seize(address,uint256)", "forceTransfer(address,address,uint256)"],
};

/** Powers that are rug-relevant but also appear in legitimate tokens. Live owner = WARN. */
const ELEVATED_POWERS: Record<string, string[]> = {
  pause: ["pause()", "setPaused(bool)", "pauseTrading()", "setPause(bool)"],
  tradingToggle: [
    "enableTrading()",
    "setTradingEnabled(bool)",
    "setTrading(bool)",
    "setSwapEnabled(bool)",
    "openTrading()",
  ],
  feeControl: ["setFee(uint256)", "setTax(uint256)", "setFees(uint256,uint256)", "setBuyFee(uint256)", "setSellFee(uint256)"],
  limitControl: ["setMaxTxAmount(uint256)", "setMaxWallet(uint256)", "setMaxTransactionAmount(uint256)"],
  excludeControl: ["excludeFromFee(address,bool)", "excludeFromFees(address)", "setExcluded(address,bool)"],
};

export function selectorOf(signature: string): Hex {
  return keccak256(toBytes(signature)).slice(0, 10) as Hex;
}

function findPowers(
  groups: Record<string, string[]>,
  signatures: Set<string>,
  bytecode: string,
): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const [group, sigs] of Object.entries(groups)) {
    const hits = sigs.filter(
      (s) => signatures.has(s) || bytecode.includes(selectorOf(s).slice(2).toLowerCase()),
    );
    if (hits.length) found[group] = hits;
  }
  return found;
}

async function readOwner(reader: ChainReader, token: Address): Promise<Address | undefined> {
  try {
    const data = await reader.call({ to: token, data: selectorOf("owner()") });
    if (data.length >= 66) return `0x${data.slice(26, 66)}` as Address;
  } catch {
    /* no owner() — role-based or ownerless token */
  }
  return undefined;
}

export async function checkContractExists(reader: ChainReader, ctx: ScanContext): Promise<CheckResult> {
  const code = await reader.getCode(ctx.token);
  if (!code || code === "0x") {
    return { id: "contract", status: "BLOCK", reason: "No contract code at token address", evidence: { code: "0x" } };
  }
  return {
    id: "contract",
    status: "PASS",
    reason: "Contract code present",
    evidence: { bytecodeBytes: (code.length - 2) / 2 },
  };
}

export async function checkProxy(reader: ChainReader, ctx: ScanContext): Promise<CheckResult> {
  const [impl, admin, beacon] = await Promise.all([
    reader.getStorageAt(ctx.token, EIP1967.implementation),
    reader.getStorageAt(ctx.token, EIP1967.admin),
    reader.getStorageAt(ctx.token, EIP1967.beacon),
  ]);
  const addr = (v: Hex) => `0x${v.slice(26)}`.toLowerCase();
  const evidence = { implementation: addr(impl), admin: addr(admin), beacon: addr(beacon) };
  if (addr(impl) !== ZERO || addr(beacon) !== ZERO) {
    return {
      id: "proxy",
      status: "BLOCK",
      reason: "Upgradeable proxy (EIP-1967): token logic can be replaced after purchase",
      evidence,
    };
  }
  // Some proxies (e.g. Circle's FiatTokenProxy) keep the implementation in
  // unstructured storage outside the EIP-1967 slot but expose implementation().
  try {
    const implData = await reader.call({ to: ctx.token, data: selectorOf("implementation()") });
    if (implData.length >= 66) {
      const implAddr = `0x${implData.slice(26, 66)}`.toLowerCase();
      if (implAddr !== ZERO) {
        return {
          id: "proxy",
          status: "BLOCK",
          reason: "Upgradeable proxy (implementation() getter): token logic can be replaced after purchase",
          evidence: { ...evidence, implementationGetter: implAddr },
        };
      }
    }
  } catch {
    /* no implementation() getter — not this proxy style */
  }
  const code = ((await reader.getCode(ctx.token)) ?? "0x").toLowerCase();
  // EIP-1167 minimal proxy prefix
  if (code.startsWith("0x363d3d373d3d3d363d73")) {
    return { id: "proxy", status: "WARN", reason: "EIP-1167 minimal proxy (immutable target)", evidence };
  }
  // Diamond (EIP-2535): facets can be cut in/out after purchase. The
  // diamondCut selector in the dispatcher is the tell.
  if (code.includes(selectorOf("diamondCut((address,uint8,bytes4[])[],address,bytes)").slice(2))) {
    return {
      id: "proxy",
      status: "BLOCK",
      reason: "Diamond proxy (EIP-2535 diamondCut): token logic facets can be replaced after purchase",
      evidence: { ...evidence, diamondCut: true },
    };
  }
  // Self-upgrade functions without an EIP-1967 slot (custom UUPS-style
  // storage): the token can still replace its own logic.
  const upgradeSelectors = ["upgradeTo(address)", "upgradeToAndCall(address,bytes)"].filter((s) =>
    code.includes(selectorOf(s).slice(2)),
  );
  if (upgradeSelectors.length) {
    return {
      id: "proxy",
      status: "BLOCK",
      reason: `Upgrade functions present (${upgradeSelectors.join(", ")}): token logic can be replaced after purchase`,
      evidence: { ...evidence, upgradeSelectors },
    };
  }
  return { id: "proxy", status: "PASS", reason: "No proxy pattern detected", evidence };
}

export async function checkOwnerPowers(
  reader: ChainReader,
  ctx: ScanContext,
  sourcify: SourcifyResult,
): Promise<CheckResult> {
  const code = ((await reader.getCode(ctx.token)) ?? "0x").toLowerCase();
  const signatures = new Set(abiSignatures(sourcify.abi));
  const source = signatures.size ? "sourcify-abi" : "bytecode-selectors";
  const critical = findPowers(CRITICAL_POWERS, signatures, code);
  const elevated = findPowers(ELEVATED_POWERS, signatures, code);
  const owner = await readOwner(reader, ctx.token);
  const ownerLive = owner !== undefined && owner.toLowerCase() !== ZERO;
  const evidence = { source, owner: owner ?? null, ownerLive, critical, elevated };

  if (Object.keys(critical).length) {
    const groups = Object.keys(critical).join(", ");
    if (ownerLive) {
      return { id: "owner-powers", status: "BLOCK", reason: `Live owner holds critical powers: ${groups}`, evidence };
    }
    if (owner !== undefined) {
      return { id: "owner-powers", status: "WARN", reason: `Critical powers exist (${groups}) but ownership is renounced`, evidence };
    }
    // No owner() to confirm renounced: role-based tokens (AccessControl
    // MINTER_ROLE etc.) hide the holder exactly this way. Fail closed —
    // a mint/blacklist surface whose holder cannot be proven renounced
    // is treated as live. Canonical assets are handled by the allowlist.
    return {
      id: "owner-powers",
      status: "BLOCK",
      reason: `Critical powers detected (${groups}); no owner() to confirm renounced — fail-closed`,
      evidence,
    };
  }
  if (Object.keys(elevated).length && ownerLive) {
    return {
      id: "owner-powers",
      status: "WARN",
      reason: `Live owner holds elevated powers: ${Object.keys(elevated).join(", ")}`,
      evidence,
    };
  }
  if (Object.keys(elevated).length && owner === undefined) {
    return {
      id: "owner-powers",
      status: "WARN",
      reason: `Elevated powers detected (${Object.keys(elevated).join(", ")}); holder not confirmable via owner()`,
      evidence,
    };
  }
  return { id: "owner-powers", status: "PASS", reason: "No dangerous owner powers detected", evidence };
}

export function checkSource(sourcify: SourcifyResult): CheckResult {
  switch (sourcify.status) {
    case "full":
      return { id: "source", status: "PASS", reason: "Source fully verified on Sourcify", evidence: { contractName: sourcify.contractName ?? null } };
    case "partial":
      return { id: "source", status: "WARN", reason: "Source only partially verified on Sourcify", evidence: { contractName: sourcify.contractName ?? null } };
    case "none":
      return { id: "source", status: "WARN", reason: "No verified source on Sourcify; bytecode analysis only", evidence: {} };
    default:
      return { id: "source", status: "UNKNOWN", reason: "Sourcify unreachable during scan", evidence: {} };
  }
}

const PAIR_ABI = [
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

async function readAddress(reader: ChainReader, to: Address, data: Hex): Promise<Address | undefined> {
  try {
    const out = await reader.call({ to, data });
    return out.length >= 66 ? (`0x${out.slice(26, 66)}` as Address) : undefined;
  } catch {
    return undefined;
  }
}

async function readUint(reader: ChainReader, to: Address, data: Hex): Promise<bigint | undefined> {
  try {
    const out = await reader.call({ to, data });
    return out.length >= 66 ? BigInt(out.slice(0, 66)) : undefined;
  } catch {
    return undefined;
  }
}

export async function checkLiquidity(reader: ChainReader, ctx: ScanContext): Promise<CheckResult> {
  if (!ctx.pair) {
    return { id: "liquidity", status: "UNKNOWN", reason: "No liquidity pair supplied for this scan", evidence: {} };
  }
  const pair = ctx.pair;
  // The pair must actually contain this token. A caller-supplied pair for
  // a different token (e.g. a decoy pair with burned LP) must not credit
  // this token with locked liquidity.
  const [token0, token1] = await Promise.all([
    readAddress(reader, pair, encodeFunctionData({ abi: PAIR_ABI, functionName: "token0" })),
    readAddress(reader, pair, encodeFunctionData({ abi: PAIR_ABI, functionName: "token1" })),
  ]);
  const pairTokens = [token0, token1].filter((t): t is Address => t !== undefined);
  if (pairTokens.length && !pairTokens.some((t) => t.toLowerCase() === ctx.token.toLowerCase())) {
    return {
      id: "liquidity",
      status: "WARN",
      reason: "Supplied pair does not contain this token; liquidity evidence ignored",
      evidence: { pair, pairTokens },
    };
  }
  const [totalSupply, burned] = await Promise.all([
    readUint(reader, pair, encodeFunctionData({ abi: PAIR_ABI, functionName: "totalSupply" })),
    readUint(reader, pair, encodeFunctionData({ abi: PAIR_ABI, functionName: "balanceOf", args: [DEAD] })),
  ]);
  if (totalSupply === undefined || totalSupply === 0n) {
    return { id: "liquidity", status: "WARN", reason: "Pair has no LP supply or is unreadable", evidence: { pair } };
  }
  const burnShare = Number(((burned ?? 0n) * 10000n) / totalSupply) / 10000;
  const evidence = { pair, pairTokens, totalSupply: totalSupply.toString(), burnedLp: (burned ?? 0n).toString(), burnShare };
  if (burnShare >= 0.8) return { id: "liquidity", status: "PASS", reason: `LP ${(burnShare * 100).toFixed(1)}% burned (locked by burn)`, evidence };
  if (burnShare >= 0.5) return { id: "liquidity", status: "WARN", reason: `LP only ${(burnShare * 100).toFixed(1)}% burned; remainder can be pulled`, evidence };
  return { id: "liquidity", status: "WARN", reason: "LP not locked by burn; liquidity can be removed by holders", evidence };
}

const ERC20_TRANSFER_ABI = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

async function simulateTransfer(
  reader: ChainReader,
  token: Address,
  from: Address,
  to: Address,
  amount = 1n,
): Promise<boolean> {
  const data = encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [to, amount] });
  try {
    await reader.call({ to: token, data, from });
    return true;
  } catch {
    return false;
  }
}

/**
 * Honeypot signals via eth_call transfer simulation. A token that lets the
 * pair receive but blocks ordinary holders from transferring (or blocks
 * transfers into the pair, i.e. sells) is a honeypot until proven otherwise.
 */
export async function checkHoneypot(reader: ChainReader, ctx: ScanContext): Promise<CheckResult> {
  const simulations: Record<string, boolean | "skipped"> = {};
  let blocked = false;

  if (ctx.pair) {
    const pairBalance = await readUint(
      reader,
      ctx.token,
      encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "balanceOf", args: [ctx.pair] }),
    );
    if (pairBalance !== undefined && pairBalance > 0n) {
      simulations["pair->dead"] = await simulateTransfer(reader, ctx.token, ctx.pair, DEAD);
    } else {
      simulations["pair->dead"] = "skipped";
    }
  }
  if (ctx.holder) {
    // A zero-balance holder reverts on balance, not on a sell block — only
    // simulate when the holder actually holds the token.
    const holderBalance = await readUint(
      reader,
      ctx.token,
      encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "balanceOf", args: [ctx.holder] }),
    );
    if (holderBalance !== undefined && holderBalance > 0n) {
      if (ctx.pair) {
        simulations["holder->pair (sell)"] = await simulateTransfer(reader, ctx.token, ctx.holder, ctx.pair);
        // Threshold honeypots let dust sells pass and block real exits.
        // Simulate selling the holder's full balance too: a token that
        // only lets 1 wei out is still a honeypot.
        if (holderBalance > 1n) {
          simulations["holder->pair (sell, full balance)"] = await simulateTransfer(
            reader,
            ctx.token,
            ctx.holder,
            ctx.pair,
            holderBalance,
          );
        }
      }
      simulations["holder->dead"] = await simulateTransfer(reader, ctx.token, ctx.holder, DEAD);
    } else {
      simulations["holder->pair (sell)"] = "skipped";
      simulations["holder->dead"] = "skipped";
    }
  }

  const ran = Object.entries(simulations).filter(([, v]) => v !== "skipped");
  if (!ran.length) {
    return { id: "honeypot", status: "UNKNOWN", reason: "No funded pair/holder available for transfer simulation", evidence: { simulations } };
  }
  blocked = ran.some(([, v]) => v === false);
  if (blocked) {
    const failed = ran.filter(([, v]) => v === false).map(([k]) => k);
    return { id: "honeypot", status: "BLOCK", reason: `Transfer simulation reverted: ${failed.join(", ")} — sell/transfer path blocked`, evidence: { simulations } };
  }
  return { id: "honeypot", status: "PASS", reason: "Transfer simulations succeeded (buy/sell paths open)", evidence: { simulations } };
}
