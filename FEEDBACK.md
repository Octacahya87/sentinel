# Uniswap API feedback — Sentinel (ETHGlobal Agentic Markets)

Notes written during the build (4–6 Dec 2026), at the moment each friction occurred — not reconstructed afterwards. Submitted with the official form at developers.uniswap.org/hackathon-feedback.

## Day 1 — 4 Dec 2026

### What worked well
- Developer account setup with GitHub OAuth was fast; a "Default key" (6 RPS) was auto-provisioned during profile setup, so Day 1 started with a working key instead of a key-creation detour.
- Ethereum Sepolia (11155111) is officially supported by the Trading API, which made a fully testnet agent demo possible without mainnet funds.

### Friction
- Quote smoke test: pending API-key retrieval from the dashboard (Day 1, in progress).
- Design note from Day-1 scanner work: Sepolia USDC (Circle FiatTokenProxy) keeps its implementation outside the EIP-1967 slot; Sentinel's proxy check now also probes the `implementation()` getter. Not a Uniswap issue, but it shaped the gate's allowlist: canonical WETH/USDC scans are recorded and attested without blocking, everything else is fully gated.

## Day 2 — 5 Dec 2026

_(swap simulation + execution notes)_

## Day 3 — 6 Dec 2026

_(final integration notes)_

## Summary for the feedback form

- Integration successful: _pending Day-2 execution_
- Biggest blocker: _pending_
- Docs/support rating: _pending_
