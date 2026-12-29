import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localSigner, signAssertion } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { amendment, authority, dataContainer, governance, signed } from "./authority.js";
import { policy } from "./policy.js";

const key = () => localSigner(randomBytes(32));
const note = (signer, value) => signed(signer, [
  { role: "note", context: null, target: { kind: "text", value } },
]);

function fixture(t, ...otherAdmins) {
  const dir = mkdtempSync(join(tmpdir(), "loam-"));
  const store = localStore(join(dir, "local.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = key(), b = key(), admin = key();
  const owners = { left: a.key, right: b.key };
  const initial = policy(owners, { administrators: [admin.key, ...otherAdmins] });
  const host = authority(store, initial);
  const heads = () => [dataContainer("left"), dataContainer("right"), governance()].map(store.head);
  return { store, host, heads, owners, a, b, admin, initial };
}

test("each owner writes their own container and reads both", t => {
  const { host, heads, a, b, admin } = fixture(t);
  const left = note(a, "one"), right = note(b, "two");
  assert.deepEqual(host.read(a, "right"), { revision: null, standing: [] });
  host.write(a, "left", left);
  host.write(b, "right", right);
  for (const reader of [a, b]) {
    assert.deepEqual(host.read(reader, "left").standing.map(row => row.ref), [left.ref]);
    assert.deepEqual(host.read(reader, "right").standing.map(row => row.ref), [right.ref]);
  }
  const before = heads();
  assert.throws(() => host.write(a, "right", note(a, "extra")), /denied/);
  assert.throws(() => host.write(b, "left", note(b, "extra")), /denied/);
  assert.throws(() => host.read(admin, "left"), /denied/);
  assert.throws(() => host.write(admin, "left", note(admin, "extra")), /denied/);
  assert.throws(() => host.read(a, "unknown"), /denied/);
  assert.deepEqual(heads(), before);
});

test("a valid body alone, a co-signature and a false caller key confer no access", t => {
  const { host, heads, a, b } = fixture(t);
  const item = note(a, "one");
  const { proof } = signAssertion(item.bytes, "co-sign", b);
  assert.throws(() => host.write(b, "left", item), /wrong author/);
  assert.throws(() => host.write(b, "right", { ...item, proof }), /author signature/);
  assert.throws(() => host.read({ key: a.key, sign: key().sign }, "left"));
  assert.deepEqual(heads(), [null, null, null]);
});

test("changing only the pinned program makes reads owner-only", t => {
  const { store, host, owners, a, b, admin } = fixture(t);
  host.write(a, "left", note(a, "one"));
  const restricted = authority(store, policy(owners, { sharedReads: false, administrators: [admin.key] }));
  assert.notDeepEqual(host.pin, restricted.pin);
  assert.deepEqual(restricted.read(a, "left"), host.read(b, "left"));
  assert.throws(() => restricted.read(b, "left"), /denied/);
});

test("the current program decides a self-grant, even if the proposed program would allow it", t => {
  const { host, heads, a, b, admin } = fixture(t);
  host.write(a, "left", note(a, "one"));
  host.write(b, "right", note(b, "two"));
  const before = heads();
  const parent = host.parent;
  const takeover = policy({ left: a.key, right: a.key }, { administrators: [a.key] });
  const extra = note(a, "extra");

  assert.throws(() => host.amend(amendment(a, parent, takeover)), /denied/);
  assert.throws(() => host.write(a, "right", extra), /denied/);
  assert.equal(host.parent, parent);
  assert.deepEqual(heads(), before);

  // Same parent and proposed bytes, authorized by the current administrator.
  host.amend(amendment(admin, parent, takeover));
  assert.notEqual(host.parent, parent);
  assert.deepEqual(heads().slice(0, 2), before.slice(0, 2));
  assert.equal(heads()[2].rev, 1);
  host.write(a, "right", extra);
  assert.throws(() => host.write(b, "right", note(b, "extra")), /denied/);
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
  assert.throws(() => host.write(signer, "left", note(a, "one")), /denied/);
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
  host.write(a, "left", note(a, "one"));
  host.write(b, "right", note(b, "two"));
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
  assert.throws(() => stale.write(a, "left", note(a, "extra")), /unknown governance head/);
  assert.throws(() => host.write(a, "right", note(a, "extra")), /denied/);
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
