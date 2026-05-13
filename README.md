# escrow-kit — Aztec private OTC escrow demo

A minimal end-to-end demo of a **private OTC escrow** on Aztec, scaffolded
from the `scaffold-escrow-project` skill. One Noir contract (`OTCEscrow`),
one TypeScript SDK, one Bun test that runs the whole flow on a local Aztec
node.

The demo flow:

1. **Maker** deploys two demo tokens (USDC + ETH) and mints themselves USDC.
2. **Maker** mints the **taker** some ETH so the taker has buy-side liquidity.
3. **Maker** deploys the escrow as a *secret contract* — the constructor pulls
   the maker's USDC into the escrow in the same tx.
4. **Maker** encrypts the escrow manifest to the **taker**'s transport key and
   hands it over. The taker decrypts it and registers the contract.
5. **Taker** calls `fill_order` — the escrow atomically pays USDC out to the
   taker and pulls ETH from the taker into the maker's pre-committed partial
   note. State moves to `FILLED`.
6. A `void` path covers the cancel-before-fill case.

Everything between maker and taker is private. The on-chain footprint reveals
only that *some* escrow contract was deployed and that *some* tx touched it.

---

## Prerequisites

- macOS or Linux
- [Aztec CLI](https://docs.aztec.network/) `4.2.0` (`aztec --version` should
  print `4.2.0`)
- [Bun](https://bun.sh) `1.2+`
- Git (for the `aztec-standards` submodule)

If `aztec --version` is wrong, run `aztec-up -v 4.2.0` to pin it.

---

## One-time setup

The project comes scaffolded, but you still need to fetch deps and compile
the Noir contract.

```bash
# From the project root:
bun install
```

`bun install` runs `scripts/token.ts` as a post-install step, which:

- Registers the `deps/aztec-standards` submodule on the pinned `dev` branch.
- Compiles the `token_contract` from that submodule.
- Copies the token artifact + TS bindings into
  `packages/contracts/ts/src/artifacts/token/`.

Then compile the escrow contract itself:

```bash
cd packages/contracts
bun run build
```

That runs `aztec compile`, then `aztec codegen`, then copies the resulting
`OTCEscrow.json` artifact into `ts/src/artifacts/escrow/`.

You can verify the TypeScript wiring with:

```bash
bun run typecheck
```

---

## Running the demo on localnet

You need **two terminals**: one for the node, one for the test.

### Terminal 1 — start the local network

From the project root:

```bash
bun run localnet
```

This is just a shim around `aztec start --local-network`. Wait until the
logs settle — you'll see periodic block production at port `8080`. Leave
this running.

### Terminal 2 — run the demo test

```bash
cd packages/contracts
bun run test
```

This drives the full demo end-to-end:

| Step | What happens                                                  |
|-----:|---------------------------------------------------------------|
|    1 | Maker deploys USDC + ETH demo tokens, mints USDC to self      |
|    2 | Taker registers the tokens; maker mints them ETH              |
|    3 | Maker deploys the escrow (secret contract) with funding tx    |
|    4 | Maker encrypts the manifest, taker decrypts + registers       |
|    5 | Maker recovers their role-secret from the private `RoleAdded` |
|    6 | Taker fills — balances swap, state -> `FILLED`                |
|    7 | `OrderFilled` private event is asserted present               |

A second `describe` block exercises the **void** path:

- Creator can void an `OPEN` escrow with their role-secret; USDC refunds.
- Voiding with the wrong role-secret rejects and leaves the escrow `OPEN`.

Validated locally against `aztec --version` `4.2.0` — 3 pass / 0 fail in ~82s
on an M-series Mac.

> Proving is disabled in the demo wallets (`proverEnabled: false`) so the
> flow finishes in a few minutes instead of an hour. Flip that flag in
> `ts/test/utils/utils.ts` if you want the real proving cost.

### Targeted runs while iterating

To run just one case:

```bash
bun test \
  --preload ./ts/test/setup.ts --timeout 300000 \
  ./ts/test/escrow.test.ts \
  -t "atomic happy path"
```

---

## What's in this repo

```
.
├── packages/contracts/
│   ├── Nargo.toml                 # Noir package: otc_escrow
│   ├── src/
│   │   ├── main.nr                # OTCEscrow contract (constructor / fill_order / void_order)
│   │   └── types/
│   │       ├── config_note.nr     # Immutable escrow terms (contract-owned)
│   │       └── state_note.nr      # Mutable phase state (OPEN / VOID / FILLED / ...)
│   ├── scripts/add_artifacts.ts   # Post-codegen artifact copy step
│   └── ts/
│       ├── src/                   # TypeScript SDK consumed by the test + downstream apps
│       │   ├── contract.ts        # deployEscrowContract / fillOTCOrder / voidEscrow / ...
│       │   ├── manifest.ts        # EscrowManifest + ECDH+AES-CBC-HS256 transport
│       │   ├── constants.ts       # Token metadata, EscrowConfig type
│       │   ├── fees.ts            # Sponsored-FPC + priority-fee helpers
│       │   └── utils.ts           # Precision helper
│       └── test/
│           ├── setup.ts           # Bun preload shim for Aztec's Jest equality testers
│           ├── escrow.test.ts     # The demo (atomic happy path + void cases)
│           └── utils/utils.ts     # Reusable test helpers (wallets, tokens, asserts)
├── scripts/token.ts               # Submodule + token-artifact bootstrap
├── deps/aztec-standards/          # Submodule providing the Token reference contract
└── package.json                   # Workspace root, catalog of pinned @aztec/* versions
```

---

## Customising the demo

A few quick tweaks if you want to adapt this beyond the canned OTC flow:

- **Different token decimals / amounts** — edit `sellAmount` / `buyAmount`
  in `escrow.test.ts`, or `TOKEN_METADATA` in `ts/src/constants.ts`.
- **Real proving** — pass `proverEnabled: true` to `setupWallet` in
  `ts/test/utils/utils.ts`. Expect tests to take significantly longer.
- **More phases** (`ACCEPTED`, `SETTLEMENT_IN_PROGRESS`) — the constants
  are already declared in `src/types/state_note.nr`; wire them through
  new `#[external("private")]` entrypoints in `src/main.nr` and matching
  helpers in `ts/src/contract.ts`. The `write-escrow-contract` skill has
  the patterns.

---

## Troubleshooting

**`bun install` fails on the post-install token build.** The token-artifact
copy expects `packages/contracts/ts/src/artifacts/token/` to exist. If you
nuke `ts/src/artifacts/`, re-create both `token/` and `escrow/` before
re-running `bun run scripts/token.ts --skip-submodules`.

**`bun run test` hangs on the first sim.** That's almost always the node
not being ready yet — give `aztec start --local-network` another 30s
after the logs first appear and re-run.

**Port 8080 already bound.** Either point the test at a different node
with `AZTEC_NODE_URL=http://localhost:9090 bun run test`, or stop the
process holding the port.

**Wrong Aztec version.** The workspace pins `@aztec/*` to `4.2.0` and the
Noir contract depends on `aztec-packages` tag `v4.2.0`. The local
`aztec` CLI version must match — use `aztec-up -v 4.2.0`.
