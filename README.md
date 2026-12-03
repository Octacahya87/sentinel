# Sentinel — a guarded onchain trading agent

> Every swap is scanned, simulated, and governed **before** execution — and the proof is published to ENS.

Sentinel is an AI trading agent built for **ETHGlobal Agentic Markets** (Uniswap Foundation + ENS tracks). Most agents go straight from intent to signature. Sentinel inserts a security gate between the Uniswap quote and the swap signature:

```
trade intent → Uniswap /quote → token scan → swap simulation → spend governor → sign + execute → ENS attestation
```

If the token is a rug or a honeypot, the trade never reaches the signature step — and the block, with structured evidence, is hashed and published to the agent's ENS name where anyone can verify it.

## Live demo

**https://octacahya87.github.io/sentinel/** — resolves `sentinel.octacahya.eth` live via the ENS Universal Resolver and reads its attestation records in your browser. No hard-coded values.

## How the gate works

1. **Quote** — the agent requests a Uniswap Trading API quote (`POST /v1/quote`).
2. **Scan** — Sentinel scans `tokenOut` before anything is signed:
   - contract existence and bytecode analysis
   - upgradeable-proxy detection (EIP-1967 implementation/admin/beacon slots, EIP-1167)
   - owner powers from the Sourcify-verified ABI (falling back to bytecode selector analysis): mint, blacklist, confiscate = **BLOCK** under a live owner; pause / fee / trading-toggle / limit setters = WARN
   - source verification status (Sourcify full/partial/none)
   - liquidity lock: LP burn share read from the pair
   - honeypot signals: `eth_call` transfer simulations (pair→dead, holder→pair sell path, holder→dead) — a reverted sell path is a **BLOCK**
   - Output is a structured `PASS`/`BLOCK` verdict with per-check evidence, never an opaque score.
3. **Simulate** — the `/swap` transaction is `eth_call`-simulated; a revert or out-of-tolerance output aborts.
4. **Govern** — a spend governor enforces per-trade and daily caps, an allowlist, and a kill switch.
5. **Execute** — only then does the agent sign and broadcast.
6. **Attest** — the scan report + gate decision are hashed (keccak256 over canonical JSON) and published to ENS text records. The full payload lives in [`attestations/`](attestations/) so anyone can recompute the hash and check it against ENS.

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

Enhanced Access Control: the agent key is delegated **only** the `com.sentinel.attestation` and `com.sentinel.verdict` text roles (`authorizeTextRoles`), so the agent updates its own attestation records without holding the name-owner key. The same records are mirrored to `octacahya.eth` on Ethereum mainnet (payload prepared + simulated in [`ens/mainnet-mirror-payload.json`](ens/mainnet-mirror-payload.json)).

## Uniswap integration

The Trading API integration lives in [`src/uniswap/client.ts`](src/uniswap/client.ts):

- `UniswapClient.quote()` — `POST https://trade-api.gateway.uniswap.org/v1/quote` with the `x-api-key` header; demo pair WETH→USDC on Ethereum Sepolia (chain 11155111).
- `UniswapClient.swap()` — `POST /v1/swap` returns the transaction to sign. **Sentinel's gate runs between `quote()` and `swap()`** — see [`src/gate/gate.ts`](src/gate/gate.ts).
- `UniswapClient.checkApproval()` — `POST /v1/check_approval`.

Friction notes from building on the API are in [FEEDBACK.md](FEEDBACK.md).

## Run it

```bash
npm install
cp .env.example .env   # add a testnet-only BUILD_PRIVATE_KEY; UNISWAP_API_KEY for the smoke test

npm test                          # scanner + gate + attestation unit tests
npm run scan -- 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238   # scan Sepolia USDC live
npm run gate-demo                 # scan → gate decision → attestation (+ ENS publish when registered)
npm run uniswap:smoke             # live /quote smoke test on Sepolia
npm run ens:register              # register sentinel.octacahya.eth (Sepolia ENSv2)
npm run ens:verify                # live resolution + record reads
npm run mirror:simulate           # build + simulate the mainnet mirror payload (no broadcast)
npm run deploy:tokens             # deploy Safe/Mintable/Honeypot demo tokens + DemoPair to Sepolia
```

Demo tokens in [`contracts/TestTokens.sol`](contracts/TestTokens.sol): `SafeToken` (fixed supply, no owner → PASS), `MintableToken` (live owner mint → BLOCK), `HoneypotToken` (blacklist + sell-block → BLOCK). [`contracts/DemoPair.sol`](contracts/DemoPair.sol) provides a V2-shaped pair with 90% LP burned for the liquidity check.

## Verification evidence

Collected from the first testnet transaction onward. Explorer: https://sepolia.etherscan.io

| What | Evidence |
|---|---|
| ENS name (Sepolia ENSv2) | `sentinel.octacahya.eth` — registration txs in [`ens/deployment.json`](ens/deployment.json) |
| ENS resolver (Permissioned Resolver proxy) | see `ens/deployment.json` |
| Subregistry (UserRegistry proxy) | see `ens/deployment.json` |
| Live resolution proof | `npm run ens:verify` + the live demo page |
| Mainnet mirror | payload + simulated gas in [`ens/mainnet-mirror-payload.json`](ens/mainnet-mirror-payload.json) |
| Demo token deployments | [`deployments/test-tokens.json`](deployments/test-tokens.json) |
| Attestations | [`attestations/index.json`](attestations/index.json) — hashes match ENS `com.sentinel.attestation` |
| Uniswap quote smoke test | Day 1 PASS: `POST /v1/quote` WETH→USDC Sepolia, `routing: CLASSIC`, requestId `eb1c15920b47ade73faaad17eb93732d` (details in FEEDBACK.md) |
| Test suite | `npm test` — 17 tests: safe PASS, mintable BLOCK, honeypot BLOCK, proxy BLOCK (EIP-1967 + `implementation()` getter), renounced-owner WARN, gate provider semantics, attestation hashing |
| Fork validation | Full ENS registration + gate flow rehearsed on a Sepolia fork (anvil) before the real run: register → resolve → EAC attestation publish → hash matches ENS record |

_(Rows fill in as Day-1 transactions land; this table is updated with real hashes, never placeholders presented as facts.)_

## Architecture

```
src/
  scanner/    token scanner v1 (checks, Sourcify, verdict aggregation)
  gate/       verdict-provider interface, gate decision, risk policy
  attestation/ structured attestation payloads + hashing + publishing
  uniswap/    Trading API client (quote / swap / approval)
  ens/        ENSv2 registration, records, EAC publish, mainnet mirror
  chain/      ChainReader interface (viem impl; fakes in tests)
contracts/    demo tokens + pair (Sepolia)
docs/         live demo (GitHub Pages) — live ENS resolution in-browser
attestations/ published attestation payloads (hash-verifiable)
test/         vitest suite with a fake chain
```

## Tracks & disclosure

ETHGlobal Agentic Markets — Uniswap Foundation ($3,000 open) + ENS ($5,000 ENSv2). Built 4–6 Dec 2026 during the event window; commits are the build log. AI assistance was used throughout development and is disclosed in the submission form. The build keypair and agent key are testnet-only keys holding no real funds; the mainnet mirror is signed by the project owner's own wallet.
