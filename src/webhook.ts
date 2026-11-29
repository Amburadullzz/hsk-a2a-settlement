/**
 * The webhook receiver a payee runs.
 *
 * Two checks happen before an event is trusted: the HMAC proves the body came from the gateway and
 * was not edited, and the event id makes redelivery harmless. HSP retries a failed callback up to
 * six times with backoff, so a receiver that is not idempotent will double-count payments.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { verifyWebhook } from "./hsp/sign.js";
import type { PaymentEvent } from "./hsp/types.js";

export interface WebhookReceiverOptions {
  apiSecret: string;
  onEvent: (event: PaymentEvent) => void | Promise<void>;
  /** Reject bodies larger than this, so an unsigned flood cannot exhaust memory. */
  maxBodyBytes?: number;
}

export class WebhookReceiver {
  private server: Server | null = null;
  private readonly handled = new Set<string>();
  readonly received: PaymentEvent[] = [];

  constructor(private readonly options: WebhookReceiverOptions) {}

  async start(port = 0): Promise<number> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        res.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("webhook receiver did not bind a port");
    return address.port;
  }

  /** The port this receiver is listening on, or 0 before it starts. */
  get port(): number {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : 0;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const limit = this.options.maxBodyBytes ?? 64 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const signature = String(req.headers["x-hsp-signature"] ?? "");

    if (!verifyWebhook(this.options.apiSecret, raw, signature)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad_signature" }));
      return;
    }

    const event = JSON.parse(raw) as PaymentEvent;
    if (this.handled.has(event.eventId)) {
      // Already processed: acknowledge without applying it twice.
      res.writeHead(200).end(JSON.stringify({ ok: true, duplicate: true }));
      return;
    }
    this.handled.add(event.eventId);
    this.received.push(event);
    await this.options.onEvent(event);
    res.writeHead(200).end(JSON.stringify({ ok: true }));
  }
}
