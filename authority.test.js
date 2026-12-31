import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localSigner, signAssertion } from "rhizomatic/algebra";
import { encodeRequest } from "rhizomatic/coverage";
import { localStore } from "rhizomatic/store";
import { admission, amendment, authority, dataContainer, embedded, governance, signed } from "./authority.js";
import { policy } from "./policy.js";

const key = () => localSigner(randomBytes(32));
const note = (signer, value) => signed(signer, [
  { role: "note", context: null, target: { kind: "text", value } },
]);

function fixture(t, ...otherAdmins) {
  const dir = mkdtempSync(join(tmpdir(), "loam-"));
  const path = join(dir, "local.sqlite");
  let store = localStore(path);
  function reopen() {
    store.close();
    store = localStore(path, { create: false });
    return store;
  }
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = key(), b = key(), admin = key();
  const owners = { left: a.key, right: b.key };
  const initial = policy(owners, { administrators: [admin.key, ...otherAdmins] });
  const host = authority(store, initial);
  const heads = () => [dataContainer("left"), dataContainer("right"), governance()].map(store.head);
  const embed = authenticate => embedded(store, initial, {
    containers: new Map([["left", dataContainer("left")]]), authenticate,
  });
  return { store, reopen, host, heads, owners, a, b, admin, initial, embed };
}

test("each owner writes their own container and reads both", t => {
  const { host, heads, a, b, admin } = fixture(t);
  const left = note(a, "one"), right = note(b, "two");
  assert.deepEqual(host.read(a, "right"), { revision: null, standing: [] });
  host.write(a, "left", null, [left]);
  host.write(b, "right", null, [right]);
  for (const reader of [a, b]) {
    assert.deepEqual(host.read(reader, "left").standing.map(row => row.ref), [left.ref]);
    assert.deepEqual(host.read(reader, "right").standing.map(row => row.ref), [right.ref]);
  }
  const before = heads();
  assert.throws(() => host.write(a, "right", null, [note(a, "extra")]), /denied/);
  assert.throws(() => host.write(b, "left", null, [note(b, "extra")]), /denied/);
  assert.throws(() => host.read(admin, "left"), /denied/);
  assert.throws(() => host.write(admin, "left", null, [note(admin, "extra")]), /denied/);
  assert.throws(() => host.read(a, "unknown"), /denied/);
  assert.deepEqual(heads(), before);
});

test("a valid body alone, a co-signature and a false caller key confer no access", t => {
  const { host, heads, a, b } = fixture(t);
  const item = note(a, "one");
  const { proof } = signAssertion(item.bytes, "co-sign", b);
  assert.throws(() => host.write(b, "left", null, [item]), /wrong author/);
  assert.throws(() => host.write(b, "right", null, [{ ...item, proof }]), /author signature/);
  assert.throws(() => host.read({ key: a.key, sign: key().sign }, "left"));
  assert.deepEqual(heads(), [null, null, null]);
});

test("changing only the pinned program makes reads owner-only", t => {
  const { store, host, owners, a, b, admin } = fixture(t);
  host.write(a, "left", null, [note(a, "one")]);
  const restricted = authority(store, policy(owners, { sharedReads: false, administrators: [admin.key] }));
  assert.notDeepEqual(host.pin, restricted.pin);
  assert.deepEqual(restricted.read(a, "left"), host.read(b, "left"));
  assert.throws(() => restricted.read(b, "left"), /denied/);
});

test("the current program decides a self-grant, even if the proposed program would allow it", t => {
  const { host, heads, a, b, admin } = fixture(t);
  host.write(a, "left", null, [note(a, "one")]);
  host.write(b, "right", null, [note(b, "two")]);
  const before = heads();
  const parent = host.parent;
  const takeover = policy({ left: a.key, right: a.key }, { administrators: [a.key] });
  const extra = note(a, "extra");

  assert.throws(() => host.amend(amendment(a, parent, takeover)), /denied/);
  assert.throws(() => host.write(a, "right", null, [extra]), /denied/);
  assert.equal(host.parent, parent);
  assert.deepEqual(heads(), before);

  // Same parent and proposed bytes, authorized by the current administrator.
  host.amend(amendment(admin, parent, takeover));
  assert.notEqual(host.parent, parent);
  assert.deepEqual(heads().slice(0, 2), before.slice(0, 2));
  assert.equal(heads()[2].rev, 1);
  host.write(a, "right", before[1].revision, [extra]);
  assert.throws(() => host.write(b, "right", null, [note(b, "extra")]), /denied/);
});

