# Loam v2

Loam will host multi-tenant databases on
[Rhizomatic generation 2](https://github.com/bombadil-labs/rhizomatic).
This branch starts with a local experiment. [Loam v1](https://github.com/bombadil-labs/loam/tree/loam1-final)
remains available for reference.

## What does the host have to do?

A program can describe a logical store as a HyperView. Given signed deltas
and a reader, it determines which containers appear and what the reader
can do in each. Several such layouts can share one physical store.

Rhizomatic stores the deltas and evaluates programs. Loam authenticates
callers, chooses which program governs a store and enforces its decisions.
Applications own their vocabulary, approvals and interpretation of evidence.

## Run the local experiment

Use Node.js 24. Each test creates a temporary SQLite store and disposable
keys. Node may print an experimental SQLite warning.

```sh
npm ci --ignore-scripts
npm test
```

The tests model a shared application's access rules in one store. Both
owners read both shared containers. Each signs and writes only their own.
A second program restricts reads to the owner with the same host, keys
and data. Application approvals stay outside Loam.

### How decisions work

1. The operator pins an ordinary Rhizomatic program as the initial root.
   Its bytes include the owner bindings and administrator keys.
2. The local caller signs a fresh challenge naming the action, container
   and, for writes, the expected revision and ordered item Refs with
   their proof digests. Loam verifies each item's author too.
3. Loam checks the governance head after signing. The program filters
   one request. Only an exact match lets Loam access the data container.

An amendment signs the whole replacement program and its parent,
`programPin@governanceRevision` (or `programPin@initial`).
**The current root decides who can replace it.** Loam checks the next
program's interface and imports the amendment against the expected
governance head. A self-grant must leave every head unchanged. Revocation
defeats delayed delivery, a fresh signature by the revoked administrator
and a competing amendment that loses the race to commit.

Restart replays governance from the initial program in revision order.
Each revision must add one amendment with its author proof already present.
Replay uses the same parent and permission checks as live adoption.
Restoring a previous program still gives it a new governance revision.

### Pinned reads

`read(signer, name)` returns the current data revision and standing items.
Pass a 32-byte data revision as the third argument to read that snapshot.
The caller signs the requested revision. Loam checks current permissions
before looking it up in the named container. A missing or foreign revision
fails. A reader who loses access cannot use an old pin to regain it.

### Atomic corrections

`write(signer, name, expectedHead, items)` takes a 32-byte data revision
or `null` for a new container. One batch holds 1–32 items from the caller,
up to 128 KiB of signed bodies and proofs combined. Loam verifies them all
and imports once against that head. A withdrawal and replacement advance
one revision together. A stale head refuses the whole batch. Repeating
only existing items at the current head leaves the revision unchanged.

### Private withdrawal

The program can also grant access to a private container. The test writes
the same signed item in shared and private containers, then adds a private
item. Withdrawing each privately leaves the other owner's shared answers,
encoded store requests and responses unchanged. The withdrawal itself
remains visible to the private owner. Withdrawal does not erase history.

### Read and write over a local Unix socket

Run this example from the repository root after installation. It puts the
host and caller in one process for convenience. Only the caller needs the
signing key. The host takes the public key and keeps the sole store handle.

```sh
node --input-type=module <<'EOF'
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { localSigner } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { authority, signed } from "./authority.js";
import { policy } from "./policy.js";
import { client, listen } from "./socket.js";

const dir = mkdtempSync("/tmp/loam-");
const path = dir + "/loam.sock";
const owner = localSigner(randomBytes(32));
const store = localStore(dir + "/local.sqlite");
const host = authority(store, policy({ notes: owner.key }));
const service = await listen(host, path);
try {
  const db = client(path);
  const note = signed(owner, [
    { role: "note", context: null, target: { kind: "text", value: "hello" } },
  ]);
  const { revision } = await db.write(owner, "notes", null, [note]);
  const { standing } = await db.read(owner, "notes", revision);
  console.log(standing[0].pointers[0].target.value);
} finally {
  await service.close();
  store.close();
  rmSync(dir, { recursive: true });
}
EOF
```

Use a trusted socket path in a private directory owned by the current
user (mode 0700). The client trusts the host and filesystem, including
parent directories and other processes with the same user ID. It signs
its own request with a fresh server nonce. Replies are unsigned.
Amendments stay local to the host. If a connection fails after sending
a write, the batch may have committed. Check the container before retrying.

One request per connection, eight connections at once. The five-second
I/O deadline includes the challenge and cannot interrupt synchronous
evaluation. Absolute paths are limited to 100 UTF-8 bytes, names to 256,
requests to 320 KiB and replies to 1 MiB. Oversized answers fail in full.

### Limits

- One synchronous writer owns trusted storage. Data writes and governance
  changes in separate containers have no joint atomic check.
- Replay scans each revision in full. Work grows quadratically with the
  number of amendments. It does not audit data writes or detect rollback
  to a valid older store without an independent checkpoint.
- The isolation test compares local query results and evidence. It does
  not measure timing or resource use.

Stop if the host has to duplicate a policy rule to pass these tests.

## What follows

1. Serve the first application locally. Check pinned reads against current
   permissions and rehearse recovery before accepting real data.
2. Rehearse a remote migration and rollback. Add generated GraphQL when
   a client needs it.
3. Exchange an explicitly public selection over AT Protocol. Have a second
   operator start from scratch, subscribe and verify a correction.

Keep one behavior per PR. Name the consumer, line budget and a case that
would disprove the design. Require independent review and green CI before
merge. After four changes, spend the next one consolidating. Before replacing
v1, demonstrate erasure on fixtures with both a removed target and a surviving
bystander.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or http://www.apache.org/licenses/LICENSE-2.0)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or http://opensource.org/licenses/MIT)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in
this work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without
any additional terms or conditions.
