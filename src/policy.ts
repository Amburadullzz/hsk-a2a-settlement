/**
 * The spend policy an autonomous payer is bound by.
 *
 * This is the part that makes an agent paying on its own acceptable: the agent may choose to pay,
 * but it cannot exceed a per-transfer cap, a rolling daily cap, the payees it was pointed at, or
 * the assets it was funded in. Every refusal names the rule it broke, so a log line is enough to
 * explain why money did not move.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { PaymentTerms } from "./hsp/types.js";

export interface SpendPolicyConfig {
  perTransferMaxMinor: string;
  dailyMaxMinor: string;
  allowedPayees: string[];
  allowedAssets: string[];
  /** Refuse terms that expire sooner than this, so a slow settlement cannot land after expiry. */
  minimumValiditySeconds: number;
}

export type PolicyDecision =
  | { allow: true }
  | { allow: false; rule: string; reason: string };

interface LedgerEntry {
  termsId: string;
  amountMinor: string;
  payee: string;
  at: number;
  txHash?: string;
}

interface Ledger {
  entries: LedgerEntry[];
}

const DAY_SECONDS = 86_400;

export class SpendPolicy {
  private ledger: Ledger;

  constructor(
    private readonly config: SpendPolicyConfig,
    private readonly ledgerPath: string,
  ) {
    this.ledger = this.load();
  }

  private load(): Ledger {
    if (!existsSync(this.ledgerPath)) return { entries: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.ledgerPath, "utf8")) as Ledger;
      return Array.isArray(parsed.entries) ? parsed : { entries: [] };
    } catch {
      return { entries: [] };
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    writeFileSync(this.ledgerPath, JSON.stringify(this.ledger, null, 2));
  }

  /** Amount already committed in the trailing 24 hours, in minor units. */
  spentInLastDay(now = Math.floor(Date.now() / 1000)): bigint {
    return this.ledger.entries
      .filter((entry) => now - entry.at < DAY_SECONDS)
      .reduce((total, entry) => total + BigInt(entry.amountMinor), 0n);
  }

  /** Decide whether this agent may pay these terms. Pure apart from reading the ledger. */
  evaluate(terms: PaymentTerms, now = Math.floor(Date.now() / 1000)): PolicyDecision {
    if (!this.config.allowedAssets.includes(terms.asset)) {
      return { allow: false, rule: "asset", reason: `${terms.asset} is outside the funded assets (${this.config.allowedAssets.join(", ")})` };
    }

    const payee = terms.payee.toLowerCase();
    if (!this.config.allowedPayees.map((p) => p.toLowerCase()).includes(payee)) {
      return { allow: false, rule: "payee", reason: `${terms.payee} is not on the allowlist` };
    }

    const amount = BigInt(terms.amountMinor);
    if (amount <= 0n) {
      return { allow: false, rule: "amount", reason: "amount must be positive" };
    }

    const perTransferMax = BigInt(this.config.perTransferMaxMinor);
    if (amount > perTransferMax) {
      return { allow: false, rule: "per-transfer-cap", reason: `${amount} exceeds the per-transfer cap of ${perTransferMax}` };
    }

    const projected = this.spentInLastDay(now) + amount;
    const dailyMax = BigInt(this.config.dailyMaxMinor);
    if (projected > dailyMax) {
      return {
        allow: false,
        rule: "daily-cap",
        reason: `this payment would take the 24h total to ${projected}, above the cap of ${dailyMax}`,
      };
    }

    if (terms.expiresAt - now < this.config.minimumValiditySeconds) {
      return {
        allow: false,
        rule: "expiry",
        reason: `terms expire in ${terms.expiresAt - now}s, less than the ${this.config.minimumValiditySeconds}s needed to settle`,
      };
    }

    if (this.ledger.entries.some((entry) => entry.termsId === terms.termsId)) {
      return { allow: false, rule: "replay", reason: `terms ${terms.termsId} were already paid` };
    }

    return { allow: true };
  }

  /** Record a payment the agent decided to make. Written before submission, so a crash cannot
   *  cause the same terms to be paid twice on restart. */
  commit(terms: PaymentTerms, now = Math.floor(Date.now() / 1000)): void {
    this.ledger.entries.push({
      termsId: terms.termsId,
      amountMinor: terms.amountMinor,
      payee: terms.payee,
      at: now,
    });
    this.persist();
  }

  /** Attach the transaction hash once the gateway reports one. */
  attachTransaction(termsId: string, txHash: string): void {
    const entry = this.ledger.entries.find((candidate) => candidate.termsId === termsId);
    if (entry) {
      entry.txHash = txHash;
      this.persist();
    }
  }

  /** Undo a commitment when the gateway rejected the payment, so the daily budget is not burned. */
  rollback(termsId: string): void {
    this.ledger.entries = this.ledger.entries.filter((entry) => entry.termsId !== termsId);
    this.persist();
  }

  snapshot(): LedgerEntry[] {
    return [...this.ledger.entries];
  }
}