test("an intervening amendment during signing governs the pending operation", t => {
  const { host, heads, a, b, admin } = fixture(t);
  const change = amendment(admin, host.parent, policy({ left: b.key, right: b.key }));
  const signer = {
    key: a.key,
    sign(message) {
      host.amend(change);
      return a.sign(message);
    },
  };
  assert.throws(() => host.write(signer, "left", null, [note(a, "one")]), /denied/);
  assert.equal(heads()[0], null);
  assert.equal(heads()[2].rev, 1);
});

test("even an authorized signer cannot install an invalid program", t => {
  const { host, heads, admin } = fixture(t);
  const parent = host.parent;
  const invalid = amendment(admin, parent, Uint8Array.of(0));
  assert.throws(() => host.amend(invalid));
  assert.deepEqual(heads(), [null, null, null]);
  assert.equal(host.parent, parent);
});

test("revocation defeats both delayed delivery and a fresh signature on the new parent", t => {
  const operator = key();
  const { store, host, heads, owners, initial, admin, a, b } = fixture(t, operator.key);
  const stale = authority(store, initial);
  host.write(a, "left", null, [note(a, "one")]);
  host.write(b, "right", null, [note(b, "two")]);
  const proposed = policy({ left: a.key, right: a.key }, { administrators: [admin.key] });
  const delayed = amendment(admin, host.parent, proposed);
  const revoked = policy(owners, { administrators: [operator.key] });
  host.amend(amendment(operator, host.parent, revoked));
  const parent = host.parent;
  const before = heads();

  assert.throws(() => host.amend(delayed), /stale parent/);
  assert.throws(() => host.amend(amendment(admin, parent, proposed)), /denied/);
  assert.throws(() => stale.amend(delayed), /unknown governance head/);
  assert.throws(() => stale.read(a, "left"), /unknown governance head/);
  assert.throws(() => stale.write(a, "left", null, [note(a, "extra")]), /unknown governance head/);
  assert.throws(() => host.write(a, "right", null, [note(a, "extra")]), /denied/);
  assert.equal(host.parent, parent);
  assert.deepEqual(heads(), before);
});

test("a revocation committed between decision and governance import wins", t => {
  const { store, host, heads, owners, initial, admin } = fixture(t);
  const revoke = amendment(admin, host.parent, policy(owners));
  const pending = amendment(admin, host.parent, policy(owners, { sharedReads: false }));
  const interrupted = authority({
    head: store.head,
    importItems(...args) {
      host.amend(revoke);
      return store.importItems(...args);
    },
  }, initial);

  assert.throws(() => interrupted.amend(pending), /head-changed/);
  assert.equal(heads()[2].rev, 1);
  assert.throws(() => host.amend(amendment(admin, host.parent, initial)), /denied/);
});

test("restart replays permissions from the initial pin and keeps the exact parent", t => {
  const { reopen, host, heads, owners, initial, a, b, admin } = fixture(t);
  const original = host.parent;
  host.write(a, "left", null, [note(a, "one")]);
  const restricted = policy(owners, { sharedReads: false, administrators: [b.key] });
  const first = amendment(admin, original, restricted);
  host.amend(first);
  const parent = host.parent;
  const allowed = host.read(a, "left");
  assert.throws(() => host.read(b, "left"), /denied/);
  const before = heads();

  const store = reopen();
  assert.throws(() => authority(store, restricted), /stale parent/);
  const recovered = authority(store, initial);
  assert.equal(recovered.parent, parent);
  assert.deepEqual(recovered.read(a, "left"), allowed);
  assert.throws(() => recovered.read(b, "left"), /denied/);
  assert.throws(() => recovered.amend(amendment(admin, parent, initial)), /denied/);
  assert.deepEqual(heads(), before);

  // Restoring the original program also restores its admin, but not its parent.
  recovered.amend(amendment(b, parent, initial));
  const restored = recovered.parent;
  assert.notEqual(restored, original);
  const again = authority(reopen(), initial);
  assert.equal(again.parent, restored);
  assert.deepEqual(again.read(b, "left"), allowed);
  assert.throws(() => again.amend(first), /stale parent/);
  assert.equal(again.parent, restored);
  again.amend(amendment(admin, restored, restricted));
  assert.equal(heads()[2].rev, 3);
});

