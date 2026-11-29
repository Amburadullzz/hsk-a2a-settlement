# AgentPay / HSP — policy-bound agent-to-agent settlement on HSK Chain

An autonomous agent can pay another agent's invoice through the **HashKey Settlement Platform
(HSP)** — but it can never pay more than the mandate it was given. The spend policy is enforced
before a single request reaches the gateway, so a refusal costs nothing and moves no money.

Built for **HSK Chain Horizon Hackathon · Seoul**, track **Agent Payments & A2A Settlement (HSP)**.

```bash
npm install
npm run demo     # one settlement, two refusals, one signed webhook — no credentials needed
npm test         # 9 behavioural tests, including three attacks
```

---

## The flow this implements

HSP moves two objects between three parties. This repo implements both sides of the agent
conversation and the gateway client between them.

| Step | Who | What happens here |
|---|---|---|
| 1 | Payee agent | Publishes **signed payment terms** — amount, asset, chain, payee, memo, expiry. The signature means a payer can prove the terms were not altered in transit. |
| 2 | Payer agent | Recovers the payee from the signature, then applies its **spend policy**: per-transfer cap, rolling 24h cap, payee allowlist, funded asset, expiry margin, replay check. |
| 3 | Payer agent → HSP | `POST /api/v1/merchant/orders` creates the **Cart Mandate**. The request is HMAC-SHA256 signed and carries an ES256K JWT; the gateway rejects stale timestamps, reused nonces and edited bodies. |
| 4 | Payer agent | Signs the **Payment Mandate** with EIP-712. The wallet displays amount, asset, chain, payee and payer as separate fields, so what the wallet shows is what the signature covers. |
| 5 | Payer agent → HSP | `POST /api/v1/payments/submit`. The gateway rebuilds the mandate from its own cart and verifies the signature against it — a client cannot widen the amount after signing. |
| 6 | HSP gateway | Broadcasts the transfer on HSK Chain and tracks confirmations. |
| 7 | HSP → payee | Signed webhook (`payment.confirmed`) with HMAC over the raw body and an event id for idempotency. |

The payer polls `GET /api/v1/merchant/payments?flow_id=…` only as a reconciliation path for the case
where the webhook never arrives.

---

## The receipt on HSK Chain

HSP is the settlement rail, so the money never touches our contracts. What the chain adds is
**evidence**: after a settlement confirms, the payer anchors one receipt in
`contracts/src/SettlementReceipts.sol`, keyed by the EIP-712 mandate digest the payer actually signed.

- written once per payment — a retried anchor reverts instead of creating a second receipt
- only the registrar (the merchant backend) may write
- holds no funds, moves no money; settlement stays in HSP
- anyone can run `verify(mandateDigest, payer, payee, amountMinor)`, which returns false for a wrong
  payee or a different amount

That turns a dispute into one call: either the digest verifies for that payer, payee and amount, or
the payment was never anchored. The demo anchors a receipt on a local chain (anvil) and shows both the
true and the false case; the deploy script targets HSK Chain testnet (133) and mainnet (177).

```bash
# contracts: 9 tests
cd contracts && forge test

# deploy (needs a funded key on the target chain)
export DEPLOYER_KEY=0x... REGISTRAR=0x... HSK_RPC=https://testnet.hsk.xyz
forge script script/Deploy.s.sol --rpc-url $HSK_RPC --broadcast
```

---

## Why the policy is the interesting part

An agent that can pay is an agent that can be drained. Every rule below is a specific failure it
prevents, and every refusal names the rule it broke so a log line explains the missing payment:

- **per-transfer cap** — a mistyped invoice, or a payee that suddenly raises its price 60×.
- **rolling 24h cap** — a hundred small payments instead of one large one.
- **payee allowlist** — an agent that talks its way into the payment path.
- **funded asset** — paying in a token the agent does not hold and cannot price.
- **expiry margin** — terms that expire before settlement can land, which would burn gas for nothing.
- **replay check + commit-before-submit** — paying the same invoice twice after a crash or a retry.

The commitment is written to the ledger *before* the first network call and rolled back only when the
gateway rejects the payment. A crash between submit and confirmation therefore cannot double-pay.

---

## Attacks the tests cover

| Attack | Result |
|---|---|
| Amount edited after the payee signed | refused, `payee-signature` |
| Same invoice submitted twice | refused, `replay` |
| Invoice above the per-transfer cap | refused, `per-transfer-cap`, no order created |
| Payee outside the allowlist | refused, `payee`, no order created |
| Expired terms | refused, `expiry` |
| Forged webhook signature | `401`, event discarded |
| Duplicated webhook delivery | `200 {duplicate:true}`, counted once |
| Unsigned request to the gateway | `401` |

