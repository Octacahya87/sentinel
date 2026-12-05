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

Execution day: quote → approval → permit → swap ran end-to-end on Ethereum Sepolia and Unichain Sepolia (1301). Four real swaps confirmed on-chain (Sepolia `0xaadd89bf…`, `0x7316629b…`; Unichain `0xd14b5464…`, `0x35c4cfdd…`). The API itself never failed a request all day; every friction below is about defaults and calldata shape, discovered because Sentinel verifies everything before signing.

### Friction 1 — `/check_approval` returns an unlimited ERC-20 approval
`POST /v1/check_approval` (requestId `2afd32caa660c1055e50709c19ca86c9`) returned a ready-to-send `approve(Permit2, 0xffff…ff)` transaction. For an autonomous agent that is exactly the wrong default: one compromised or buggy agent with an unlimited Permit2 allowance can be drained later. Sentinel never sends the API's approval transaction; it reads the live allowance itself and sends an exact-amount approval (verified on-chain: approve calldata amount word = `1000000000000000`, tx `0x2b27fd53…`). Suggestion: return an exact-amount approval by default, or add an `approvalAmount: "exact" | "unlimited"` request field so agent builders don't have to discover this by decoding calldata.

### Friction 2 — `/quote` permitData defaults to max-uint160 Permit2 amount
The `permitData.values.details.amount` in `/quote` responses is `1461501637330902918203684832716283019655932542975` (2^160−1) on both Sepolia (requestId `26299f710459a155680ed5af67517a17`) and Unichain Sepolia (requestId `82c8ff5a2c8b82d1d45b41023ffde28a`). Signing that as-is grants the Universal Router an effectively unlimited, long-lived Permit2 allowance for a 0.001 WETH trade. The good news: **`/swap` accepts a re-scoped permit** — Sentinel rewrites amount to the exact trade amount, expiration/sigDeadline to +1800s, and nonce to the live Permit2 nonce, signs that, and `/swap` builds the transaction normally (proven on both chains, 4 swaps). This re-scope path works but is undocumented; the docs present permitData as sign-as-returned. Suggestion: document that permitData fields may be narrowed before signing, or default the amount to the quote's input amount.

### Friction 3 — split routes hide the slippage floor in SWEEP, legs carry minOut 0
On Unichain Sepolia the route split across 3 V3 pools (20% / 5% / 75%). The `/swap` calldata is `PERMIT2_PERMIT, V3_SWAP_EXACT_IN ×3, SWEEP`: each swap leg has `amountOutMinimum = 0` and the aggregate floor lives in the trailing SWEEP command's `amountMin`. Sentinel's simulation gate initially decoded only the first swap leg, read minOut 0, and BLOCKED the trade as "no slippage floor" (attestation `0xaaaf79c8…` — a false positive by our gate, caught and fixed the same hour: the decoder now reads the tokenOut SWEEP amountMin on split routes and sums final-output legs otherwise). The calldata is valid Universal Router practice, but nothing in the API docs describes the split-route command layout, so any integrator verifying `amountOutMinimum` from calldata — which the docs' own safety guidance encourages — will trip on this. Suggestion: document the split-route calldata shape (legs at minOut 0 + SWEEP floor), or expose the effective aggregate minimum per command in the `/swap` response.

### Friction 4 — per-leg rounding can put the API minimum 1 base unit below the exact floor
At `slippageTolerance: 0.5`, quoted out `14971759`, the API's minimum was `14896899` while the exact 50bps floor is `14896900` — one base unit (10^-6 USDC) short, because each split leg's minimum is floored separately and summed. Sentinel's gate BLOCKED on that single unit (attestation `0x11fcd81b…`). The fix on our side: request quotes 1bp tighter than the policy floor (0.49%) so rounding dust has headroom, while the gate still enforces the full 50bps floor. Suggestion: compute `minimumAmount` from the aggregate output rather than summing per-leg floors, or note the rounding behavior in the quote docs — strict verifiers will otherwise see phantom floor violations.

### What worked well
- **Re-scoped permits are accepted** (Friction 2) — the single most important behavior for a safety-gated agent, and it held on both chains and across nonce increments.
- **Unichain Sepolia (1301) worked first try**: quotes, permits, and swaps all succeeded; the only Unichain-specific work was funding (canonical bridge from Sepolia landed in ~75s) and the split-route calldata shape above.
- **Error shape is clean**: the honeypot demo's quote returned `404 NoRouteFoundError` with a readable `detail` and `requestId` (`1cb0ba8fdfc533321a50ee33f488f797`) — easy to surface verbatim in the gate's BLOCK reasons.
- Quote `output.minimumAmount` matched the calldata floor exactly on single routes (Sepolia: quoted `47046043`, calldata minOut `46810812`, received exactly `47046043`), so quote→calldata→receipt reconciliation is reliable.

## Day 3 — 6 Dec 2026

Final day: ENS attestation publish + submission prep. No new Trading API
integration work and no new API friction — the quote → approval → permit →
swap path ran unchanged from Day 2. The re-scoped-permit behavior (Friction 2)
remains the load-bearing property for a safety-gated agent: `/swap` accepted
exact-amount permits on both chains throughout.

## Summary for the feedback form

- Integration successful: yes — 4 guarded swaps confirmed on-chain across Ethereum Sepolia and Unichain Sepolia (Day 2); every API request succeeded.
- Biggest blocker: none blocking; the sharpest edges are safety defaults (unlimited approval from `/check_approval`, max-uint160 permit amount in `/quote`) and undocumented split-route calldata shape (SWEEP floor, per-leg rounding). All worked around without weakening the gate.
- Docs/support rating: 4 / 5 — the quote/swap path was fast and the auto-provisioned Default key removed setup friction; permit re-scoping and the split-route calldata layout are undocumented, which cost the most integration time.