test("replay checks authorization under the predecessor even for a signed stored proposal", t => {
  const { store, host, initial, a } = fixture(t);
  const next = policy({ left: a.key, right: a.key }, { administrators: [a.key] });
  const item = amendment(a, host.parent, next);
  assert.ok(store.importItems(governance(), [item.bytes, item.proof]).ok);
  assert.throws(() => authority(store, initial), /denied/);
});

test("a proof added later cannot authorize an unsigned governance revision", t => {
  const { store, host, initial, admin } = fixture(t);
  const item = amendment(admin, host.parent, initial);
  assert.ok(store.importItems(governance(), [item.bytes]).ok);
  assert.ok(store.importItems(governance(), [item.proof]).ok);
  assert.throws(() => authority(store, initial), /unsigned amendment/);
});

test("replay refuses two competing amendments in a single revision", t => {
  const { store, host, initial, owners, admin } = fixture(t);
  const left = amendment(admin, host.parent, policy(owners));
  const right = amendment(admin, host.parent, initial);
  const items = [left.bytes, left.proof, right.bytes, right.proof];
  assert.ok(store.importItems(governance(), items).ok);
  assert.throws(() => authority(store, initial), /invalid governance history/);
});

const withdraw = (signer, item) => signed(signer, [
  { role: "negates", context: null, target: { kind: "ref", address: item.ref } },
]);

test("bound coordinates preserve original pins through a signed correction and restart", t => {
  const { store, reopen, initial, a, b, host } = fixture(t);
  const reference = fixture(t).store;
  const location = () => ({ source: Buffer.from("field"), boundary: Uint8Array.of(0, 255) });
  const containers = new Map([["left", location()]]);
  const bound = authority(store, initial, { containers });
  assert.equal(bound.parent, host.parent);
  containers.get("left").source.fill(0);
  containers.get("left").boundary.fill(0);
  containers.clear();

  const original = note(a, "old");
  const change = [withdraw(a, original), note(a, "new")];
  const append = (items, expected) => reference.importItems(location(),
    items.flatMap(item => [item.bytes, item.proof]), undefined, expected);
  const first = append([original], null);
  const second = append(change, first.revision);
  assert.deepEqual(bound.write(a, "left", null, [original]), first);
  assert.throws(() => bound.write(b, "left", first.revision, [note(b, "extra")]), /denied/);
  assert.deepEqual(bound.write(a, "left", first.revision, change), second);
  assert.equal(store.head(dataContainer("left")), null);

  const recovered = authority(reopen(), initial, { containers: new Map([["left", location()]]) });
  assert.deepEqual(recovered.read(b, "left", first.revision).standing.map(row => row.ref), [original.ref]);
  const latest = recovered.read(b, "left");
  assert.deepEqual(latest.revision, second.revision);
  assert.deepEqual(new Set(latest.standing.map(row => row.ref)), new Set(change.map(item => item.ref)));
});

test("a configured map never falls back to default coordinates", t => {
  const { store, host, initial, b } = fixture(t);
  const { revision } = host.write(b, "right", null, [note(b, "existing")]);
  const containers = new Map([["left", dataContainer("left")]]);
  const bound = authority(store, initial, { containers });
  containers.set("right", dataContainer("right"));
  assert.throws(() => bound.read(b, "right"), /unbound/);
  assert.throws(() => bound.read(b, "right", revision), /unbound/);
  assert.throws(() => bound.write(b, "right", revision, [note(b, "extra")]), /unbound/);
});

test("bindings reject invalid names, malformed coordinates, aliases and governance", t => {
  const { store, initial } = fixture(t);
  const bind = entries => authority(store, initial, { containers: new Map(entries) });
  const pair = dataContainer("left");
  assert.throws(() => authority(store, initial, { containers: {} }), /invalid container map/);
  for (const name of [undefined, 1, "", "\ud800", "é".repeat(129)]) {
    assert.throws(() => bind([[name, pair]]), /invalid container name/);
  }
  for (const value of [undefined, "", [1], new Uint8Array()]) {
    assert.throws(() => bind([["left", { ...pair, source: value }]]), /invalid coordinate/);
    assert.throws(() => bind([["left", { ...pair, boundary: value }]]), /invalid coordinate/);
  }
  assert.throws(() => bind([["left", pair], ["right", structuredClone(pair)]]), /duplicate/);
  assert.throws(() => bind([["left", structuredClone(governance())]]), /reserved/);
});

