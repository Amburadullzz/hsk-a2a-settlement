# DoraHacks submission — copy into the form

**Hackathon:** HSK Chain Horizon Hackathon · Seoul
**Track:** Agent Payments & A2A Settlement (HSP: HashKey Settlement Platform)
**Build name:** AgentPay / HSP — policy-bound agent-to-agent settlement

**GitHub:** https://github.com/Amburadullzz/hsk-a2a-settlement
**Demo video:** https://amburadullzz.github.io/hsk-a2a-settlement/demo.mp4
**Landing page:** https://amburadullzz.github.io/hsk-a2a-settlement/

---

## Short description (one paragraph)

An autonomous payer agent that settles another agent's invoice through HSP — and can never pay more
than the mandate it was given. The payee signs its terms with EIP-712; the payer verifies that
signature and then applies a spend policy (per-transfer cap, rolling 24h cap, payee allowlist, funded
asset, expiry margin, replay check) before it creates a Cart Mandate. The Payment Mandate is signed
with EIP-712 so the wallet displays exactly what is authorized, and every request to the gateway is
HMAC-SHA256 signed with an ES256K JWT and nonce protection. Refusals happen before any request
reaches HSP, so they move no money and cost nothing. 9/9 behavioural tests pass, including a tampered
invoice, a replayed invoice and a forged webhook.

## Long description

**The problem.** Agent-to-agent payments fail in two directions. An agent that cannot pay is useless;
an agent that can pay is a wallet with a language model attached, and one bad invoice drains it.
Prompt-level instructions are not a control — they are a suggestion the model can be talked out of.

**What this builds.** A payer agent whose authority is a policy, not a prompt. It receives signed
payment terms, verifies the payee's signature, and then evaluates the terms against limits that live
in code and in a persistent ledger:

- per-transfer cap and a rolling 24-hour cap
- a payee allowlist, and only the asset the agent is actually funded in
- an expiry margin, so terms that would expire mid-settlement are refused
- a replay check, plus a commitment written to the ledger *before* the first network call, so a crash
  between submit and confirmation cannot pay twice

Every refusal names the rule it broke, so a log line explains a missing payment without an
investigation.

**How it uses HSP.** The payer creates a Cart Mandate through the HSP Merchant API
(`POST /api/v1/merchant/orders`), signs the Payment Mandate with EIP-712, and submits it
(`POST /api/v1/payments/submit`). The gateway rebuilds the mandate from its own cart and verifies the
signature against that — a client cannot widen the amount after the wallet signed. Settlement is
confirmed by a signed webhook (HMAC over the raw body, event id for idempotency), with polling only
as a reconciliation fallback. Requests carry an HMAC-SHA256 signature over method, path, timestamp,
nonce and a body digest, plus an ES256K JWT, so a captured request cannot be replayed and a body
cannot be edited in flight.

**The on-chain part.** HSP settles the money, so the contracts hold no funds and move nothing. What
the chain adds is evidence: after a payment confirms, the payer anchors one receipt in
`SettlementReceipts.sol`, keyed by the EIP-712 digest the payer actually signed. It is written once
(a retried anchor reverts), only the registrar may write, and anyone can call
`verify(digest, payer, payee, amount)` — which returns false for a different amount or a different
payee. Nine Foundry tests cover it, including the duplicate-anchor and non-registrar cases. The demo
anchors a receipt on a local chain and shows both the true and the false verification.

**What is proven, and how.** The repo runs end to end locally against a mock gateway that enforces
the same contract as production — request signing, nonce replay protection, EIP-712 mandate
verification, cart expiry, flow ids and signed webhooks. `npm test` runs nine behaviours, three of
them attacks: an amount edited after signing, the same invoice submitted twice, a forged webhook
signature. All are refused, and the two policy refusals never create an order at the gateway.

**What is not proven yet.** The client implements the documented HSP contract but has not been run
against a live merchant account, because that account is issued by the organisers. The demo says so
in the README rather than implying otherwise. Next step is merchant credentials, then an end-to-end
run on HSK Chain testnet (chain 133), then mainnet deployment (chain 177) as the rules require.

**Why it belongs in this track.** A2A settlement only works at scale if the paying agent can be
trusted with money it decides to move. This entry is the control layer that makes that possible: the
agent decides, the policy bounds, the gateway executes, and the receipt is signed.
