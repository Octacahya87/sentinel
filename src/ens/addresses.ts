/**
 * ENSv2 deployment addresses, verified against docs.ens.domains/learn/deployments
 * and ensdomains/contracts-v2 source on 2026-12-04 (Day 1).
 */
export const SEPOLIA_ENS = {
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  mockUsdc: "0x240b0316df57887dbbe58b586508b19e633a14aa",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
} as const;

export const MAINNET_ENS = {
  registry: "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e",
  nameWrapper: "0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401",
  publicResolver: "0xF29100983E058B709F3D539b0c765937B804AC15",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
  // ENSv2 mainnet (octacahya.eth v1 registration expired 2025-12-25; re-registration is via ENSv2)
  ethRegistrar: "0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81",
  ethRegistry: "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2",
  permissionedResolverImpl: "0x565b0f456a04ac9b48758190e90030623cff57c5",
  userRegistryImpl: "0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72",
  verifiableFactory: "0x77510ba162dfea3d8989e3f0928a691b345730d2",
  usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
} as const;

export const AGENT_NAME = "sentinel.octacahya.eth";
export const PARENT_NAME = "octacahya.eth";
export const LIVE_DEMO_URL = "https://octacahya87.github.io/sentinel/";

/** DNS wire-format encoding of a name (length-prefixed labels, 0x00 terminator). */
export function dnsEncode(name: string): `0x${string}` {
  const parts = name.replace(/\.$/, "").split(".").filter(Boolean);
  let hex = "0x";
  for (const part of parts) {
    const bytes = new TextEncoder().encode(part);
    hex += bytes.length.toString(16).padStart(2, "0");
    for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  }
  return `${hex}00` as `0x${string}`;
}