test("embedded writes authenticate once and share policy, authorship and expected-head checks", t => {
  const { store, initial, embed, heads, a, b, admin } = fixture(t);
  assert.throws(() => embed(null), /authenticator/);
  assert.throws(() => embedded(store, initial, { authenticate: () => a.key }), /container map/);
  const original = note(a, "old"), other = note(b, "other");
  const calls = [];
  const db = embed((...args) => {
    calls.push(args);
    if (args[0] !== "valid") throw new Error("login failed");
    return Buffer.from(a.key);
  });
  assert.deepEqual(Object.keys(db).sort(), ["admit", "evidence", "read", "write"]);
  const { revision } = db.write("valid", "left", null, [original]);
  assert.deepEqual(db.read("valid", "left", revision).existing, [original.ref]);
  assert.deepEqual(calls, [["valid", "write", "left"], ["valid", "read", "left"]]);
  const before = heads();
  assert.throws(() => db.read("expired", "left", revision), /login failed/);
  assert.throws(() => db.write("valid", "left", null, [note(a, "late")]), /head-changed/);
  assert.throws(() => db.write("valid", "left", revision, [note(a, "new"), other]), /wrong author/);
  assert.throws(() => embed(() => b.key).write(null, "left", revision, [other]), /denied/);
  assert.throws(() => embed(() => admin.key).read(null, "left", revision), /denied/);
  for (const invalid of [null, "key", randomBytes(31), Promise.resolve(a.key)]) {
    assert.throws(() => embed(() => invalid).write(null, "left", revision, [original]), /invalid actor/);
  }
  assert.deepEqual(heads(), before);
});

test("embedded selection checks a pin with withdrawals outside the selected refs", t => {
  const { embed, a } = fixture(t);
  const db = embed(() => a.key);
  const old = note(a, "old"), gone = withdraw(a, old), fresh = note(a, "new");
  const first = db.write(null, "left", null, [old]);
  const { revision } = db.write(null, "left", first.revision, [gone, fresh]);
  const read = refs => db.read(null, "left", revision, refs);
  const missing = Array.from({ length: 63 }, () => randomBytes(32));
  assert.deepEqual(read(missing), { existing: [], standing: [] });
  assert.deepEqual(read([old.ref, ...missing]), { existing: [old.ref], standing: [] });
  const all = read();
  assert.deepEqual(new Set(all.existing), new Set([old.ref, gone.ref, fresh.ref]));
  assert.deepEqual(new Set(all.standing.map(row => row.ref)), new Set([gone.ref, fresh.ref]));
  const pin = first.revision.slice(), refs = [old.ref.slice()];
  const mutating = embed(() => {
    pin.fill(0);
    refs[0].fill(0);
    refs.length = 0;
    return a.key;
  });
  assert.deepEqual(mutating.read(null, "left", pin, refs).standing.map(row => row.ref), [old.ref]);
  for (const invalid of [[], null, [randomBytes(31)], [old.ref, Buffer.from(old.ref)], [...missing, old.ref, fresh.ref]]) {
    assert.throws(() => read(invalid), /selection|ref/);
  }
  for (const bad of [undefined, null, randomBytes(31), randomBytes(32)]) {
    assert.throws(() => db.read(null, "left", bad, [old.ref]), /invalid data revision|incomplete/);
  }
});

test("embedded reads require author proof at the pin even for withdrawn bodies", t => {
  const { store, embed, a, b } = fixture(t);
  const db = embed(() => b.key);
  const item = note(a, "unsigned"), gone = withdraw(a, item);
  const { proof } = signAssertion(item.bytes, "co-sign", b);
  const append = items => store.importItems(dataContainer("left"), items).revision;
  const first = append([item.bytes, proof]);
  const second = append([gone.bytes, gone.proof]);
  const last = append([item.proof]);
  for (const pin of [first, second]) {
    assert.throws(() => db.read(null, "left", pin), /missing author proof/);
    assert.throws(() => db.read(null, "left", pin, [item.ref]), /missing author proof/);
  }
  assert.deepEqual(db.read(null, "left", last, [item.ref]), { existing: [item.ref], standing: [] });
});

