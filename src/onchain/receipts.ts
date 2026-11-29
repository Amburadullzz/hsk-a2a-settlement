/**
 * Anchors a settlement receipt on HSK Chain.
 *
 * The receipt is written once per payment and cannot be edited, so a counterparty can check
 * "did this exact payment happen, to this payee, for this amount" against the chain instead of
 * trusting either agent's database. The contract holds no funds: settlement stays in HSP.
 */
import { Contract, JsonRpcProvider, Wallet, keccak256, toUtf8Bytes, type Provider } from "ethers";

export const RECEIPTS_ABI = [
  "function anchor((bytes32 mandateDigest, bytes32 termsDigest, bytes32 flowId, address payer, address payee, uint256 amountMinor, bytes32 asset, uint64 settledAt) receipt)",
  "function verify(bytes32 mandateDigest, address payer, address payee, uint256 amountMinor) view returns (bool)",
  "function recorded(bytes32 mandateDigest) view returns (bool)",
  "function get(bytes32 mandateDigest) view returns (tuple(bytes32 mandateDigest, bytes32 termsDigest, bytes32 flowId, address payer, address payee, uint256 amountMinor, bytes32 asset, uint64 settledAt))",
  "event ReceiptAnchored(bytes32 indexed mandateDigest, address indexed payer, address indexed payee, uint256 amountMinor, bytes32 flowId)",
];

export interface AnchorInput {
  mandateDigest: string;
  termsDigest: string;
  flowId: string;
  payer: string;
  payee: string;
  amountMinor: string;
  asset: string;
  settledAt: number;
}

export interface AnchorResult {
  txHash: string;
  blockNumber: number;
  mandateDigest: string;
}

export class ReceiptAnchor {
  private readonly contract: Contract;

  constructor(
    address: string,
    private readonly signer: Wallet,
    provider: Provider,
  ) {
    this.contract = new Contract(address, RECEIPTS_ABI, signer.connect(provider));
  }

  /** Hash an HSP flow id into the bytes32 the contract stores. */
  static flowHash(flowId: string): string {
    return keccak256(toUtf8Bytes(flowId));
  }

  /** Hash an asset symbol, so the receipt carries the asset without a string field. */
  static assetHash(asset: string): string {
    return keccak256(toUtf8Bytes(asset));
  }

  /** Write the receipt. Reverts if this digest was already anchored. */
  async anchor(input: AnchorInput): Promise<AnchorResult> {
    const receipt = {
      mandateDigest: input.mandateDigest,
      termsDigest: input.termsDigest,
      flowId: ReceiptAnchor.flowHash(input.flowId),
      payer: input.payer,
      payee: input.payee,
      amountMinor: BigInt(input.amountMinor),
      asset: ReceiptAnchor.assetHash(input.asset),
      settledAt: BigInt(input.settledAt),
    };
    const tx = await this.contract.getFunction("anchor")(receipt);
    const sent = await tx.wait();
    return { txHash: tx.hash, blockNumber: Number(sent?.blockNumber ?? 0), mandateDigest: input.mandateDigest };
  }

  /** The check a counterparty runs. */
  async verify(mandateDigest: string, payer: string, payee: string, amountMinor: string): Promise<boolean> {
    const fn = this.contract.getFunction("verify");
    return (await fn(mandateDigest, payer, payee, BigInt(amountMinor))) as boolean;
  }
}

/** Build an anchor from a JSON-RPC url and a private key, for scripts and the demo. */
export function anchorFromRpc(rpcUrl: string, contractAddress: string, privateKey: string): ReceiptAnchor {
  const provider = new JsonRpcProvider(rpcUrl);
  return new ReceiptAnchor(contractAddress, new Wallet(privateKey, provider), provider);
}
