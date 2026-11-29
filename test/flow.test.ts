/**
 * Behavioural tests for the settlement path.
 *
 * These are written as attacks as much as happy paths: a tampered invoice, a replayed invoice, a
 * forged webhook, a duplicate webhook delivery. Each one must fail in a specific, named way, because
 * "it returned an error" is not the same as "the money was protected".
 *
 * Run with: npm test
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Wallet } from "ethers";
import { HspClient } from "../src/hsp/client.js";
import { startMockGateway } from "../src/mock/gateway.js";
import { PayeeAgent } from "../src/payee-agent.js";
import { PayerAgent } from "../src/payer-agent.js";
import { SpendPolicy } from "../src/policy.js";
import { WebhookReceiver } from "../src/webhook.js";
import type { PaymentEvent } from "../src/hsp/types.js";

const CHAIN = "eip155:133";
const MERCHANT_ID = "merchant_test";
const SECRET = "test_secret";
const MERCHANT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL ${name}`);
    console.log(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface Harness {
  payer: PayerAgent;
  payee: PayeeAgent;
  stranger: PayeeAgent;
  client: HspClient;
  policy: SpendPolicy;
  gateway: Awaited<ReturnType<typeof startMockGateway>>["gateway"];
  receiver: WebhookReceiver;
  events: PaymentEvent[];
  stop: () => Promise<void>;
}

async function harness(ledger = "./.test-ledger.json"): Promise<Harness> {
  rmSync(ledger, { force: true });
  const events: PaymentEvent[] = [];
  const receiver = new WebhookReceiver({ apiSecret: SECRET, onEvent: (e) => void events.push(e) });
  const webhookPort = await receiver.start();
  const { gateway, baseUrl } = await startMockGateway({
    merchantId: MERCHANT_ID,
    apiSecret: SECRET,
    webhookUrl: `http://127.0.0.1:${webhookPort}/hook`,
    confirmDelayMs: 80,
  });
  const client = new HspClient(baseUrl, { merchantId: MERCHANT_ID, apiSecret: SECRET, signingKey: MERCHANT_KEY });
  const payee = new PayeeAgent("payee", new Wallet("0x" + "11".repeat(32)));
  const stranger = new PayeeAgent("stranger", new Wallet("0x" + "22".repeat(32)));
  const policy = new SpendPolicy(
    {
      perTransferMaxMinor: "500000",
      dailyMaxMinor: "1000000",
      allowedPayees: [payee.address],
      allowedAssets: ["USDT"],
      minimumValiditySeconds: 30,
    },
    ledger,
  );
  const payer = new PayerAgent({
    name: "payer",
    wallet: new Wallet("0x" + "33".repeat(32)),
    client,
    policy,
    chain: CHAIN,
  });
  return {
    payer,
    payee,
    stranger,
    client,
    policy,
    gateway,
    receiver,
    events,
    stop: async () => {
      await receiver.stop();
      await gateway.stop();
      rmSync(ledger, { force: true });
    },
  };
}

async function main(): Promise<void> {
  console.log("hsk-a2a settlement tests\n");

  await test("a signed invoice inside the policy settles and confirms on-chain", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({
        amountMinor: "420000",
        asset: "USDT",
        chain: CHAIN,
        memo: "data feed",
      });
      const outcome = await h.payer.settle(invoice);
      assert.equal(outcome.status, "settled");
      if (outcome.status !== "settled") return;
      assert.equal(outcome.record.state, "confirmed");
      assert.match(outcome.record.txHash ?? "", /^0x[0-9a-f]{64}$/);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(h.events.length, 1);
      assert.equal(h.events[0]!.event, "payment.confirmed");
    } finally {
      await h.stop();
    }
  });

  await test("an invoice above the per-transfer cap is refused and never reaches the gateway", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({
        amountMinor: "25000000",
        asset: "USDT",
        chain: CHAIN,
        memo: "bulk export",
      });
      const outcome = await h.payer.settle(invoice);
      assert.equal(outcome.status, "refused");
      if (outcome.status !== "refused") return;
      assert.equal(outcome.rule, "per-transfer-cap");
      assert.equal(h.policy.snapshot().length, 0, "a refused invoice must not be committed to the ledger");
    } finally {
      await h.stop();
    }
  });

  await test("an invoice from a payee outside the allowlist is refused", async () => {
    const h = await harness();
    try {
      const invoice = await h.stranger.requestPayment({ amountMinor: "100000", asset: "USDT", chain: CHAIN, memo: "cheap" });
      const outcome = await h.payer.settle(invoice);
      assert.equal(outcome.status, "refused");
      if (outcome.status !== "refused") return;
      assert.equal(outcome.rule, "payee");
    } finally {
      await h.stop();
    }
  });

  await test("an invoice whose amount was edited after signing is refused", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({ amountMinor: "100000", asset: "USDT", chain: CHAIN, memo: "feed" });
      const tampered = { ...invoice, amountMinor: "400000" }; // still under the cap, so only the signature can catch it
      const outcome = await h.payer.settle(tampered);
      assert.equal(outcome.status, "refused");
      if (outcome.status !== "refused") return;
      assert.equal(outcome.rule, "payee-signature");
    } finally {
      await h.stop();
    }
  });

  await test("the same invoice cannot be paid twice", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({ amountMinor: "100000", asset: "USDT", chain: CHAIN, memo: "feed" });
      const first = await h.payer.settle(invoice);
      assert.equal(first.status, "settled");
      const second = await h.payer.settle(invoice);
      assert.equal(second.status, "refused");
      if (second.status !== "refused") return;
      assert.equal(second.rule, "replay");
    } finally {
      await h.stop();
    }
  });

  await test("expired terms are refused before an order is created", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({
        amountMinor: "100000",
        asset: "USDT",
        chain: CHAIN,
        memo: "feed",
        ttlSeconds: 1,
      });
      await new Promise((r) => setTimeout(r, 1500));
      const outcome = await h.payer.settle(invoice);
      assert.equal(outcome.status, "refused");
      if (outcome.status !== "refused") return;
      assert.equal(outcome.rule, "expiry");
    } finally {
      await h.stop();
    }
  });

  await test("a webhook with a forged signature is rejected", async () => {
    const h = await harness();
    try {
      const response = await fetch(`http://127.0.0.1:${h.receiver.port}/hook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hsp-signature": "0".repeat(64) },
        body: JSON.stringify({ eventId: "evt_forged", event: "payment.confirmed", flowId: "flow_x", cartMandateId: "cart_x", amountMinor: "1", asset: "USDT", occurredAt: 0 }),
      });
      assert.equal(response.status, 401);
      assert.equal(h.events.length, 0);
    } finally {
      await h.stop();
    }
  });

  await test("a duplicated webhook is acknowledged but applied once", async () => {
    const h = await harness();
    try {
      const invoice = await h.payee.requestPayment({ amountMinor: "100000", asset: "USDT", chain: CHAIN, memo: "feed" });
      await h.payer.settle(invoice);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(h.events.length, 1);
      // The gateway sends one event; replay it by hand with the same id and a valid signature.
      const body = JSON.stringify(h.events[0]);
      const { createHmac } = await import("node:crypto");
      const signature = createHmac("sha256", SECRET).update(body).digest("hex");
      const response = await fetch(`http://127.0.0.1:${h.receiver.port}/hook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hsp-signature": signature },
        body,
      });
      assert.equal(response.status, 200);
      const payload = (await response.json()) as { duplicate?: boolean };
      assert.equal(payload.duplicate, true);
      assert.equal(h.events.length, 1, "a redelivered event must not be counted twice");
    } finally {
      await h.stop();
    }
  });

  await test("an unsigned request to the gateway is rejected", async () => {
    const h = await harness();
    try {
      const response = await fetch(`${h.client.endpoint}/api/v1/merchant/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cartMandateId: "cart_unsigned" }),
      });
      assert.equal(response.status, 401);
    } finally {
      await h.stop();
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log(`failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}

void main();
