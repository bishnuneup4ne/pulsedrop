# @bylane/web-client

Phase 4: browser post-quantum client for plain-HTTP LAN/hotspot use,
where `crypto.subtle` is unavailable. X-Wing (ML-KEM-768 + X25519),
session-key derivation, and AEAD chunk framing in pure JS (`@noble/*`),
wire-compatible with `@bylane/core-security` — proven by cross-tests
that encapsulate/encrypt with one implementation and decapsulate/decrypt
with the other, in both suites.

`src/worker.ts` is a dedicated Web Worker that holds session keys inside
the worker thread; the page only ever sees public keys, SAS codes, and
sealed frames. Randomness uses `crypto.getRandomValues`, which works on
insecure origins. Long-lived identity signing deliberately stays native
(JS ML-DSA is not constant-time enough for identity keys); the browser
client is an ephemeral guest.

```sh
npm install
npm test   # cross-implementation tests vs core-security
```

Not yet: the guest web UI itself, bundling for the embedded server, and
identity signatures from the browser (guest sessions rely on PIN/QR
auth + SAS confirmation).
