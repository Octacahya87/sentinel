import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import type { RiskPolicy } from "./policy.js";

/**
 * Spend governor — the last gate layer before signing.
 *
 * Even a perfect scanner can be fooled once; the governor bounds the loss
 * by construction:
 *  - per-trade cap: one trade can never exceed policy.perTradeCapUsd
 *  - daily cap: cumulative executed value per UTC day is capped
 *  - allowlist mode: optionally, only allowlisted tokenOut may execute
 *  - kill switch: a manual halt (policy flag, SENTINEL_KILL_SWITCH=1, or a
 *    governor/KILL file) blocks every execution immediately
 *
 * Spend is recorded only after a swap receipt confirms success — a BLOCK
 * or a reverted trade never consumes the daily budget.
 */
export interface GovernorSpend {
  timestamp: string;
  tokenOut: Address;
  usdValue: number;
  txHash?: Hex;
}

export interface GovernorStore {
  load(): GovernorSpend[];
  append(spend: GovernorSpend): void;
}

export class MemoryGovernorStore implements GovernorStore {
  private spends: GovernorSpend[] = [];
  load(): GovernorSpend[] {
    return [...this.spends];
  }
  append(spend: GovernorSpend): void {
    this.spends.push(spend);
  }
}

/** Append-only JSON ledger on disk (governor/ledger.json by default). */
export class FileGovernorStore implements GovernorStore {
  constructor(private readonly path = "governor/ledger.json") {}

  load(): GovernorSpend[] {
    if (!existsSync(this.path)) return [];
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as GovernorSpend[];
    return Array.isArray(parsed) ? parsed : [];
  }

  append(spend: GovernorSpend): void {
    const spends = this.load();
    spends.push(spend);
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(spends, null, 2));
  }
}

export interface GovernorResult {
  allowed: boolean;
  reasons: string[];
  usdValue: number;
  spentTodayUsd: number;
  remainingTodayUsd: number;
  killSwitchEngaged: boolean;
}

export interface GovernorOptions {
  /** Injectable clock for tests; defaults to real time. */
  now?: () => Date;
  /** Extra kill-switch source (env/file); OR-ed with policy.killSwitch. */
  killSwitchOverride?: () => boolean;
}

/** Manual kill switch sources outside the policy document. */
export function externalKillSwitchEngaged(
  env: NodeJS.ProcessEnv = process.env,
  killFile = "governor/KILL",
): boolean {
  if (env.SENTINEL_KILL_SWITCH === "1" || env.SENTINEL_KILL_SWITCH === "true") return true;
  return existsSync(killFile);
}

function roundUsd(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export class SpendGovernor {
  constructor(
    private readonly policy: RiskPolicy,
    private readonly store: GovernorStore,
    private readonly options: GovernorOptions = {},
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  killSwitchEngaged(): boolean {
    return this.policy.killSwitch || (this.options.killSwitchOverride?.() ?? false);
  }

  spentTodayUsd(at = this.now()): number {
    const day = utcDay(at);
    return roundUsd(
      this.store
        .load()
        .filter((s) => s.timestamp.slice(0, 10) === day)
        .reduce((sum, s) => sum + s.usdValue, 0),
    );
  }

  check(intent: { tokenOut: Address }, usdValueRaw: number): GovernorResult {
    const usdValue = roundUsd(usdValueRaw);
    const spentTodayUsd = this.spentTodayUsd();
    const remainingTodayUsd = roundUsd(Math.max(0, this.policy.dailyCapUsd - spentTodayUsd));
    const base = { usdValue, spentTodayUsd, remainingTodayUsd, killSwitchEngaged: this.killSwitchEngaged() };
    const block = (reason: string): GovernorResult => ({ ...base, allowed: false, reasons: [reason] });

    if (base.killSwitchEngaged) {
      return block("governor: kill switch engaged — all executions halted by operator");
    }
    if (!Number.isFinite(usdValue) || usdValue <= 0) {
      return block(`governor: invalid trade value ($${usdValueRaw}) — value must be a positive finite USD amount`);
    }
    if (usdValue > this.policy.perTradeCapUsd) {
      return block(
        `governor: trade value $${usdValue} exceeds per-trade cap $${this.policy.perTradeCapUsd}`,
      );
    }
    if (roundUsd(spentTodayUsd + usdValue) > this.policy.dailyCapUsd) {
      return block(
        `governor: daily cap exceeded ($${spentTodayUsd} already executed + $${usdValue} > $${this.policy.dailyCapUsd} daily cap)`,
      );
    }
    const allowlisted = this.policy.allowlist.some(
      (a) => a.toLowerCase() === intent.tokenOut.toLowerCase(),
    );
    if (this.policy.allowlistOnly && !allowlisted) {
      return block(
        `governor: tokenOut ${intent.tokenOut} is not on the allowlist (allowlist-only mode)`,
      );
    }
    return {
      ...base,
      allowed: true,
      reasons: [
        `governor: $${usdValue} within per-trade cap $${this.policy.perTradeCapUsd}`,
        `governor: daily spend $${spentTodayUsd} + $${usdValue} of $${this.policy.dailyCapUsd} cap`,
        allowlisted
          ? "governor: tokenOut on canonical allowlist"
          : "governor: tokenOut not allowlisted; execution relies on PASS scan (allowlist-only off)",
      ],
    };
  }

  /** Record a confirmed execution. Call only after a successful receipt. */
  recordSpend(spend: Omit<GovernorSpend, "timestamp"> & { timestamp?: string }): GovernorSpend {
    const entry: GovernorSpend = {
      timestamp: spend.timestamp ?? this.now().toISOString(),
      tokenOut: spend.tokenOut,
      usdValue: roundUsd(spend.usdValue),
      ...(spend.txHash ? { txHash: spend.txHash } : {}),
    };
    this.store.append(entry);
    return entry;
  }
}
