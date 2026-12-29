<img src="docs/valley.svg" align="right" width="34%" alt="">

# Loam

**Shared data. Local rules.**

Loam is a local database host for applications where several people
keep their own signed records and read one another’s work.

A field researcher corrects yesterday’s count. A colleague can look
up the original observation, even after the correction. If sharing
ends, the old reference still identifies the observation. It no
longer opens the notebook.

[**Explore the field guide →**](https://bombadil-labs.github.io/loam/v2/) ·
[Read the example](example.js) · [Loam v1](https://github.com/bombadil-labs/loam/tree/loam1-final)

<br clear="right">

## Try it locally

This is the **v2 preview**. Use the latest Node.js 24.x release, npm and Git on Linux.
Run from source. The example creates disposable keys, a temporary
SQLite database and a private Unix socket, then cleans up.

```sh
git clone --branch v2 --single-branch https://github.com/bombadil-labs/loam.git loam-v2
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

## Where it’s safe to experiment

Use disposable data and a single writer on a trusted machine. The client
trusts the socket path, its parent directories and the host. Replies are
unsigned. Processes with the same user ID are inside the trust boundary.

Governance and data live in separate containers without a joint transaction.
Restart checks the rule history, with quadratic cost as it grows. It cannot
detect rollback to an older valid store on its own. Withdrawal preserves
history. It cannot erase saved copies.

See the [API and limits](https://bombadil-labs.github.io/loam/v2/#reference)
or open [the guide](docs/index.html) locally. Remote hosting, federation
and verified erasure remain future work.

## Working on v2

Keep one behavior per PR. Name the consumer, line budget and a case that
would disprove the design. Keep policy in the program. Require independent
review and green CI before merge. After four changes, spend the next one
consolidating. Before replacing v1, demonstrate erasure on fixtures with
both a removed target and a surviving bystander.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or http://www.apache.org/licenses/LICENSE-2.0)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or http://opensource.org/licenses/MIT)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in
this work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without
any additional terms or conditions.
