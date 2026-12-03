# Uniswap API feedback — Sentinel (ETHGlobal Agentic Markets)

Notes written during the build (4–6 Dec 2026), at the moment each friction occurred — not reconstructed afterwards. Submitted with the official form at developers.uniswap.org/hackathon-feedback.

## Day 1 — 4 Dec 2026

### What worked well
- Developer account setup with GitHub OAuth was fast; a "Default key" (6 RPS) was auto-provisioned during profile setup, so Day 1 started with a working key instead of a key-creation detour.
- Ethereum Sepolia (11155111) is officially supported by the Trading API, which made a fully testnet agent demo possible without mainnet funds.

### Smoke test (Day 1, 4 Dec ~00:35 WIB)
- `POST /v1/quote` WETH→USDC on Sepolia (11155111), 0.001 WETH exact-input: **success**. `routing: CLASSIC`, quoted output `47129679` (47.129679 USDC — Sepolia pool pricing, not mainnet parity), `permitData` (Permit2) returned as documented, `requestId eb1c15920b47ade73faaad17eb93732d`. The key + endpoint work end-to-end; Day 2 builds the gate between this quote and `/swap`.

### Friction
- Dashboard session: the developer dashboard initially showed a cold "Log in or sign up" page in a fresh browser context; "Continue with GitHub" restored the session without a device-verification code. The Default key's full value was readable from the Quick start cURL example — convenient, but a dedicated "reveal key" affordance in the API keys table would be clearer than hunting through docs examples.
- Design note from Day-1 scanner work: Sepolia USDC (Circle FiatTokenProxy) keeps its implementation outside the EIP-1967 slot; Sentinel's proxy check now also probes the `implementation()` getter. Not a Uniswap issue, but it shaped the gate's allowlist: canonical WETH/USDC scans are recorded and attested without blocking, everything else is fully gated.

## Day 2 — 5 Dec 2026

_(swap simulation + execution notes)_

## Day 3 — 6 Dec 2026

_(final integration notes)_

## Summary for the feedback form

- Integration successful: _pending Day-2 execution_
- Biggest blocker: _pending_
- Docs/support rating: _pending_
