/**
 * The receiving side: an agent that states its price and proves the terms are its own.
 *
 * A payee that only published an amount in a chat message could be impersonated or altered in
 * transit. Signing the terms with its wallet means a payer can check, before moving money, that
 * the amount and destination are exactly what the receiving agent intended.
 */
import { randomBytes } from "node:crypto";
import { Wallet, verifyTypedData } from "ethers";
import { domain, termsTypes, termsValue } from "./mandate.js";
import type { Asset, PaymentTerms } from "./hsp/types.js";

export interface TermsInput {
  amountMinor: string;
  asset: Asset;
  chain: string;
  memo: string;
  ttlSeconds?: number;
}

export class PayeeAgent {
  readonly address: string;

  constructor(
    readonly name: string,
    private readonly wallet: Wallet,
  ) {
    this.address = wallet.address;
  }

  /** Publish signed terms a payer can verify without trusting the channel they arrived on. */
  async requestPayment(input: TermsInput, now = Math.floor(Date.now() / 1000)): Promise<PaymentTerms> {
    const terms: PaymentTerms = {
      termsId: `terms_${randomBytes(8).toString("hex")}`,
      amountMinor: input.amountMinor,
      asset: input.asset,
      chain: input.chain,
      payee: this.address,
      memo: input.memo,
      expiresAt: now + (input.ttlSeconds ?? 900),
      payeeSignature: "",
    };
    terms.payeeSignature = await this.wallet.signTypedData(domain, termsTypes, termsValue(terms));
    return terms;
  }
}

/** Check a payee's signature. Returns the recovered address, or null when it does not verify. */
export function recoverTermsSigner(terms: PaymentTerms): string | null {
  try {
    return verifyTypedData(domain, termsTypes, termsValue(terms), terms.payeeSignature);
  } catch {
    return null;
  }
}