test("a governance change during embedded authentication invalidates even a historical read", t => {
  const { host, embed, a, b, admin, owners } = fixture(t);
  const { revision } = host.write(a, "left", null, [note(a, "one")]);
  host.write(a, "left", revision, [note(a, "two")]);
  const db = embed(() => {
    host.amend(amendment(admin, host.parent, policy(owners, { sharedReads: false })));
    return b.key;
  });
  assert.throws(() => db.read(null, "left", revision), /unknown governance head/);
  assert.throws(() => embed(() => b.key).read(null, "left", revision), /denied/);
});

test("private withdrawals leave the other owner's shared answer and evidence unchanged", t => {
  const { store, owners, a, b } = fixture(t);
  assert.throws(() => policy(owners, { privateOwners: { left: a.key } }), /ambiguous/);
  const evidence = [];
  const host = authority({
    ...store,
    query(requests, options) {
      const answers = store.query(requests, options);
      evidence.push({ requests: requests.map(encodeRequest), answers });
      return answers;
    },
  }, policy(owners, { privateOwners: { draft: a.key } }));

  function sharedView() {
    evidence.length = 0;
    const answers = [host.read(b, "left"), host.read(b, "right")];
    assert.ok(evidence.length > 0);
    return { answers, evidence: evidence.slice() };
  }

  const shared = note(a, "shared");
  host.write(a, "left", null, [shared]);
  host.write(b, "right", null, [note(b, "sibling")]);
  const before = sharedView();
  assert.deepEqual(before.answers[0].standing.map(row => row.ref), [shared.ref]);
  assert.throws(() => host.read(b, "draft"), /denied/);

  const secret = note(a, "private only");
  let draft = host.write(a, "draft", null, [shared, secret]);
  assert.equal(host.read(a, "draft").standing.length, 2);
  assert.deepEqual(sharedView(), before);

  for (const item of [shared, secret]) {
    const removal = withdraw(a, item);
    draft = host.write(a, "draft", draft.revision, [removal]);
    const refs = host.read(a, "draft").standing.map(row => row.ref);
    assert.ok(!refs.some(ref => Buffer.from(ref).equals(item.ref)));
    assert.ok(refs.some(ref => Buffer.from(ref).equals(removal.ref)));
    assert.deepEqual(sharedView(), before);
  }
  evidence.length = 0;
  assert.throws(() => host.read(b, "draft"), /denied/);
  assert.throws(() => host.write(b, "draft", null, [note(b, "intrusion")]), /denied/);
  assert.deepEqual(evidence, []);
});

test("a withdrawal and replacement commit together at the expected head", t => {
  const { host, heads, a, b } = fixture(t);
  const original = note(a, "old");
  const first = host.write(a, "left", null, [original]);
  const change = [withdraw(a, original), note(a, "new")];
  const second = host.write(a, "left", first.revision, change);
  assert.equal(second.rev, first.rev + 1);
  assert.equal(second.bodiesAdded, 2);
  assert.equal(second.proofsAdded, 2);
  const answer = host.read(b, "left");
  assert.deepEqual(answer.revision, second.revision);
  assert.deepEqual(new Set(answer.standing.map(row => row.ref)), new Set(change.map(item => item.ref)));

  const before = heads();
  assert.throws(() => host.write(a, "left", first.revision, change), /head-changed/);
  assert.throws(() => host.write(a, "left", null, [original]), /head-changed/);
  assert.equal(host.write(a, "left", second.revision, change).created, false);
  assert.deepEqual(heads(), before);
});

test("bad or oversized batches cannot commit a prefix", t => {
  const { host, heads, a, b } = fixture(t);
  const first = note(a, "first");
  const submit = items => host.write(a, "left", null, items);
  assert.throws(() => submit([first, note(b, "other author")]), /wrong author/);
  assert.throws(() => submit([first, { ...note(a, "last"), proof: first.proof }]));
  assert.throws(() => submit([]), /invalid batch size/);
  assert.throws(() => submit(Array(33).fill(first)), /invalid batch size/);
  const big = note(a, "a".repeat(64 * 1024));
  assert.throws(() => submit([first, big, big]), /batch too large/);
  for (const invalid of [undefined, "initial", randomBytes(31)]) {
    assert.throws(() => host.write(a, "left", invalid, [first]), /invalid expected head/);
  }
  assert.deepEqual(heads(), [null, null, null]);
});

