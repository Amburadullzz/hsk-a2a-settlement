/**
 * A local stand-in for the HSP gateway, used by the demo and the tests.
 *
 * It implements the same contract the real gateway does — HMAC-signed merchant requests, an
 * ES256K bearer token, EIP-712 payment mandates, a flow id per checkout and a signed webhook on
 * a terminal state — so the client code under test is the code that would run against production.
 * It does not pretend to be a blockchain: it mints a deterministic transaction hash and reports
 * the payment confirmed after a short delay, which is exactly the shape of the real callback.
 */
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Wallet, verifyTypedData } from "ethers";
import { domain, mandateTypes, mandateValue } from "../mandate.js";
import type { CartMandate, PaymentEvent, PaymentRecord } from "../hsp/types.js";

export interface MockGatewayOptions {
  merchantId: string;
  apiSecret: string;
  /** Where signed webhooks are posted. Omit to disable delivery. */
  webhookUrl?: string;
  /** How long a submitted payment stays "submitted" before confirming, in ms. */
  confirmDelayMs?: number;
  /** Maximum accepted clock skew for a signed request, in seconds. */
  maxSkewSeconds?: number;
}

interface OrderRow extends CartMandate {
  merchantId: string;
  cartExpirySeconds: number;
}

export class MockGateway {
  private server: Server | null = null;
  private readonly orders = new Map<string, OrderRow>();
  private readonly payments = new Map<string, PaymentRecord>();
  private readonly flowByCart = new Map<string, string>();
  private readonly usedNonces = new Set<string>();
  private readonly usedMandates = new Set<string>();
  readonly events: PaymentEvent[] = [];

  constructor(private readonly options: MockGatewayOptions) {}

  async start(port = 0): Promise<number> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.reply(res, 500, { title: "internal_error", detail: String(error) });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("mock gateway did not bind a port");
    return address.port;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  /** Records by flow id, for assertions in tests and for the demo transcript. */
  record(flowId: string): PaymentRecord | undefined {
    return this.payments.get(flowId);
  }

  private reply(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload);
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  /** Reject unsigned, stale, replayed or tampered requests before any business logic runs. */
  private authenticate(req: IncomingMessage, path: string, rawBody: string): { ok: true } | { ok: false; reason: string } {
    const merchant = String(req.headers["x-hsp-merchant"] ?? "");
    const timestamp = String(req.headers["x-hsp-timestamp"] ?? "");
    const nonce = String(req.headers["x-hsp-nonce"] ?? "");
    const signature = String(req.headers["x-hsp-signature"] ?? "");
    const authorization = String(req.headers.authorization ?? "");

    if (merchant !== this.options.merchantId) return { ok: false, reason: "unknown merchant" };
    if (!timestamp || !nonce || !signature) return { ok: false, reason: "missing signature headers" };
    if (!authorization.startsWith("Bearer ")) return { ok: false, reason: "missing bearer token" };

    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(age) || age > (this.options.maxSkewSeconds ?? 300)) {
      return { ok: false, reason: "stale timestamp" };
    }
    if (this.usedNonces.has(nonce)) return { ok: false, reason: "nonce already used" };

    const bodyDigest = createHmac("sha256", this.options.apiSecret).update(rawBody).digest("hex");
    const canonical = [req.method?.toUpperCase() ?? "GET", path, timestamp, nonce, bodyDigest].join("\n");
    const expected = createHmac("sha256", this.options.apiSecret).update(canonical).digest("hex");
    if (expected !== signature) return { ok: false, reason: "bad request signature" };

    this.usedNonces.add(nonce);
    return { ok: true };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const signedPath = url.pathname + (url.search || "");
    const rawBody = await this.readBody(req);

    if (path === "/health") return this.reply(res, 200, { ok: true });

    const auth = this.authenticate(req, signedPath, rawBody);
    if (!auth.ok) return this.reply(res, 401, { title: "unauthorized", detail: auth.reason, code: "unauthorized" });

    if (path === "/api/v1/merchant/orders" && req.method === "POST") {
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      const cartMandateId = String(body.cartMandateId ?? "");
      if (!cartMandateId) return this.reply(res, 400, { title: "invalid_request", detail: "cartMandateId is required", code: "invalid_request" });
      if (this.orders.has(cartMandateId)) {
        return this.reply(res, 409, { title: "duplicate_order", detail: `cart ${cartMandateId} already exists`, code: "duplicate_order" });
      }

      const flowId = `flow_${randomBytes(10).toString("hex")}`;
      const order: OrderRow = {
        cartMandateId,
        paymentRequestId: String(body.paymentRequestId ?? ""),
        flowId,
        amountMinor: String(body.amountMinor ?? "0"),
        asset: body.asset as CartMandate["asset"],
        chain: String(body.chain ?? ""),
        payee: String(body.payee ?? ""),
        memo: String(body.memo ?? ""),
        paymentUrl: `https://pay.hsp.local/${flowId}`,
        expiresAt: Math.floor(Date.now() / 1000) + Number(body.cart_expiry_seconds ?? 7200),
        merchantId: this.options.merchantId,
        cartExpirySeconds: Number(body.cart_expiry_seconds ?? 7200),
      };
      this.orders.set(cartMandateId, order);
      this.flowByCart.set(cartMandateId, flowId);
      this.payments.set(flowId, {
        flowId,
        cartMandateId,
        paymentRequestId: order.paymentRequestId,
        state: "pending",
        amountMinor: order.amountMinor,
        asset: order.asset,
      });
      return this.reply(res, 201, this.publicOrder(order));
    }

