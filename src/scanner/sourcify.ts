import type { Address } from "viem";

export interface SourcifyResult {
  status: "full" | "partial" | "none" | "unreachable";
  abi?: Array<{ type?: string; name?: string; inputs?: Array<{ type: string }> }>;
  contractName?: string;
}

/**
 * Sourcify verified-source lookup. Returns the verified ABI when present so
 * the owner-powers check can work from real function signatures instead of
 * bytecode guessing. Network failure degrades to "unreachable", never throws.
 */
export async function fetchSourcify(chainId: number, token: Address): Promise<SourcifyResult> {
  const base = `https://sourcify.dev/server/v2/contract/${chainId}/${token}`;
  try {
    const res = await fetch(`${base}?fields=abi,compilation`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return { status: "none" };
    if (!res.ok) return { status: "unreachable" };
    const json = (await res.json()) as {
      match?: string;
      abi?: SourcifyResult["abi"];
      compilation?: { name?: string };
    };
    const status = json.match === "exact_match" ? "full" : json.match ? "partial" : "none";
    return { status, abi: json.abi, contractName: json.compilation?.name };
  } catch {
    return { status: "unreachable" };
  }
}

/** Function signatures present in a verified ABI, e.g. "mint(address,uint256)". */
export function abiSignatures(abi: SourcifyResult["abi"]): string[] {
  if (!abi) return [];
  return abi
    .filter((e) => e.type === "function" && e.name)
    .map((e) => `${e.name}(${(e.inputs ?? []).map((i) => i.type).join(",")})`);
}