`npm test` runs all of them against the same code path the demo uses. `cd contracts && forge test`
runs nine more against the receipt registry, including a duplicate anchor and a non-registrar write.

---

## What runs against production

The repo ships two gateways behind one interface:

- **`src/mock/gateway.ts`** — a local stand-in that enforces the same contract: HMAC request signing,
  ES256K bearer token, nonce replay protection, EIP-712 mandate verification, cart expiry, flow ids,
  and a signed webhook on a terminal state. It mints a deterministic transaction hash instead of
  broadcasting, which is why the demo is reproducible anywhere.
- **`HspClient`** — the client that talks to the real HSP Merchant API. Point `baseUrl` at the HSP
  endpoint and set `merchantId`, `apiSecret` and `signingKey`; no other code changes.

The mock exists so the flow is demonstrable without production merchant credentials. It is not a
substitute for them, and the README does not pretend otherwise.

---

## Architecture

![Architecture](assets/architecture.svg)

```
src/
  hsp/types.ts        Cart Mandate, Payment Mandate, payment states, typed errors
  hsp/sign.ts         HMAC-SHA256 request signing, ES256K JWT, webhook verification
  hsp/client.ts       HSP Merchant API client: create order, submit, poll, reconcile
  mandate.ts          EIP-712 domain and structs for terms and payment mandates
  policy.ts           spend policy + persistent ledger (commit, rollback, attach tx)
  payee-agent.ts      publishes signed terms, verifies them
  payer-agent.ts      verify → decide → create cart → sign mandate → submit → confirm
  webhook.ts          HMAC-verified, idempotent webhook receiver
  mock/gateway.ts     local HSP-shaped gateway for the demo and tests
  onchain/receipts.ts anchors and verifies settlement receipts on HSK Chain
  demo.ts             the transcript: one settlement, two refusals, one anchored receipt
contracts/
  src/SettlementReceipts.sol   receipt registry: write once, verify by digest
  test/SettlementReceipts.t.sol 9 tests
  script/Deploy.s.sol          deploy to HSK testnet or mainnet
```

---

## Demo output

```
[2] A receiving agent states its price
  amount                 0.42 USDT
  signed by payee        0xe20f3b6f057dba7c216c13a3…

[3] The payer verifies the terms, then its own policy
  cart mandate           cart_terms_7741abdf97c70447
  flow id                flow_c9a6ae9a06718366a787
  state                  confirmed
  tx hash                0x5a3aafded9d01154c8a8b0f3ce40c8db22c38c08b952c03270f85e6e6b8dac8d

[4] An invoice above the per-transfer cap is refused before any money moves
  rule                   per-transfer-cap
  reason                 25000000 exceeds the per-transfer cap of 500000

[5] An invoice from an unvetted agent is refused on the allowlist
  rule                   payee

[6] The payee is told by signed webhook, not by polling
  payment.confirmed      flow_c9a6ae9a06718366a787 0x5a3aafded9d01154…
```

---

## Deploying to HSK Chain mainnet

The settlement itself is executed by the HSP gateway, so the deployable artefacts are the two agents
and the webhook receiver. For mainnet:

1. Fund the payer wallet with the settlement asset on HSK Chain mainnet (`eip155:177`; testnet is `eip155:133`).
2. Register the merchant account with HSP and set `HSP_BASE_URL`, `HSP_MERCHANT_ID`, `HSP_API_SECRET`,
   `HSP_SIGNING_KEY` in the environment.
3. Run `WebhookReceiver` behind TLS with a stable public URL, and register it as the merchant webhook.
4. Set the policy from configuration, not from code: caps, allowlist and asset are deployment inputs.

`HSK_MAINNET_CHAIN_ID` (177) and `HSK_TESTNET_CHAIN_ID` (133) in `src/mandate.ts` are the only chain
constants; the demo runs against testnet, and mainnet is the same code with a different domain.

---

## Status

- Settlement path: working, 9/9 tests green, demo reproducible.
- Receipt registry: 9/9 Foundry tests green, deployed and exercised on a local chain.
- Against real HSP: the client implements the documented contract; it has not been run against a live
  merchant account yet, because that account is issued by the organisers.
- Next: merchant credentials, a funded deployer on HSK testnet (chain 133) for the registry, then
  mainnet (chain 177) as the rules require.

## License

MIT.
