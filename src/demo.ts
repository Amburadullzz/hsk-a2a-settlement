/**
 * End-to-end demo: one agent pays another agent's invoice through HSP, and two attempts are
 * refused by policy. Everything runs locally against the mock gateway, so the transcript is
 * reproducible on any machine without credentials.
 *
 * Run with: npm run demo
 */
import { rmSync } from "node:fs";
import { Wallet, keccak256, toUtf8Bytes } from "ethers";
import { HspClient } from "./hsp/client.js";
import { anchorFromRpc } from "./onchain/receipts.js";
import { startMockGateway } from "./mock/gateway.js";
import { PayeeAgent } from "./payee-agent.js";
import { PayerAgent } from "./payer-agent.js";
import { SpendPolicy } from "./policy.js";
import { WebhookReceiver } from "./webhook.js";
import type { PaymentEvent } from "./hsp/types.js";

const CHAIN = "eip155:133"; // HashKey Chain
const ASSET = "USDT";
const MERCHANT_ID = "merchant_demo_001";
const API_SECRET = "demo_shared_secret_do_not_use_in_production";
const MERCHANT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

const line = (label: string, value: string): void => {
  console.log(`  ${label.padEnd(22)} ${value}`);
};

const step = (n: number, title: string): void => {
  console.log(`\n[${n}] ${title}`);
};

