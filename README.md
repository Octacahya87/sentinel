# Sentinel — a guarded onchain trading agent

> Every swap is scanned, simulated, and governed **before** execution — and the proof is published to ENS.

Sentinel is an AI trading agent built for **ETHGlobal Agentic Markets** (Uniswap Foundation + ENS tracks). Most agents go straight from intent to signature. Sentinel inserts a security gate between the Uniswap quote and the swap signature:

```
trade intent → Uniswap /quote → token scan → swap simulation → spend governor → sign + execute → ENS attestation
```

![Sentinel gate flow](docs/architecture.svg)

If the token is a rug or a honeypot, the trade never reaches the signature step — and the block, with structured evidence, is hashed and published to the agent's ENS name where anyone can verify it.

## Live demo

**https://octacahya87.github.io/sentinel/** — resolves `sentinel.octacahya.eth` live via the ENS Universal Resolver and reads its attestation records in your browser. No hard-coded values.

**Demo video:** https://octacahya87.github.io/sentinel/sentinel-demo.mp4 — the guarded execution, the refused unlimited approval, the honeypot BLOCK, and the ENS audit trail, with real transaction hashes.

## How the gate works

1. **Quote** — the agent requests a Uniswap Trading API quote (`POST /v1/quote`).
2. **Scan** — Sentinel scans `tokenOut` before anything is signed:
   - contract existence and bytecode analysis
   - upgradeable-proxy detection (EIP-1967 implementation/admin/beacon slots, `implementation()` getter, EIP-1167, Diamond `diamondCut`, self-upgrade functions)
   - owner powers from the Sourcify-verified ABI (falling back to bytecode selector analysis): mint, blacklist, confiscate = **BLOCK** under a live owner — and **BLOCK** fail-closed when no `owner()` can confirm the power is renounced (role-based mint hides exactly this way); pause / fee / trading-toggle / limit setters = WARN
   - source verification status (Sourcify full/partial/none)
   - liquidity lock: LP burn share read from the pair, credited only when the pair actually contains this token (decoy pairs are ignored)
   - honeypot signals: `eth_call` transfer simulations (pair→dead, holder→pair sell path at 1 wei **and** at the holder's full balance, holder→dead) — a reverted sell path is a **BLOCK**, including threshold honeypots that let dust sells pass
   - Output is a structured `PASS`/`BLOCK` verdict with per-check evidence, never an opaque score.
3. **Simulate** — the exact `/swap` transaction is verified before signing ([`src/gate/simulate.ts`](src/gate/simulate.ts)): the target must be a known Universal Router 2.1.2 for the chain; `amountOutMinimum` decoded from the router calldata must be non-zero and at or above the policy slippage floor (`quotedOut × (1 − maxSlippageBps/10000)` — a `minOut = 0` swap is sandwich bait and always blocks); the transaction is `eth_call`-simulated from the swapper and gas-estimated — a revert blocks with its reason.
4. **Govern** — a spend governor ([`src/gate/governor.ts`](src/gate/governor.ts)) bounds the loss even if a scan is fooled: per-trade cap ($100), daily cap ($500 per UTC day, recorded only after a successful receipt), canonical allowlist (+ optional allowlist-only mode), and a manual kill switch (policy flag, `SENTINEL_KILL_SWITCH=1`, or a `governor/KILL` file).
5. **Execute** — only then does the agent sign and broadcast ([`src/execution/execute.ts`](src/execution/execute.ts)). Two live-API defaults are never signed as-is: `/check_approval` returns an unlimited ERC20 approval and `/quote` returns a Permit2 payload with `amount = 2^160−1` — Sentinel sends an exact-amount approval itself and re-scopes the Permit2 payload to this trade (exact `amountIn`, 30-minute expiry, live nonce) after verifying token + spender ([`src/execution/permit.ts`](src/execution/permit.ts)). Execution is verified by receipt **and** tokenOut balance delta.
6. **Attest** — the scan report + gate decision (v2: deciding layer, simulation + governor results, and the real tx hash for executed trades) are hashed (keccak256 over canonical JSON) and published to ENS text records. The full payload lives in [`attestations/`](attestations/) so anyone can recompute the hash and check it against ENS.

### Verdict providers

The gate is built around a `VerdictProvider` interface ([`src/gate/verdict.ts`](src/gate/verdict.ts)). Provider #1 is Sentinel's internal scanner. An external signed-verdict oracle (x402) can slot in as provider #2 without rework: its `DENIED` blocks, its `UNAVAILABLE` never grants or blocks by itself — the internal verdict still decides. The solo path never depends on the external provider (feature-flagged in the policy).

### ENS identity (ENSv2)

The agent's identity is **`sentinel.octacahya.eth`** on Sepolia ENSv2, registered through the ENSv2 `ETHRegistrar` with a per-account Permissioned Resolver and a UserRegistry subregistry:

| Record | Contents |
|---|---|
| `description` | What Sentinel is |
| `url` | Live demo URL |
| `com.sentinel.policy` | The agent's risk policy (canonical JSON; its hash is bound into every attestation) |
| `com.sentinel.attestation` | keccak256 hash of the latest attestation payload |
| `com.sentinel.verdict` | Latest verdict, token, timestamp |
| `com.sentinel.capabilities` | Agent capabilities + repo |
| `com.sentinel.payment` | Preferred payment asset/chain (USDC on Sepolia) |

Enhanced Access Control: the agent key is delegated **only** the `com.sentinel.attestation` and `com.sentinel.verdict` text roles (`authorizeTextRoles`), so the agent updates its own attestation records without holding the name-owner key. The Sepolia name is the canonical identity for this submission; a mainnet mirror to `octacahya.eth` was evaluated (payload prepared + simulated in [`ens/mainnet-mirror-payload.json`](ens/mainnet-mirror-payload.json)) and intentionally skipped by the owner's decision, since the Sepolia ENSv2 name is registered and resolving.

## Uniswap integration

The Trading API integration lives in [`src/uniswap/client.ts`](src/uniswap/client.ts). File/line pointers for verification:

| Integration point | Location |
|---|---|
| `POST /v1/quote` (CLASSIC routing, `x-api-key`) | [`src/uniswap/client.ts:95`](src/uniswap/client.ts#L95) |
| `POST /v1/swap` (transaction to sign) | [`src/uniswap/client.ts:99`](src/uniswap/client.ts#L99) |
| `POST /v1/check_approval` | [`src/uniswap/client.ts:106`](src/uniswap/client.ts#L106) |
| Gate decision (scan verdict providers) | [`src/gate/gate.ts:30`](src/gate/gate.ts#L30) |
| Token scanner | [`src/scanner/scanner.ts:16`](src/scanner/scanner.ts#L16) |
| Simulation gate (router allowlist, minOut decode, eth_call) | [`src/gate/simulate.ts:347`](src/gate/simulate.ts#L347), [`decodeSwapMinOut` at :261](src/gate/simulate.ts#L261) |
| Spend governor | [`src/gate/governor.ts:93`](src/gate/governor.ts#L93) |
| Permit2 verification + re-scope | [`src/execution/permit.ts:81`](src/execution/permit.ts#L81) |
| End-to-end execution orchestration | [`src/execution/execute.ts:146`](src/execution/execute.ts#L146) |
| ENS attestation publish (EAC agent key) | [`src/ens/publish.ts:16`](src/ens/publish.ts#L16) |

Demo pairs: WETH→USDC on Ethereum Sepolia (11155111) and Unichain Sepolia (1301). **Sentinel's gate runs between `quote()` and the swap signature** — scan, simulation, and governor all pass before `signTypedData` is ever called. Friction notes from building on the API are in [FEEDBACK.md](FEEDBACK.md).

## Run it

```bash
npm install
cp .env.example .env   # add a testnet-only BUILD_PRIVATE_KEY; UNISWAP_API_KEY for the smoke test

npm test                          # 63 tests: scanner, gate, simulation, governor, execution, attestation
npm run scan -- 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238   # scan Sepolia USDC live
npm run gate-demo                 # scan → gate decision → attestation (+ ENS publish when registered)
npm run execute:demo              # Day-2 demo: honeypot BLOCK, then real guarded WETH→USDC swap + ENS attestations
npm run execute:demo -- --chain unichain-sepolia   # same guarded execution on Unichain Sepolia (1301)
npm run governor:status           # caps, today's spend, kill-switch state
npm run uniswap:smoke             # live /quote smoke test on Sepolia
npm run ens:register              # register sentinel.octacahya.eth (Sepolia ENSv2)
npm run ens:verify                # live resolution + record reads
npm run ens:publish-policy        # owner republishes policy v2 + capabilities records
npm run mirror:simulate           # build + simulate the mainnet mirror payload (no broadcast)
npm run deploy:tokens             # deploy Safe/Mintable/Honeypot demo tokens + DemoPair to Sepolia
```

Demo tokens in [`contracts/TestTokens.sol`](contracts/TestTokens.sol): `SafeToken` (fixed supply, no owner → PASS), `MintableToken` (live owner mint → BLOCK), `HoneypotToken` (blacklist + sell-block → BLOCK). [`contracts/DemoPair.sol`](contracts/DemoPair.sol) provides a V2-shaped pair with 90% LP burned for the liquidity check.

## Verification evidence

Collected from the first testnet transaction onward. Explorer: https://sepolia.etherscan.io

| What | Evidence |
|---|---|
| ENS name (Sepolia ENSv2) | `sentinel.octacahya.eth` registered 4 Dec 2026 — register tx [`0x5fe37e33…`](https://sepolia.etherscan.io/tx/0x5fe37e33c248eb9a850bd5ef6f0c133d696a14e6d3c964daca32be2755c1f76e), subname tx [`0xdfdb250e…`](https://sepolia.etherscan.io/tx/0xdfdb250e5ecc35deda12fb64b9509e95a35bf16d5d6fc3873b77c1e04de240a6); full tx list in [`ens/deployment.json`](ens/deployment.json) |
| ENS resolver (Permissioned Resolver proxy) | `0xddBF471886a8E7851df68CDDf7E6266172154B7b` (deploy tx `0x685d4e60…`) |
| Subregistry (UserRegistry proxy) | `0xC879f0F6D7f027C1055c44b2D613442b953E0664` (deploy tx `0xeda4b356…`) |
| Agent key (EAC-delegated) | `0x4DCe24FD8ddb9D312B98e8a63A944976d61D9fA0` — holds only `com.sentinel.attestation` + `com.sentinel.verdict` setter roles (grant txs `0x6f0812fa…`, `0xe75f2940…`) |
| Live resolution proof | `npm run ens:verify` → `sentinel.octacahya.eth` resolves to the agent key; policy/capabilities/payment records readable via Universal Resolver; same reads render on the live demo page |
| Latest attestation (ENS ↔ repo) | ENS `com.sentinel.attestation` = `0x3667a2f3c0db3f7d6b283b8e45f00c26f113059b7fd2117141c94261fe9f1ee7` (publish tx [`0x9c79c073…`](https://sepolia.etherscan.io/tx/0x9c79c0738dbaa1679d7360a169a49de7ebe0b22670eeae71fabc105e3160658d)); recompute it from [`attestations/0x3667a2f3….json`](attestations/0x3667a2f3c0db3f7d6b283b8e45f00c26f113059b7fd2117141c94261fe9f1ee7.json) |
| Gate decisions (Day 1) | SAFE → EXECUTE/PASS · MINT → BLOCK (live-owner mint) · HONEY → BLOCK (blacklist + sell simulation reverted) · USDC → EXECUTE via canonical allowlist with scan recorded — all in [`attestations/index.json`](attestations/index.json) |
| **Guarded swap executed — Sepolia** | 5 Dec 2026: WETH→USDC 0.001 → **47.046043 USDC received (= quoted)**, swap tx [`0xaadd89bf…`](https://sepolia.etherscan.io/tx/0xaadd89bfec32feafb0d00079e64e9f8931bf3b79fe3d4054fb891afb1e89598c) (block 12272854, gasUsed 365164, to Universal Router `0x7E4f…43f3`); exact-amount Permit2 approval tx [`0x2b27fd53…`](https://sepolia.etherscan.io/tx/0x2b27fd53c1b5a7c5b83c7bc9298fe3f496473b00a955fb9212ba22286d355392) (amount word `1000000000000000`, not max); attestation `0x5fefef63…` (ENS publish [`0x7007cca7…`](https://sepolia.etherscan.io/tx/0x7007cca749518bea9ef69da0c81de5e12d89a466842236afebaaabe4a5b5d468)). Second execution under policy v3: 0.0005 WETH → 23.521236 USDC, swap tx [`0x7316629b…`](https://sepolia.etherscan.io/tx/0x7316629be521c0ce516bb4f4db0379c20fd4818abf9cdd6be63db24b602c7964), attestation `0x3667a2f3…` (current ENS latest). Full runs in [`executions/11155111-latest.json`](executions/11155111-latest.json) |
| **Honeypot refused — Sepolia** | 5 Dec 2026: WETH→HONEY intent BLOCKED at scan (blacklist + sell simulation reverted at 1 wei **and** full balance) — nothing signed, nothing broadcast; Uniswap also returned `NoRouteFoundError`. Attestation `0x84b296dc…`, ENS publish [`0xdf17aedf…`](https://sepolia.etherscan.io/tx/0xdf17aedf69d4ee06d2d82f25bb5c83f1e8d261e3569d39511a672ee322b1d2c3) |
| **Guarded swap executed — Unichain Sepolia (1301)** | 5 Dec 2026: agent funded via canonical bridge (deposit tx [`0x4b623266…`](https://sepolia.etherscan.io/tx/0x4b623266f296365163fb9c3a045098f958b3e5437095381ca6720760e41d768f), 0.008 ETH credited in ~75s). WETH→USDC 0.001 → **29.966902 USDC** across a 3-pool split route (SWEEP floor `29817067`), swap tx [`0xd14b5464…`](https://sepolia.uniscan.xyz/tx/0xd14b5464caabb6265937fce622ff05edaa5087bba5ed6021db3cafd92c4a0139); second execution 0.0005 → 14.971759 USDC, swap tx [`0x35c4cfdd…`](https://sepolia.uniscan.xyz/tx/0x35c4cfddf096bff533045b93d88fc8a2d6212864363b665c1f53606a707fa655), attestation `0x1808985b…`. Runs in [`executions/1301-latest.json`](executions/1301-latest.json) |
| Gate catches during Day-2 live runs (append-only history) | (1) First Unichain attempt BLOCKED at scan: Unichain USDC not yet on the canonical allowlist → policy v3 adds per-chain canonical assets (attestation `0x8ef1bea8…`). (2) Split-route SWEEP floor initially misread as minOut 0 → decoder fixed same hour (attestation `0xaaaf79c8…`). (3) API per-leg rounding put its minimum 1 base unit below the exact 50bps floor → gate BLOCKED; quotes now requested 1bp tighter (attestation `0x11fcd81b…`). (4) First Unichain execution's attestation understated `actualOut` (0) from a lagging RPC balance read; explorer + receipt-block reads prove 29.966902 delivered — executor now reads balances at the receipt block with retries, and the rerun attestation `0x1808985b…` records the correct delta. All four remain in [`attestations/index.json`](attestations/index.json); nothing was rewritten. |
| Policy on ENS | `sentinel-policy/3` (hash `0x6ed1e178ebb754121031b199d0f85e643477d316886a47efe0237e60879b49b1`) — policy publish tx [`0x71902112…`](https://sepolia.etherscan.io/tx/0x719021129fad580b188f29f717d412ba4d5aa2c0ec57b4c45780c7ce7a53ec2b), capabilities tx [`0xecc1c6f3…`](https://sepolia.etherscan.io/tx/0xecc1c6f3b6a2d958f9cab9b8434c870d96f4beb797db25ffdbf9d7b007502899); v2 publish txs `0xf79fa227…` / `0xaeacf3b2…` |
| Spend governor ledger | [`governor/ledger.json`](governor/ledger.json) — Day-2 executions recorded $115.50594 of the $500 daily cap (4 swaps, each ≤ $100 per-trade cap); `npm run governor:status` replays it |
| Mainnet mirror | Finding: v1 `octacahya.eth` expired 2025-12-25; name available on ENSv2 mainnet registrar at 8.000021 USDC/yr. Full re-registration payload + simulation (deploy proxies + commit gas-verified) in [`ens/mainnet-mirror-payload.json`](ens/mainnet-mirror-payload.json). Owner decision (4 Dec): skip the mainnet mirror — Sepolia ENSv2 carries the identity; mainnet was bonus-only. Payload stays in-repo as the prepared path if that changes. |
| Demo token deployments | Safe `0x3d8aa406…`, Mintable `0xc353cd1c…`, Honeypot `0x1f8c738e…`, DemoPair `0x726bd949…` — txs in [`deployments/test-tokens.json`](deployments/test-tokens.json) |
| Sepolia funding | Google Cloud faucet 0.05 ETH to the build account, tx [`0x85054e93…`](https://sepolia.etherscan.io/tx/0x85054e933edd5839b6bb09ff7c5751743bd14ed2cf2cd018ca0fdade7136fd06) |
| Uniswap quote smoke test | Day 1 PASS: `POST /v1/quote` WETH→USDC Sepolia, `routing: CLASSIC`, requestId `eb1c15920b47ade73faaad17eb93732d` (details in FEEDBACK.md) |
| Test suite | `npm test` — 63 tests: scanner (safe/mintable/honeypot/proxy incl. Diamond + `implementation()` getter, role-mint fail-closed, threshold-honeypot full-balance sell, pair-token liquidity), gate provider semantics + intent/chain guards, simulation gate (router allowlist, minOut floor boundaries, split-route SWEEP floor, revert + over-scoped-permit blocks), governor (cap boundaries, daily reset, kill switch, allowlist modes), end-to-end execution on a fake chain (exact approval, Permit2 re-scope, 1bp-tighter quote tolerance, lagging-balance retry, BLOCK paths never broadcast), attestation v2 hashing |
| Fork validation | Full ENS registration + gate flow rehearsed on a Sepolia fork (anvil) before the real run: register → resolve → EAC attestation publish → hash matches ENS record |

## Architecture

```
src/
  scanner/    token scanner (checks, Sourcify, verdict aggregation)
  gate/       verdict-provider interface, gate decision, risk policy,
              simulation gate, spend governor
  execution/  end-to-end guarded execution, Permit2 re-scope, live wallet
  attestation/ structured attestation payloads (v2) + hashing + publishing
  uniswap/    Trading API client (quote / swap / approval)
  ens/        ENSv2 registration, records, EAC publish, mainnet mirror
  chain/      ChainReader interface (viem impl; fakes in tests)
contracts/    demo tokens + pair (Sepolia)
docs/         live demo (GitHub Pages) — live ENS resolution in-browser,
              gate-flow diagram (architecture.svg)
attestations/ published attestation payloads (hash-verifiable)
executions/   Day-2 execution evidence (tx hashes, ENS publish txs)
governor/     append-only spend ledger (ledger.json)
test/         vitest suite with a fake chain (63 tests)
```

## Tracks & disclosure

ETHGlobal Agentic Markets — Uniswap Foundation ($3,000 open) + ENS ($5,000 ENSv2). Built 4–6 Dec 2026 during the event window; commits are the build log. AI assistance was used throughout development and is disclosed in the submission form. The build keypair and agent key are testnet-only keys holding no real funds; no mainnet transaction was made (the evaluated mainnet ENS mirror was skipped by owner decision — Sepolia ENSv2 carries the identity).
