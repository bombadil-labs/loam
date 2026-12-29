import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localSigner, signAssertion } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { authority, dataContainer, signed } from "./authority.js";
import { policy } from "./policy.js";

const key = () => localSigner(randomBytes(32));
const note = (signer, value) => signed(signer, [
  { role: "note", context: null, target: { kind: "text", value } },
]);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "loam-"));
  const store = localStore(join(dir, "local.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = key(), b = key(), admin = key();
  const owners = { left: a.key, right: b.key };
  const host = authority(store, policy(owners));
  const heads = () => ["left", "right"].map(name => store.head(dataContainer(name)));
  return { store, host, heads, owners, a, b, admin };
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
  assert.deepEqual(heads(), [null, null]);
});

test("changing only the pinned program makes reads owner-only", t => {
  const { store, host, owners, a, b } = fixture(t);
  host.write(a, "left", note(a, "one"));
  const restricted = authority(store, policy(owners, { sharedReads: false }));
  assert.notDeepEqual(host.pin, restricted.pin);
  assert.deepEqual(restricted.read(a, "left"), host.read(b, "left"));
  assert.throws(() => restricted.read(b, "left"), /denied/);
});
