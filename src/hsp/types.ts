/**
 * The objects the HashKey Settlement Platform (HSP) moves between a merchant, a payer and the
 * gateway. The names follow the published HSP model: a Cart Mandate is the merchant's request,
 * a Payment Mandate is the payer's signed authorization, and the gateway turns the pair into one
 * on-chain transfer on HSK Chain.
 */

export type Asset = "USDT" | "USDC" | "HSK";

/** What a receiving agent publishes when it wants to be paid. */
export interface PaymentTerms {
  /** Unique per request; also the idempotency key for the whole settlement. */
  termsId: string;
  /** Amount in the asset's smallest unit (6 decimals for USDT/USDC, 18 for HSK). */
  amountMinor: string;
  asset: Asset;
  /** CAIP-2 chain id, e.g. eip155:133 for HashKey Chain mainnet. */
  chain: string;
  /** Receiving agent's wallet. */
  payee: string;
  memo: string;
  /** Unix seconds. A payer must refuse terms past this point. */
  expiresAt: number;
  /** The payee signs the terms so a payer cannot be handed altered amounts in transit. */
  payeeSignature: string;
}

/** The merchant-side order HSP creates, returned with a checkout URL and a flow id. */
export interface CartMandate {
  cartMandateId: string;
  paymentRequestId: string;
  flowId: string;
  amountMinor: string;
  asset: Asset;
  chain: string;
  payee: string;
  memo: string;
  paymentUrl: string;
  expiresAt: number;
}

/** The payer's authorization, produced by signing the cart mandate with EIP-712. */
export interface PaymentMandate {
  paymentMandateId: string;
  cartMandateId: string;
  payer: string;
  /** EIP-712 signature over the mandate struct. */
  signature: string;
  signedAt: number;
}

export type PaymentState = "pending" | "submitted" | "confirmed" | "failed";

export interface PaymentRecord {
  flowId: string;
  cartMandateId: string;
  paymentRequestId: string;
  state: PaymentState;
  amountMinor: string;
  asset: Asset;
  payer?: string;
  /** Set once the gateway has broadcast the transfer. */
  txHash?: string;
  /** Set when the transfer reached the confirmation depth the gateway requires. */
  confirmedAt?: number;
  failureReason?: string;
}

/** Webhook body the gateway posts when a payment reaches a terminal state. */
export interface PaymentEvent {
  eventId: string;
  event: "payment.confirmed" | "payment.failed";
  flowId: string;
  cartMandateId: string;
  txHash?: string;
  amountMinor: string;
  asset: Asset;
  occurredAt: number;
}

export class HspError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "HspError";
  }
}