test("signing cannot swap batch members or move the expected head", t => {
  const { host, a } = fixture(t);
  const { revision } = host.write(a, "left", null, [note(a, "first")]);
  const items = [note(a, "second"), note(a, "third")];
  const signer = {
    key: a.key,
    sign(message) {
      revision.fill(0);
      items[0].bytes.fill(0);
      items[1] = note(a, "swapped");
      return a.sign(message);
    },
  };
  host.write(signer, "left", revision, items);
  const values = host.read(a, "left").standing.map(row => row.pointers[0].target.value);
  assert.deepEqual(values.sort(), ["first", "second", "third"]);
});

test("an intervening data write makes the whole correction stale at import", t => {
  const { store, host, initial, a } = fixture(t);
  const old = note(a, "old");
  const first = host.write(a, "left", null, [old]);
  const interrupted = authority({
    head: store.head,
    importItems(...args) {
      host.write(a, "left", first.revision, [note(a, "intervening")]);
      return store.importItems(...args);
    },
  }, initial);
  const change = [withdraw(a, old), note(a, "new")];
  assert.throws(() => interrupted.write(a, "left", first.revision, change), /head-changed/);
  const values = host.read(a, "left").standing.map(row => row.pointers[0].target.value);
  assert.deepEqual(values.sort(), ["intervening", "old"]);
});

test("a pin fixes the data revision while current permissions govern access", t => {
  const { host, reopen, initial, owners, a, b, admin } = fixture(t);
  const old = note(a, "old");
  const { revision } = host.write(a, "left", null, [old]);
  const before = host.read(b, "left");
  host.write(a, "left", revision, [withdraw(a, old), note(a, "new")]);
  assert.notDeepEqual(host.read(b, "left"), before);
  assert.deepEqual(host.read(b, "left", revision), before);
  const mutable = revision.slice();
  const signer = {
    key: b.key,
    sign(message) {
      mutable.fill(0);
      return b.sign(message);
    },
  };
  assert.deepEqual(host.read(signer, "left", mutable), before);

  const restricted = policy(owners, { sharedReads: false, administrators: [admin.key] });
  const revoke = amendment(admin, host.parent, restricted);
  const reader = {
    key: b.key,
    sign(message) {
      host.amend(revoke);
      return b.sign(message);
    },
  };
  assert.throws(() => host.read(reader, "left", revision), /denied/);
  assert.throws(() => host.read(b, "left", randomBytes(32)), /denied/);
  const recovered = authority(reopen(), initial);
  assert.throws(() => recovered.read(b, "left", revision), /denied/);
  assert.deepEqual(recovered.read(a, "left", revision), before);
  recovered.amend(amendment(admin, recovered.parent, initial));
  assert.deepEqual(recovered.read(b, "left", revision), before);
});

test("missing, foreign and malformed pins never fall back to the latest data", t => {
  const { host, a, b } = fixture(t);
  const { revision } = host.write(a, "left", null, [note(a, "one")]);
  assert.throws(() => host.read(b, "right", revision), /incomplete/);
  host.write(b, "right", null, [note(b, "two")]);
  for (const pin of [revision, randomBytes(32), host.pin]) {
    assert.throws(() => host.read(b, "right", pin), /incomplete/);
  }
  for (const pin of [null, randomBytes(31), { revision }]) {
    assert.throws(() => host.read(b, "right", pin), /invalid data revision/);
  }
});