    if (path === "/api/v1/payments/submit" && req.method === "POST") {
      const body = JSON.parse(rawBody) as {
        paymentMandateId?: string;
        cartMandateId?: string;
        payer?: string;
        signature?: string;
        signedAt?: number;
      };
      const cartId = String(body.cartMandateId ?? "");
      const order = this.orders.get(cartId);
      if (!order) return this.reply(res, 404, { title: "unknown_cart", detail: `no cart ${cartId}`, code: "unknown_cart" });

      const payment = this.payments.get(order.flowId)!;
      if (payment.state !== "pending") {
        return this.reply(res, 409, { title: "already_submitted", detail: `flow ${order.flowId} is ${payment.state}`, code: "already_submitted" });
      }
      if (body.paymentMandateId && body.paymentMandateId !== order.paymentRequestId) {
        return this.reply(res, 400, { title: "mandate_mismatch", detail: "paymentMandateId must equal the cart's paymentRequestId", code: "mandate_mismatch" });
      }
      if (this.usedMandates.has(cartId)) {
        return this.reply(res, 409, { title: "replayed_mandate", detail: "this payment mandate was already used", code: "replayed_mandate" });
      }

      // The gateway verifies the payer's signature against the mandate it built, not against what
      // the client claims: a client cannot widen the amount after the wallet signed.
      const signedAt = Number(body.signedAt ?? 0);
      let recovered: string | null = null;
      try {
        recovered = verifyTypedData(
          domain,
          mandateTypes,
          mandateValue(order, String(body.payer ?? ""), signedAt),
          String(body.signature ?? ""),
        );
      } catch {
        recovered = null;
      }
      if (recovered === null || recovered.toLowerCase() !== String(body.payer ?? "").toLowerCase()) {
        return this.reply(res, 400, { title: "bad_mandate_signature", detail: "payment mandate signature does not match the payer", code: "bad_mandate_signature" });
      }
      if (Math.floor(Date.now() / 1000) > order.expiresAt) {
        return this.reply(res, 400, { title: "cart_expired", detail: "the cart mandate has expired", code: "cart_expired" });
      }

      this.usedMandates.add(cartId);
      payment.state = "submitted";
      payment.payer = recovered;
      payment.txHash = `0x${createHmac("sha256", order.flowId).update("tx").digest("hex")}`;

      const delay = this.options.confirmDelayMs ?? 250;
      setTimeout(() => {
        payment.state = "confirmed";
        payment.confirmedAt = Math.floor(Date.now() / 1000);
        void this.deliverWebhook(payment);
      }, delay).unref();

      return this.reply(res, 202, payment);
    }

    if (path === "/api/v1/merchant/payments" && req.method === "GET") {
      const flowId = url.searchParams.get("flow_id") ?? "";
      const payment = this.payments.get(flowId);
      if (!payment) return this.reply(res, 404, { title: "unknown_flow", detail: `no flow ${flowId}`, code: "unknown_flow" });
      return this.reply(res, 200, payment);
    }

    return this.reply(res, 404, { title: "not_found", detail: `no route for ${req.method} ${path}`, code: "not_found" });
  }

  private publicOrder(order: OrderRow): CartMandate {
    return {
      cartMandateId: order.cartMandateId,
      paymentRequestId: order.paymentRequestId,
      flowId: order.flowId,
      amountMinor: order.amountMinor,
      asset: order.asset,
      chain: order.chain,
      payee: order.payee,
      memo: order.memo,
      paymentUrl: order.paymentUrl,
      expiresAt: order.expiresAt,
    };
  }

  /** The webhook carries its own HMAC so a receiver can prove the event came from the gateway. */
  private async deliverWebhook(payment: PaymentRecord): Promise<void> {
    if (!this.options.webhookUrl) return;
    const event: PaymentEvent = {
      eventId: `evt_${randomBytes(8).toString("hex")}`,
      event: payment.state === "confirmed" ? "payment.confirmed" : "payment.failed",
      flowId: payment.flowId,
      cartMandateId: payment.cartMandateId,
      txHash: payment.txHash,
      amountMinor: payment.amountMinor,
      asset: payment.asset,
      occurredAt: Math.floor(Date.now() / 1000),
    };
    this.events.push(event);
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", this.options.apiSecret).update(body).digest("hex");
    try {
      await fetch(this.options.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hsp-signature": signature },
        body,
      });
    } catch {
      // A webhook that cannot be delivered is not a payment failure; the caller can poll instead.
    }
  }
}

/** Convenience for the demo: boot a gateway on a free port and return its base URL. */
export async function startMockGateway(options: MockGatewayOptions): Promise<{ gateway: MockGateway; baseUrl: string }> {
  const gateway = new MockGateway(options);
  const port = await gateway.start();
  return { gateway, baseUrl: `http://127.0.0.1:${port}` };
}

/** Only used to keep the type import honest when the module is loaded directly. */
export type { Wallet };
