/**
 * EIP-712 structs shared by both agents.
 *
 * Signing structured data rather than a message string matters here: the wallet shows the amount,
 * asset and payee as separate fields, and the signature covers every one of them. A payer cannot be
 * tricked into authorizing a different amount than the one the wallet displayed.
 */
import { TypedDataEncoder, type TypedDataDomain } from "ethers";
import type { Asset, CartMandate, PaymentTerms } from "./hsp/types.js";

export const HSK_MAINNET_CHAIN_ID = 177; // HashKey Chain mainnet (verified: eth_chainId 0xb1)
export const HSK_TESTNET_CHAIN_ID = 133; // HashKey Chain testnet (verified: eth_chainId 0x85)

/** The demo and tests settle on testnet, so the EIP-712 domain is bound to 133. */
export const HSK_CHAIN_ID = HSK_TESTNET_CHAIN_ID;

export const domain: TypedDataDomain = {
  name: "HashKeySettlement",
  version: "1",
  chainId: HSK_CHAIN_ID,
};

export const termsTypes = {
  PaymentTerms: [
    { name: "termsId", type: "string" },
    { name: "amountMinor", type: "string" },
    { name: "asset", type: "string" },
    { name: "chain", type: "string" },
    { name: "payee", type: "address" },
    { name: "memo", type: "string" },
    { name: "expiresAt", type: "uint256" },
  ],
};

export const mandateTypes = {
  PaymentMandate: [
    { name: "cartMandateId", type: "string" },
    { name: "paymentRequestId", type: "string" },
    { name: "amountMinor", type: "string" },
    { name: "asset", type: "string" },
    { name: "chain", type: "string" },
    { name: "payee", type: "address" },
    { name: "payer", type: "address" },
    { name: "signedAt", type: "uint256" },
  ],
};

export function termsValue(terms: PaymentTerms) {
  return {
    termsId: terms.termsId,
    amountMinor: terms.amountMinor,
    asset: terms.asset as Asset,
    chain: terms.chain,
    payee: terms.payee,
    memo: terms.memo,
    expiresAt: terms.expiresAt,
  };
}

export function mandateValue(cart: CartMandate, payer: string, signedAt: number) {
  return {
    cartMandateId: cart.cartMandateId,
    paymentRequestId: cart.paymentRequestId,
    amountMinor: cart.amountMinor,
    asset: cart.asset,
    chain: cart.chain,
    payee: cart.payee,
    payer,
    signedAt,
  };
}

/** The digest a payer signs; exposed so a test can assert the wallet saw the same numbers. */
export function mandateDigest(cart: CartMandate, payer: string, signedAt: number): string {
  return TypedDataEncoder.hash(domain, mandateTypes, mandateValue(cart, payer, signedAt));
}