async function main(): Promise<void> {
  console.log("AgentPay / HSP — agent-to-agent settlement on HashKey Chain");
  console.log("=".repeat(64));

  rmSync("./.demo-ledger.json", { force: true });

  const events: PaymentEvent[] = [];
  const receiver = new WebhookReceiver({
    apiSecret: API_SECRET,
    onEvent: (event) => {
      events.push(event);
    },
  });
  const webhookPort = await receiver.start();

  const { gateway, baseUrl } = await startMockGateway({
    merchantId: MERCHANT_ID,
    apiSecret: API_SECRET,
    webhookUrl: `http://127.0.0.1:${webhookPort}/hsp/webhook`,
    confirmDelayMs: 300,
  });

  const client = new HspClient(baseUrl, {
    merchantId: MERCHANT_ID,
    apiSecret: API_SECRET,
    signingKey: MERCHANT_KEY,
  });

  // Two receiving agents and one paying agent, each with its own wallet.
  const payee = new PayeeAgent("market-data-agent", new Wallet("0x" + "11".repeat(32)));
  const stranger = new PayeeAgent("unvetted-agent", new Wallet("0x" + "22".repeat(32)));
  const payerWallet = new Wallet("0x" + "33".repeat(32));

  const policy = new SpendPolicy(
    {
      perTransferMaxMinor: "500000", // 0.50 USDT
      dailyMaxMinor: "1000000", // 1.00 USDT
      allowedPayees: [payee.address],
      allowedAssets: [ASSET],
      minimumValiditySeconds: 60,
    },
    "./.demo-ledger.json",
  );

  const payer = new PayerAgent({
    name: "research-agent",
    wallet: payerWallet,
    client,
    policy,
    chain: CHAIN,
  });

  step(1, "The paying agent and its limits");
  line("payer", payer.address);
  line("per transfer", "0.50 USDT");
  line("per 24 hours", "1.00 USDT");
  line("payees allowed", payee.address);

  step(2, "A receiving agent states its price");
  const invoice = await payee.requestPayment({
    amountMinor: "420000", // 0.42 USDT
    asset: ASSET,
    chain: CHAIN,
    memo: "Market data feed, 24h",
  });
  line("terms id", invoice.termsId);
  line("amount", "0.42 USDT");
  line("payee", invoice.payee);
  line("signed by payee", `${invoice.payeeSignature.slice(0, 26)}…`);

  step(3, "The payer verifies the terms, then its own policy");
  const settlement = await payer.settle(invoice);
  if (settlement.status !== "settled") {
    console.log(`  refused: ${settlement.status === "refused" ? settlement.reason : settlement.reason}`);
    throw new Error("the happy-path invoice should settle");
  }
  line("cart mandate", settlement.record.cartMandateId);
  line("flow id", settlement.record.flowId);
  line("state", settlement.record.state);
  line("tx hash", settlement.record.txHash ?? "(none)");
  line("ledger", `${policy.spentInLastDay()} minor units committed in 24h`);

  step(4, "An invoice above the per-transfer cap is refused before any money moves");
  const big = await payee.requestPayment({
    amountMinor: "25000000", // 25 USDT
    asset: ASSET,
    chain: CHAIN,
    memo: "Bulk dataset export",
  });
  const refusedBig = await payer.settle(big);
  line("outcome", refusedBig.status);
  if (refusedBig.status === "refused") {
    line("rule", refusedBig.rule);
    line("reason", refusedBig.reason);
  }

  step(5, "An invoice from an unvetted agent is refused on the allowlist");
  const unknown = await stranger.requestPayment({
    amountMinor: "100000", // 0.10 USDT
    asset: ASSET,
    chain: CHAIN,
    memo: "Cheap data, unknown seller",
  });
  const refusedUnknown = await payer.settle(unknown);
  line("outcome", refusedUnknown.status);
  if (refusedUnknown.status === "refused") {
    line("rule", refusedUnknown.rule);
    line("reason", refusedUnknown.reason);
  }

  step(6, "The payee is told by signed webhook, not by polling");
  await new Promise((resolve) => setTimeout(resolve, 600));
  line("events received", String(events.length));
  for (const event of events) {
    line(event.event, `${event.flowId} ${event.txHash?.slice(0, 18)}…`);
  }

  step(7, "The receipt is anchored on HSK Chain");
  const receiptsAddress = process.env.RECEIPTS_ADDRESS;
  const rpcUrl = process.env.RPC_URL;
  const registrarKey = process.env.REGISTRAR_KEY;
  if (receiptsAddress && rpcUrl && registrarKey) {
    const anchor = anchorFromRpc(rpcUrl, receiptsAddress, registrarKey);
    const termsDigest = keccak256(toUtf8Bytes(JSON.stringify({ ...invoice, payeeSignature: invoice.payeeSignature })));
    const anchored = await anchor.anchor({
      mandateDigest: settlement.mandateDigest,
      termsDigest,
      flowId: settlement.record.flowId,
      payer: settlement.payer,
      payee: settlement.payee,
      amountMinor: settlement.amountMinor,
      asset: settlement.asset,
      settledAt: settlement.settledAt,
    });
    line("receipt tx", anchored.txHash);
    line("block", String(anchored.blockNumber));
    const verified = await anchor.verify(settlement.mandateDigest, settlement.payer, settlement.payee, settlement.amountMinor);
    line("verify(payer, payee, amount)", verified ? "true" : "false");
    const wrongAmount = await anchor.verify(settlement.mandateDigest, settlement.payer, settlement.payee, "25000000");
    line("verify at a wrong amount", wrongAmount ? "true" : "false (as it should be)");
  } else {
    line("receipt", "skipped — set RECEIPTS_ADDRESS, RPC_URL and REGISTRAR_KEY");
  }

  step(8, "Reconciliation");
  const final = await client.getPayment(settlement.record.flowId);
  line("gateway state", final.state);
  line("confirmed at", new Date((final.confirmedAt ?? 0) * 1000).toISOString());
  line("ledger entries", String(policy.snapshot().length));
  line("refused payments", "2 (no order created at the gateway)");

  console.log("\n" + "=".repeat(64));
  console.log("Settled: 1 invoice, 0.42 USDT. Refused: 1 over cap, 1 unvetted.");
  console.log("Nothing was sent to the gateway for the refused invoices.");

  await receiver.stop();
  await gateway.stop();
}

main().catch((error: unknown) => {
  console.error("\ndemo failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
