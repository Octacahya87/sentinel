/**
 * Minimal ABIs matching the DEPLOYED ENSv2 contracts (verified against
 * Sourcify ABIs + live decodeSetter/simulateContract probes on 2026-12-04).
 * Note: the deployed PermissionedResolver is name-based
 * (setText(bytes dnsName, ...), initialize(Grant[], bytes[]),
 * grantSetterRoles) — this differs from the contracts-v2 main branch.
 */

export const ETH_REGISTRAR_ABI = [
  { type: "function", name: "isAvailable", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "getRegisterPrice", stateMutability: "view", inputs: [{ name: "label", type: "string" }, { name: "duration", type: "uint64" }, { name: "paymentToken", type: "address" }], outputs: [{ name: "base", type: "uint256" }, { name: "premium", type: "uint256" }] },
  { type: "function", name: "makeCommitment", stateMutability: "pure", inputs: [{ name: "label", type: "string" }, { name: "owner", type: "address" }, { name: "secret", type: "bytes32" }, { name: "subregistry", type: "address" }, { name: "resolver", type: "address" }, { name: "duration", type: "uint64" }, { name: "referrer", type: "bytes32" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "commit", stateMutability: "nonpayable", inputs: [{ name: "commitment", type: "bytes32" }], outputs: [] },
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "label", type: "string" }, { name: "owner", type: "address" }, { name: "secret", type: "bytes32" }, { name: "subregistry", type: "address" }, { name: "resolver", type: "address" }, { name: "duration", type: "uint64" }, { name: "paymentToken", type: "address" }, { name: "referrer", type: "bytes32" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "MIN_COMMITMENT_AGE", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "MIN_REGISTER_DURATION", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
] as const;

export const VERIFIABLE_FACTORY_ABI = [
  { type: "function", name: "deployProxy", stateMutability: "nonpayable", inputs: [{ name: "implementation", type: "address" }, { name: "salt", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [{ name: "proxy", type: "address" }] },
  { type: "event", name: "ProxyDeployed", inputs: [{ name: "sender", type: "address", indexed: true }, { name: "proxyAddress", type: "address", indexed: true }, { name: "salt", type: "uint256", indexed: false }, { name: "implementation", type: "address", indexed: false }] },
] as const;

const GRANT_COMPONENTS = [
  { name: "account", type: "address" },
  { name: "roleBitmap", type: "uint256" },
] as const;

export const PERMISSIONED_RESOLVER_ABI = [
  { type: "function", name: "initialize", stateMutability: "nonpayable", inputs: [{ name: "grants", type: "tuple[]", components: GRANT_COMPONENTS }, { name: "calls", type: "bytes[]" }], outputs: [] },
  { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
  { type: "function", name: "setAddress", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "coinType", type: "uint256" }, { name: "addressBytes", type: "bytes" }], outputs: [] },
  { type: "function", name: "grantSetterRoles", stateMutability: "nonpayable", inputs: [{ name: "setter", type: "bytes" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "decodeSetter", stateMutability: "pure", inputs: [{ name: "setter", type: "bytes" }], outputs: [{ name: "arg", type: "bytes" }, { name: "resource", type: "uint256" }, { name: "roleBitmap", type: "uint256" }] },
  { type: "function", name: "multicall", stateMutability: "nonpayable", inputs: [{ name: "calls", type: "bytes[]" }], outputs: [{ type: "bytes[]" }] },
] as const;

export const USER_REGISTRY_ABI = [
  { type: "function", name: "initialize", stateMutability: "nonpayable", inputs: [{ name: "grants", type: "tuple[]", components: GRANT_COMPONENTS }], outputs: [] },
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "label", type: "string" }, { name: "owner", type: "address" }, { name: "registry", type: "address" }, { name: "resolver", type: "address" }, { name: "roleBitmap", type: "uint256" }, { name: "expiry", type: "uint64" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setParent", stateMutability: "nonpayable", inputs: [{ name: "parent", type: "address" }, { name: "label", type: "string" }], outputs: [] },
] as const;

export const ERC20_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

/** Nybble-packed roles (admin = role << 128). Verified live via decodeSetter:
 * setText -> 0x10 (nybble 1), setAddress -> 0x1 (nybble 0). */
const R = (nybble: number) => 1n << BigInt(nybble * 4);
export const RESOLVER_ROLES = {
  SET_ADDR: R(0),
  SET_TEXT: R(1),
  SET_CONTENTHASH: R(2),
  SET_PUBKEY: R(3),
  SET_ABI: R(4),
  SET_INTERFACE: R(5),
  SET_NAME: R(6),
  SET_ALIAS: R(7),
  CLEAR: R(8),
  SET_DATA: R(9),
} as const;
export const RESOLVER_ADMIN_BITMAP = Object.values(RESOLVER_ROLES).reduce((acc, r) => acc | r | (r << 128n), 0n);

export const REGISTRY_ROLES = {
  REGISTRAR: R(0),
  REGISTER_RESERVED: R(1),
  SET_PARENT: R(2),
  UNREGISTER: R(3),
  RENEW: R(4),
  SET_SUBREGISTRY: R(5),
  SET_RESOLVER: R(6),
  SET_URI: R(9),
} as const;
export const REGISTRY_ADMIN_BITMAP = Object.values(REGISTRY_ROLES).reduce((acc, r) => acc | r | (r << 128n), 0n);

/** Roles granted to a name owner at registration (mirrors ETHRegistrar REGISTRATION_ROLE_BITMAP). */
export const NAME_OWNER_BITMAP =
  REGISTRY_ROLES.SET_SUBREGISTRY |
  (REGISTRY_ROLES.SET_SUBREGISTRY << 128n) |
  REGISTRY_ROLES.SET_RESOLVER |
  (REGISTRY_ROLES.SET_RESOLVER << 128n) |
  (R(7) << 128n); // ROLE_CAN_TRANSFER_ADMIN