test("the admitting key signs the destination, parent and ordered sources without taking authorship", t => {
  const { host, owners, admin, a, b, heads, embed } = fixture(t);
  const first = note(b, "one"), second = note(b, "two");
  const bundle = admission(a, "left", null, [first, second]);
  assert.throws(() => host.admit(a, "left", null, bundle), /denied/);
  const rules = policy(owners, { admissions: true, history: true, administrators: [admin.key] });
  host.amend(amendment(admin, host.parent, rules));
  const before = heads();
  assert.throws(() => host.write(a, "left", null, bundle), /wrong author/);
  assert.throws(() => host.admit(b, "left", null, admission(b, "left", null, [first])), /denied/);
  for (const bad of [
    [bundle[0]], [bundle[0], second, first], [bundle[0], first],
    admission(b, "left", null, [first]), admission(a, "right", null, [first]),
    admission(a, "left", randomBytes(32), [first]),
    [bundle[0], first, { bytes: second.bytes, proof: first.proof }],
  ]) assert.throws(() => host.admit(a, "left", null, bad));
  assert.deepEqual(heads(), before);

  const db = embed(user => user.key);
  const { revision } = db.admit(a, "left", null, bundle);
  assert.throws(() => host.admit(a, "left", null, bundle), /head-changed/);
  const { standing } = db.read(b, "left", revision);
  assert.equal(standing.length, 3);
  const receipt = standing.find(row => row.pointers[0].role === "loam.admission");
  assert.deepEqual(receipt.author, a.key);
  assert.deepEqual(receipt.pointers.slice(2).map(p => p.target.address), [first.ref, second.ref]);
  assert.equal(standing.filter(row => isDeepStrictEqual(row.author, b.key)).length, 2);
  assert.deepEqual(db.evidence(b, "left", revision, first.ref), { bytes: first.bytes, proof: first.proof });
  assert.equal(host.evidence(a, "left", revision, note(b, "absent").ref), null);
  assert.throws(() => host.evidence(a, "right", revision, first.ref));
  assert.throws(() => host.evidence(a, "left", undefined, first.ref));
  host.amend(amendment(admin, host.parent, policy(owners)));
  assert.throws(() => db.evidence(a, "left", revision, first.ref), /unknown governance head/);
  assert.throws(() => host.evidence(a, "left", revision, first.ref), /denied/);
});

test("read signed evidence even when no revision contained a standing replacement", t => {
  const { store, owners, a, b, reopen } = fixture(t);
  const rules = policy(owners, { history: true });
  const host = authority(store, rules);
  const original = note(a, "unknown");
  const change = signed(a, [{ role: "replaces", context: null, target: { kind: "ref", address: original.ref } }]);
  const before = host.write(a, "left", null, [original]);
  const after = host.write(a, "left", before.revision, [change, withdraw(a, change)]);
  const reader = authority(reopen(), rules);
  assert.equal(reader.evidence(b, "left", before.revision, change.ref), null);
  assert.deepEqual(reader.evidence(b, "left", after.revision, change.ref), { bytes: change.bytes, proof: change.proof });
  assert.equal(reader.read(b, "left").standing.some(row => isDeepStrictEqual(row.ref, change.ref)), false);
  assert.throws(() => reader.admit(a, "left", after.revision, admission(a, "left", after.revision, [note(b, "new")])), /denied/);
});

test("absence, unsigned evidence and a later proof give different answers", t => {
  const { store, owners, a, b } = fixture(t);
  const host = authority(store, policy(owners, { history: true }));
  const x = note(a, "later");
  const before = store.importItems(dataContainer("left"), [x.bytes]);
  const after = store.importItems(dataContainer("left"), [x.proof]);
  assert.throws(() => host.evidence(b, "left", before.revision, x.ref), /missing author proof/);
  assert.deepEqual(host.evidence(b, "left", after.revision, x.ref), { bytes: x.bytes, proof: x.proof });
});

test("a clean fixture rebuild drops a target and keeps the bystander's signed evidence", t => {
  const dir = mkdtempSync(join(tmpdir(), "loam-dispose-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = mkdtempSync(join(dir, "source-"));
  const a = key(), rules = policy({ field: a.key }, { history: true });
  const marker = randomBytes(32).toString("hex");
  const target = note(a, marker), bystander = note(a, "keep");
  const source = localStore(join(old, "data.sqlite"));
  let kept;
  try {
    const host = authority(source, rules);
    const { revision } = host.write(a, "field", null, [target, bystander]);
    kept = host.evidence(a, "field", revision, bystander.ref);
  } finally { source.close(); }
  assert(readFileSync(join(old, "data.sqlite")).includes(marker));

  const path = join(dir, "fresh.sqlite");
  const fresh = localStore(path);
  let pin;
  try { pin = authority(fresh, rules).write(a, "field", null, [kept]).revision; }
  finally { fresh.close(); }
  const check = localStore(path, { create: false });
  try {
    const reader = authority(check, rules);
    assert.equal(reader.evidence(a, "field", pin, target.ref), null);
    assert.deepEqual(reader.evidence(a, "field", pin, bystander.ref), kept);
  } finally { check.close(); }
  rmSync(old, { recursive: true });
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, name));
    for (const removed of [marker, target.ref, target.proof]) assert(!bytes.includes(removed));
  }
});
