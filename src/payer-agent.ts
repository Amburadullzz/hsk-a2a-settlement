/**
 * The paying side: an agent that settles another agent's invoice through HSP.
 *
 * The order of operations is the whole design. The payer verifies the payee's signature and its own
 * policy *before* it creates an order, so a refusal costs nothing and leaves no half-made mandate
 * at the gateway. The commitment is written to the ledger before submission, so a crash between
 * submit and confirmation cannot make the agent pay twice on restart.
 */
import { Wallet } from "ethers";
import { HspClient } from "./hsp/client.js";
import type { PaymentRecord, PaymentTerms } from "./hsp/types.js";
import { mandateDigest, domain, mandateTypes, mandateValue } from "./mandate.js";
import { recoverTermsSigner } from "./payee-agent.js";
import { SpendPolicy } from "./policy.js";

export type SettlementOutcome =
  | {
      status: "settled";
      record: PaymentRecord;
      /** The EIP-712 digest the payer signed — the key a receipt is anchored under. */
      mandateDigest: string;
      cartMandateId: string;
      payer: string;
      payee: string;
      amountMinor: string;
      asset: string;
      settledAt: number;
    }
  | { status: "refused"; rule: string; reason: string }
  | { status: "failed"; reason: string; record?: PaymentRecord };

export interface PayerConfig {
  name: string;
  wallet: Wallet;
  client: HspClient;
  policy: SpendPolicy;
  /** Chain and asset this agent is funded in; terms on anything else are refused unread. */
  chain: string;
}

export class PayerAgent {
  readonly address: string;

  constructor(private readonly config: PayerConfig) {
    this.address = config.wallet.address;
  }

  /**
   * Settle one invoice end to end: verify, decide, create the cart mandate, sign the payment
   * mandate, submit, and wait for the gateway to confirm the on-chain transfer.
   */
  async settle(terms: PaymentTerms, now = Math.floor(Date.now() / 1000)): Promise<SettlementOutcome> {
    if (terms.chain !== this.config.chain) {
      return { status: "refused", rule: "chain", reason: `terms settle on ${terms.chain}, this agent pays on ${this.config.chain}` };
    }

    if (terms.expiresAt <= now) {
      return { status: "refused", rule: "expiry", reason: "terms have already expired" };
    }

    const signer = recoverTermsSigner(terms);
    if (signer === null || signer.toLowerCase() !== terms.payee.toLowerCase()) {
      return {
        status: "refused",
        rule: "payee-signature",
        reason: `terms are not signed by ${terms.payee} (recovered ${signer ?? "nothing"})`,
      };
    }

    const decision = this.config.policy.evaluate(terms, now);
    if (!decision.allow) {
      return { status: "refused", rule: decision.rule, reason: decision.reason };
    }

    // Committed before the first network call: a restart can no longer pay these terms twice.
    this.config.policy.commit(terms, now);

    try {
      const cart = await this.config.client.createOrder({
        cartMandateId: `cart_${terms.termsId}`,
        paymentRequestId: `pr_${terms.termsId}`,
        amountMinor: terms.amountMinor,
        asset: terms.asset,
        chain: terms.chain,
        payee: terms.payee,
        memo: terms.memo,
      });

      const signedAt = Math.floor(Date.now() / 1000);
      const signature = await this.config.wallet.signTypedData(
        domain,
        mandateTypes,
        mandateValue(cart, this.address, signedAt),
      );

      const record = await this.config.client.submitPayment({
        paymentMandateId: cart.paymentRequestId,
        cartMandateId: cart.cartMandateId,
        payer: this.address,
        signature,
        signedAt,
      });

      const final = await this.config.client.waitForTerminal(record.flowId);
      if (final.state === "failed") {
        this.config.policy.rollback(terms.termsId);
        return { status: "failed", reason: final.failureReason ?? "gateway reported failure", record: final };
      }
      if (final.txHash) {
        this.config.policy.attachTransaction(terms.termsId, final.txHash);
      }
      return {
        status: "settled",
        record: final,
        mandateDigest: mandateDigest(cart, this.address, signedAt),
        cartMandateId: cart.cartMandateId,
        payer: this.address,
        payee: terms.payee,
        amountMinor: terms.amountMinor,
        asset: terms.asset,
        settledAt: final.confirmedAt ?? signedAt,
      };
    } catch (error) {
      this.config.policy.rollback(terms.termsId);
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", reason: message };
    }
  }

}
