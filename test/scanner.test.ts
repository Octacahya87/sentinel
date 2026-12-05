import { describe, expect, it } from "vitest";
import { scanToken } from "../src/scanner/scanner.js";
import { fullSource, HOLDER, HONEYPOT, MINTABLE, OWNER, noSource, PAIR, PROXY_TOKEN, SAFE, standardFixtures, ZERO, FakeChainReader } from "./fixtures.js";

const ctx = (token: typeof SAFE) => ({ chainId: 11155111, token, pair: PAIR, holder: HOLDER });

describe("scanner v1", () => {
  it("passes a safe token with open transfer paths", async () => {
    const report = await scanToken(ctx(SAFE), { reader: standardFixtures(), sourcify: fullSource });
    expect(report.verdict).toBe("PASS");
    expect(report.checks.find((c) => c.id === "honeypot")?.status).toBe("PASS");
    expect(report.checks.find((c) => c.id === "owner-powers")?.status).toBe("PASS");
  });

  it("blocks a mintable token with a live owner", async () => {
    const report = await scanToken(ctx(MINTABLE), { reader: standardFixtures(), sourcify: noSource });
    expect(report.verdict).toBe("BLOCK");
    const powers = report.checks.find((c) => c.id === "owner-powers");
    expect(powers?.status).toBe("BLOCK");
    expect(powers?.reason).toContain("mint");
  });

  it("blocks a honeypot: blacklist power + sell simulation reverts", async () => {
    const report = await scanToken(ctx(HONEYPOT), { reader: standardFixtures(), sourcify: noSource });
    expect(report.verdict).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "honeypot")?.status).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "owner-powers")?.status).toBe("BLOCK");
  });

  it("blocks an upgradeable proxy token", async () => {
    const report = await scanToken(ctx(PROXY_TOKEN), { reader: standardFixtures(), sourcify: fullSource });
    expect(report.verdict).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "proxy")?.status).toBe("BLOCK");
  });

  it("blocks a FiatTokenProxy-style proxy exposed only via implementation()", async () => {
    const reader = new FakeChainReader().addToken(PROXY_TOKEN, {
      signatures: ["transfer(address,uint256)", "implementation()"],
      proxyImpl: "0x00000000000000000000000000000000000000cc",
      getterOnlyProxy: true,
    });
    const report = await scanToken(ctx(PROXY_TOKEN), { reader, sourcify: fullSource });
    expect(report.checks.find((c) => c.id === "proxy")?.status).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "proxy")?.reason).toContain("implementation()");
  });

  it("downgrades mint power to WARN when ownership is renounced", async () => {
    const reader = new FakeChainReader().addToken(MINTABLE, {
      signatures: ["transfer(address,uint256)", "mint(address,uint256)", "owner()"],
      owner: ZERO,
      pairBalance: 500_000n,
      holderBalance: 10_000n,
    });
    const report = await scanToken(ctx(MINTABLE), { reader, sourcify: noSource });
    expect(report.checks.find((c) => c.id === "owner-powers")?.status).toBe("WARN");
    expect(report.verdict).toBe("PASS");
  });

  it("blocks an address with no contract code", async () => {
    const report = await scanToken(ctx("0x0000000000000000000000000000000000000099"), {
      reader: standardFixtures(),
      sourcify: noSource,
    });
    expect(report.verdict).toBe("BLOCK");
    expect(report.checks[0].id).toBe("contract");
  });

  it("reports liquidity UNKNOWN without a pair instead of guessing", async () => {
    const report = await scanToken(
      { chainId: 11155111, token: SAFE },
      { reader: standardFixtures(), sourcify: fullSource },
    );
    expect(report.checks.find((c) => c.id === "liquidity")?.status).toBe("UNKNOWN");
    expect(report.verdict).toBe("PASS");
  });

  it("credits burned LP only when the pair actually contains the token", async () => {
    const report = await scanToken(ctx(SAFE), { reader: standardFixtures(), sourcify: fullSource });
    expect(report.checks.find((c) => c.id === "liquidity")?.status).toBe("PASS");
    expect(report.checks.find((c) => c.id === "liquidity")?.reason).toContain("90.0% burned");
  });

  it("ignores liquidity evidence from a pair that does not contain the token", async () => {
    // MINTABLE scanned against SAFE's pair: the decoy pair must not credit it.
    const report = await scanToken(ctx(MINTABLE), { reader: standardFixtures(), sourcify: noSource });
    const liquidity = report.checks.find((c) => c.id === "liquidity");
    expect(liquidity?.status).toBe("WARN");
    expect(liquidity?.reason).toContain("does not contain this token");
  });

  it("blocks role-based mint power when no owner() can confirm renounced (fail-closed)", async () => {
    const reader = new FakeChainReader().addToken(MINTABLE, {
      signatures: ["transfer(address,uint256)", "mint(address,uint256)", "grantRole(bytes32,address)"],
      pairBalance: 500_000n,
      holderBalance: 10_000n,
    });
    const report = await scanToken(ctx(MINTABLE), { reader, sourcify: noSource });
    const powers = report.checks.find((c) => c.id === "owner-powers");
    expect(powers?.status).toBe("BLOCK");
    expect(powers?.reason).toContain("fail-closed");
    expect(report.verdict).toBe("BLOCK");
  });

  it("blocks a Diamond proxy via diamondCut selector", async () => {
    const reader = new FakeChainReader().addToken(PROXY_TOKEN, {
      signatures: ["transfer(address,uint256)", "diamondCut((address,uint8,bytes4[])[],address,bytes)"],
    });
    const report = await scanToken(ctx(PROXY_TOKEN), { reader, sourcify: fullSource });
    expect(report.checks.find((c) => c.id === "proxy")?.status).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "proxy")?.reason).toContain("Diamond");
  });

  it("blocks self-upgrade functions without an EIP-1967 slot", async () => {
    const reader = new FakeChainReader().addToken(PROXY_TOKEN, {
      signatures: ["transfer(address,uint256)", "upgradeToAndCall(address,bytes)"],
    });
    const report = await scanToken(ctx(PROXY_TOKEN), { reader, sourcify: fullSource });
    expect(report.checks.find((c) => c.id === "proxy")?.status).toBe("BLOCK");
    expect(report.checks.find((c) => c.id === "proxy")?.reason).toContain("Upgrade functions");
  });

  it("blocks a threshold honeypot that lets dust sells pass but blocks full-balance exits", async () => {
    const reader = new FakeChainReader()
      .addToken(HONEYPOT, {
        signatures: ["transfer(address,uint256)", "owner()"],
        owner: OWNER,
        blockSellsAbove: 100n,
        pairBalance: 500_000n,
        holderBalance: 10_000n,
      })
      .addToken(PAIR, {
        signatures: ["token0()", "token1()", "totalSupply()", "balanceOf(address)"],
        pairTokens: [HONEYPOT, SAFE],
        lpBurned: 900_000n,
      });
    const report = await scanToken(ctx(HONEYPOT), { reader, sourcify: fullSource });
    const honeypot = report.checks.find((c) => c.id === "honeypot");
    expect(honeypot?.status).toBe("BLOCK");
    expect(honeypot?.reason).toContain("full balance");
  });
});
