# Reproducible Contract-Mismatch Demo

This self-contained, zero-quota-cost demo proves why independent cross-module integration gates and content-digest delivery confirmation matter when multiple modules are implemented independently.

## What It Reproduces

1. **WO-1 (`src/producer.mjs`)**: Implements `buildInvoice()` emitting `{ totalCents }`. Its unit test passes and changes apply cleanly.
2. **WO-2 (`src/consumer.mjs`)**: Implements `formatInvoiceLabel()` expecting `{ total_cents }`. Its own unit test passes in isolation and changes apply cleanly.
3. **Stage 5 Integration Gate (Fails)**: Runs `tests/integration.test.mjs` on an isolated snapshot feeding real producer output to the consumer — catches `CONTRACT_MISMATCH: expected numeric invoice.total_cents` and blocks delivery.
4. **WO-3 (`src/consumer.mjs`)**: Aligns the consumer with `totalCents`. Unit tests pass and changes apply.
5. **Stage 5 Integration Gate (Passes)**: The identical integration test passes and `confirmDelivery` confirms the exact `candidate_digest`.
6. **Post-Gate Tamper Check (Rejects)**: Modifying `src/consumer.mjs` after integration causes `confirmDelivery` to reject with `candidate_digest_mismatch`.

## Run It

```bash
npm run demo:contract
```

> **Trust Boundary**: Verification and integration commands execute with the current OS user's permissions inside a temporary snapshot directory. Codex Orchestrator is designed for trusted user repositories; run untrusted third-party repositories only in a dedicated low-privilege isolated environment.
