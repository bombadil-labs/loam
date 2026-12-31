<img src="docs/valley.svg" align="right" width="34%" alt="">

# Loam

**Shared data. Local rules.**

Loam is a local database host for applications where several people
keep their own signed records and read one another’s work.

A field researcher corrects yesterday’s count. A colleague can look
up the original observation, even after the correction. If sharing
ends, the old reference still identifies the observation. It no
longer opens the notebook.

[**Explore the field guide →**](https://bombadil-labs.github.io/loam/) ·
[Read the example](example.js) · [Loam v1](https://github.com/bombadil-labs/loam/tree/loam1-final)

<br clear="right">

## Try it locally

Main now carries the **v2 preview**. Keep existing v1 databases with
[the archived implementation](https://github.com/bombadil-labs/loam/tree/loam1-final).
Start the preview in a fresh directory. There is no automatic migration.

Use the latest Node.js 24.x release, npm and Git on Linux.
Run from source. The example creates disposable keys, a temporary
SQLite database and a private Unix socket, then cleans up.

```sh
git clone https://github.com/bombadil-labs/loam.git loam-v2
cd loam-v2
npm ci --ignore-scripts
node example.js
```

Mira counts four herons, checks her photo and corrects the count to
seven. Loam commits the withdrawal and replacement together. An
administrator then changes the reading rule.

| Reader | Access now | Original | Corrected |
| --- | --- | ---: | ---: |
| Mira | Shared | 4 | 7 |
| Jo | Shared | 4 | 7 |
| Mira | Owner only | 4 | 7 |
| Jo | Owner only | Denied | Denied |

Run `npm test` to check the example against the guide and exercise
revocation, competing edits, replay and private withdrawals. Node may
print an experimental SQLite warning.

## How it fits together

- [Rhizomatic](https://github.com/bombadil-labs/rhizomatic) stores signed
  statements and evaluates programs. A **container** is a named collection
  of those statements. A **pin** identifies one revision of it.
- [The policy](policy.js) is an ordinary program. It decides who can
  read, write and replace the rules. The operator chooses the first
  program. Each replacement needs permission from its predecessor.
- [The host](authority.js) checks signatures, enforces the current decision
  and replays rule changes at startup. Keep the initial program outside
  the database so the host knows where to start.
- [The client](socket.js) reads and writes over a Unix socket. Private
  keys stay with their owners. Your application decides what the records
  mean, which changes need review and what to display.

### Keeping existing revision pins

By default, Loam uses `data` and the container name as the storage coordinates.
To keep an existing store’s pins, pass `authority(store, program, { containers })`
with a `Map` from logical names to the original `{ source, boundary }` byte pairs.
Use two nonempty `Uint8Array` values per pair. Loam rejects duplicate pairs
and reserves the pair used by `governance()`. It copies the map and bytes
at startup. Only listed names are available, subject to the current program.

Keep the same map alongside the initial program on every restart. The program
pin does not cover the map. Verify the expected data heads before serving.

### Embedding in a trusted application

`embedded(store, program, { containers, authenticate })` in [authority.js](authority.js)
requires both options. The operator supplies a synchronous
`authenticate(credential, action, name)` that returns a verified 32-byte actor
key or throws. The application must bind the credential to the exact request,
including the signed envelope, batch order and expected head. It handles
approvals and recovery. Keep this privileged interface inside the application.

- `read(credential, name, revision, refs?)` requires a 32-byte revision.
  Omit `refs` for a full inventory or select 1–64 distinct 32-byte refs.
  `{ existing, standing }` lists present refs (including withdrawn ones) and
  standing rows. Missing refs are omitted. Incomplete reads and missing
  author proofs for any present ref in scope fail the read.
- `write(credential, name, expectedHead, items)` uses the same signed batches,
  author checks and conditional import as the local host.

Both operations enforce current policy. Full inventory takes two passes.
Library limits apply per query. A small selection can still require many
queries to resolve withdrawals.

## Keep the original author

An owner can collect another person's signed observation in a second
notebook. The observation keeps its original author and address. The
collector signs a separate statement naming the destination, expected
head and ordered member references. Both enter the notebook together.

Enable these actions explicitly in the initial policy or an authorized
amendment. The default policy keeps both off.

```js
import { admission, authority } from "./authority.js";
import { policy } from "./policy.js";

const rules = policy({ marsh: mira.key, study: jo.key }, {
  admissions: true, history: true
});
const host = authority(store, rules);
const source = host.evidence(jo, "marsh", marshRevision, observationRef);
if (source === null) throw new Error("Observation missing at that revision");
const items = admission(jo, "study", null, [source]);
const result = host.admit(jo, "study", null, items);
```

Here Mira and Jo hold signers. The marsh already contains a signed
observation, and the study is new. The same calls work on the socket
client with `await`, or on an embedded host with the corresponding
credentials. Build the admission with the collector's signer in all cases.
A trusted embedding must authenticate the new actions and bind the
selected reference or complete batch to the request.

- **Evidence** requires both `read` and `evidence`. The policy option
  `history: true` grants it to permitted readers, including shared readers.
  Pass a container, a 32-byte revision and one 32-byte reference. A
  withdrawn observation still returns its original `{ bytes, proof }`.
  Absence at that revision returns `null`. Missing author proof, denied
  access or an unavailable revision fails. Ordinary reads still show what stands.
- **Admission** requires both `write` and `admit`. The option
  `admissions: true` grants it to owners. Include 1–31 signed sources.
  The statement counts toward the 32-item and 128 KiB batch limits.
  A statement records intent. It cannot grant access or prove acceptance
  on its own. Only admit material you may share with the destination's readers.

Ordinary writes still require the writer's own signature on every item.
Membership in a second container does not follow later withdrawals automatically.
Admit the signed withdrawal there to apply it. A collector cannot withdraw an
original author's observation on their behalf.

## Where it’s safe to experiment

Use disposable data and a single writer on a trusted machine. The client
trusts the socket path, its parent directories and the host. Replies are
unsigned. Processes with the same user ID are inside the trust boundary.

Governance and data live in separate containers without a joint transaction.
Restart checks the rule history, with quadratic cost as it grows. It cannot
detect rollback to an older valid store on its own. Withdrawal preserves
history. It cannot erase saved copies.

See the [API and limits](https://bombadil-labs.github.io/loam/#reference)
or open [the guide](docs/index.html) locally. Remote hosting, federation
and verified erasure remain future work.

## Working on v2

Keep one behavior per PR. Name the consumer, line budget and a case that
would disprove the design. Keep policy in the program. Require independent
review and green CI before merge. After four changes, spend the next one
consolidating. Keep the disposal test for a removed target and surviving
bystander. It rebuilds one disposable notebook, checks the replacement
files and removes the source directory. It cannot verify physical media
erasure or remove copies elsewhere.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or http://www.apache.org/licenses/LICENSE-2.0)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or http://opensource.org/licenses/MIT)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in
this work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without
any additional terms or conditions.
