# @bylane/cli

Phase 5: command-line ByLane, a thin shell over `@bylane/server`.

```sh
# Host: prints PIN + QR fragment URL, prompts to confirm each peer's SAS
node src/cli.ts serve --inbox ~/bylane-inbox --alias "John Laptop"
node src/cli.ts serve --share ~/movie.mp4        # offer a download

# Guest
node src/cli.ts peers                            # mDNS discovery
node src/cli.ts send 192.168.1.24:53321 file.zip # PIN prompt, SAS prompt
BYLANE_PIN=123456 node src/cli.ts send 192.168.1.24:53321 --yes file.zip
node src/cli.ts text 192.168.1.24:53321 --yes hello there
node src/cli.ts download 192.168.1.24:53321 --yes <shareId> ./movie.mp4
node src/cli.ts send 192.168.1.24:53321 --yes --resume <transferId> big.bin

# Project sync: PC-to-PC folder mirroring (see ../../docs/Project-Sync.md)
node src/cli.ts host ~/project --agent alice-agent --dev-url http://localhost:3000 --trust
node src/cli.ts join 192.168.1.24:53321 ~/project --agent bob-agent
node src/cli.ts status --dir ~/project
node src/cli.ts claim src/main.ts --dir ~/project
node src/cli.ts release src/main.ts --dir ~/project
node src/cli.ts log --dir ~/project
node src/cli.ts mcp --dir ~/project --agent alice-agent   # MCP server (stdio)
```

The PIN is proven by HMAC inside the X-Wing channel, never sent in
plaintext. `--yes` confirms the SAS code non-interactively; the host
still confirms on its side unless started with `--auto-confirm-sas`
(only for trusted automation). `serve` announces via mDNS unless
`--no-announce`.

Run tests: `npm test` (spawns a real `serve` subprocess and drives
send/text/download against it on loopback).
