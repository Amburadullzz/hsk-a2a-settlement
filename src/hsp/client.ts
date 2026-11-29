/**
 * A typed client for the HSP Merchant API.
 *
 * The client owns three things the caller should never have to think about: signing every request,
 * turning a non-2xx response into a typed error that says what the gateway objected to, and keeping
 * the payment flow id so a caller can poll or reconcile after a network failure.
 */
import { signRequest, type MerchantCredentials } from "./sign.js";
import { HspError, type CartMandate, type PaymentMandate, type PaymentRecord } from "./types.js";

export interface CreateOrderRequest {
  cartMandateId: string;
  paymentRequestId: string;
  amountMinor: string;
  asset: string;
  chain: string;
  payee: string;
  memo: string;
  /** Seconds the checkout stays valid; HSP suggests ~2 hours for one-time orders. */
  cartExpirySeconds?: number;
}

export class HspClient {
  constructor(
    private readonly baseUrl: string,
    private readonly credentials: MerchantCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The endpoint this client talks to; useful in logs and tests. */
  get endpoint(): string {
    return this.baseUrl;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const { headers } = signRequest(this.credentials, method, path, raw);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : raw,
    });

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!response.ok) {
      const problem = (parsed ?? {}) as { title?: string; detail?: string; code?: string };
      throw new HspError(
        problem.detail ?? problem.title ?? `HSP returned ${response.status}`,
        response.status,
        problem.code ?? `http_${response.status}`,
        parsed,
      );
    }
    return parsed as T;
  }

  /** Create a Cart Mandate: the merchant-side request a payer will be asked to authorize. */
  async createOrder(request: CreateOrderRequest): Promise<CartMandate> {
    return this.call<CartMandate>("POST", "/api/v1/merchant/orders", {
      ...request,
      cart_expiry_seconds: request.cartExpirySeconds ?? 7200,
    });
  }

  /** Submit the payer's signed mandate. The gateway verifies it and broadcasts the transfer. */
  async submitPayment(mandate: PaymentMandate): Promise<PaymentRecord> {
    return this.call<PaymentRecord>("POST", "/api/v1/payments/submit", mandate);
  }

  /** Read the authoritative state of a payment; this is what a reconciliation job polls. */
  async getPayment(flowId: string): Promise<PaymentRecord> {
    return this.call<PaymentRecord>("GET", `/api/v1/merchant/payments?flow_id=${encodeURIComponent(flowId)}`);
  }

  /** Poll until the payment leaves a non-terminal state, or the deadline passes. */
  async waitForTerminal(flowId: string, timeoutMs = 30_000, intervalMs = 1_000): Promise<PaymentRecord> {
    const deadline = Date.now() + timeoutMs;
    let last = await this.getPayment(flowId);
    while (Date.now() < deadline) {
      if (last.state === "confirmed" || last.state === "failed") return last;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      last = await this.getPayment(flowId);
    }
    return last;
  }
}
