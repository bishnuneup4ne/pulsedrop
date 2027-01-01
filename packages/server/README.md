# @bylane/server

Phase 2: the ByLane wire protocol (v3) as a dependency-free Node.js
server + client, built on `@bylane/core-security`. See
`../../docs/Protocol-V3.md` for the protocol and the decisions behind it.

```ts
import { ByLaneServer, ByLaneClient } from './src/index.ts';

const server = new ByLaneServer({ inboxDir: './inbox', port: 53321 });
await server.start();
console.log('PIN', server.pairing.pin); // show in host UI / QR

const client = new ByLaneClient('http://192.168.1.24:53321');
const { sasPhrase, sessionId } = await client.handshake();
await client.authPin(server.pairing.pin); // HMAC proof; PIN never sent
// Show sasPhrase on both screens; user confirms they match:
client.confirmSas();
server.confirmSas(sessionId);
await client.sendFile('/path/to/file.zip');
```

Transfers are refused until both sides confirm the SAS. Files land in
`inboxDir` only after AEAD chunk verification and whole-file SHA-256;
conflicts auto-rename (`file (1).ext`), never overwrite.

Project sync (`SyncHost`/`SyncJoiner` in `src/sync.ts`) mirrors a
working tree between PCs over the same authenticated session, with
presence, soft file claims and an activity feed for simultaneous
human/agent work. See `../../docs/Project-Sync.md`.

Run tests: `npm test` (integration tests spin up a real server on
loopback and transfer real encrypted chunks; sync tests run two nodes
in temp dirs).
