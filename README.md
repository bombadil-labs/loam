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

“Root” is the role Loam gives an ordinary program. The operator pins the
initial program and trust anchors outside the store. Each amendment names
the exact revision of the rules and grants it proposes to change.
**The current root decides whether to adopt the next one.** Loam refuses
if it cannot establish the current grants. It checks the parent and commits
the decision atomically.

## First experiment

Use two owners, an administrator, disposable keys and one local store.
Both owners can read both shared containers. Each writes only to their own.
Compare the program's decisions with the application's existing access rules.

- Try to grant yourself the other owner's write access. Refusal must leave
  every head unchanged.
- Revoke an administrator, then deliver their previously signed amendment.
  It must fail. Replay from the initial pin must recover the same decisions.
- Withdraw an item in a separate private container. The other owner's
  answer and its supporting evidence must neither change nor reveal the item.

Stop if the host has to duplicate a policy rule to pass these tests.

### Run locally

Use Node.js 24. Each test creates a temporary SQLite store and disposable
keys. Node may print an experimental SQLite warning.

```sh
npm ci --ignore-scripts
npm test
```

The first test models the shared application's owner boundary. Application
approvals remain outside this experiment. The operator supplies a trusted
program with the owner keys and container names embedded in its bytes.
The program filters a single request. Loam requires the exact request back
before touching the container. A second program restricts reads to the
owner, with the same host, keys and data.

The local caller signs a fresh challenge naming the action, container and,
for writes, the item Ref. Loam also verifies the item's author. Only the
host holds the store handle in this model. The tests assume one synchronous
writer and trusted storage. There is no atomic check across a policy head
and a separate data head.

An amendment signs the complete replacement program and a parent of the
form `programPin@governanceRevision` (or `programPin@initial`). Grants,
including the administrator keys, are part of the program. The current
program decides who may replace it in full. Loam checks the replacement's
interface and imports the signed amendment into a dedicated container
with its expected head. Data operations check that head after signing.
An unknown head stops the host. A revoked administrator cannot deliver
an old amendment or sign a new one against the current parent. If revocation
lands after a decision but before its governance import, the expected-head
check rejects the losing import.

Reopening with the operator's initial program replays governance in revision
order. Each revision must add one amendment with its author proof already
present. Live adoption and replay use the same parent and permission checks.
Restoring the original program leaves its new governance revision in force.

Replay scans each revision in full, so work grows quadratically with the
number of amendments. It assumes complete, trusted local history. Without
an independent checkpoint, a valid older copy of the store can go unnoticed.
Replay covers governance only. It does not audit historical data writes.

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
