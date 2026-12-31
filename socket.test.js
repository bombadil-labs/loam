import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecutionLimit, localSigner } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { admission, amendment, authority, challenge, signed } from "./authority.js";
import { policy } from "./policy.js";
import { client, listen } from "./socket.js";

const key = () => localSigner(randomBytes(32));
const hex = bytes => Buffer.from(bytes).toString("hex");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "loam-"));
  const path = join(dir, "service.sock");
  const store = localStore(join(dir, "data.sqlite"));
  const a = key(), b = key(), admin = key();
  const owners = { left: a.key, right: b.key };
  const host = authority(store, policy(owners, { administrators: [admin.key] }));
  const db = client(path);
  let service;
  t.after(async () => {
    await service?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, path, host, db, owners, a, b, admin, async start() { service = await listen(host, path); } };
}

test("socket reads preserve exact data and apply the current program after signing", async t => {
  const { start, host, db, owners, a, b, admin } = fixture(t);
  await start();
  assert.deepEqual(await db.read(a, "left"), { revision: null, standing: [] });
  const item = signed(a, [
    { role: "ratio", context: null, target: { kind: "number", numerator: 2n ** 80n, denominator: 3n } },
    { role: "blob", context: null, target: { kind: "bytes", media: "text/plain", contents: randomBytes(16) } },
  ]);
  const { revision } = host.write(a, "left", null, [item]);
  const original = host.read(a, "left");
  const removal = signed(a, [{ role: "negates", context: null, target: { kind: "ref", address: item.ref } }]);
  host.write(a, "left", revision, [removal]);
  assert.deepEqual(await db.read(b, "left"), host.read(a, "left"));
  assert.deepEqual(await db.read(b, "left", revision), original);
  await assert.rejects(db.read(b, "right", revision), /refused/);
  const revoke = amendment(admin, host.parent, policy(owners, { sharedReads: false }));
  const reader = { key: b.key, sign(message) { host.amend(revoke); return b.sign(message); } };
  await assert.rejects(db.read(reader, "left", revision), /refused/);
  await assert.rejects(db.read(b, "left"), /refused/);
  assert.deepEqual(await db.read(a, "left", revision), original);
});

async function exchange(path, request) {
  const socket = createConnection({ path });
  let response = "";
  for await (const chunk of socket) {
    response += chunk.toString();
    if (response.length === 64) socket.end(request(response));
  }
  return response.slice(64);
}

test("one signed request per nonce, with no fallback operation or diagnostic leak", async t => {
  const { start, path, a } = fixture(t);
  await start();
  const args = nonce => ["read", "left", null, hex(a.key), hex(signed(a, challenge(nonce, "read", "left")).proof)];
  let prior;
  const answer = await exchange(path, nonce => (prior = JSON.stringify(args(nonce))));
  assert.equal(JSON.parse(answer)[0], "ok");
  for (const bad of [
    () => prior,
    nonce => JSON.stringify(args(nonce).with(1, "right")),
    nonce => JSON.stringify(args(nonce).with(2, hex(randomBytes(32)))),
    nonce => JSON.stringify(args(nonce).with(0, "amend")),
    nonce => JSON.stringify([...args(nonce), 0]),
    nonce => JSON.stringify(args(nonce)) + "\n{}",
    () => "x".repeat(320 * 1024 + 1),
  ]) assert.equal(await exchange(path, bad), '["refused"]');
});

test("reject unsafe paths and refuse to sign an arbitrary server challenge", async t => {
  const { dir, path, host, db, a } = fixture(t);
  await assert.rejects(listen(host, 8080));
  chmodSync(dir, 0o755);
  await assert.rejects(listen(host, path));
  await assert.rejects(db.read(a, "left"));
  chmodSync(dir, 0o700);
  const fake = createServer(socket => socket.end("x".repeat(65)));
  fake.listen(path);
  await once(fake, "listening");
  try {
    const sign = t.mock.fn(a.sign);
    await assert.rejects(db.read({ key: a.key, sign }, "left"));
    assert.equal(sign.mock.callCount(), 0);
  } finally {
    fake.close();
  }
});

test("oversized replies fail as a whole and the service still answers", async t => {
  const { start, db, host, a, b } = fixture(t);
  await start();
  let head = null;
  for (const prefix of ["one", "two"]) {
    const target = { kind: "text", value: prefix + "\0".repeat(100 * 1024) };
    const item = signed(a, [{ role: "note", context: null, target }]);
    head = host.write(a, "left", head, [item]).revision;
  }
  await assert.rejects(db.read(b, "left"), /refused/);
  assert.deepEqual(await db.read(b, "right"), { revision: null, standing: [] });
});

const note = (signer, value) => signed(signer, [
  { role: "note", context: null, target: { kind: "text", value } },
]);

test("a socket correction takes one revision and competing writers cannot both win", async t => {
  const { start, db, a, b } = fixture(t);
  await start();
  const old = note(a, "old");
  const first = await db.write(a, "left", null, [old]);
  const removal = signed(a, [{ role: "negates", context: null, target: { kind: "ref", address: old.ref } }]);
  const change = [removal, note(a, "replacement")];
  const expected = first.revision.slice();
  const pending = db.write(a, "left", expected, change);
  expected.fill(0);
  change[1].bytes.fill(0);
  const second = await pending;
  assert.equal(second.rev, 2);
  assert.equal(second.bodiesAdded, 2);
  const current = await db.read(b, "left");
  assert.deepEqual(current.revision, second.revision);
  assert.deepEqual(new Set(current.standing.map(row => row.ref)), new Set(change.map(item => item.ref)));
  assert.deepEqual((await db.read(b, "left", first.revision)).standing[0].ref, old.ref);

  const attempts = await Promise.allSettled(["one", "two"].map(value =>
    db.write(a, "left", second.revision, [note(a, value)])));
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await db.read(b, "left")).standing.length, 3);
});

test("a changed batch, mixed authors or governance change during signing leaves no prefix", async t => {
  const { start, path, host, db, a, b, admin } = fixture(t);
  await start();
  const items = [note(a, "one"), note(a, "two")];
  const swapped = await exchange(path, nonce => {
    const { proof } = signed(a, challenge(nonce, "write", "left", null, items));
    const pairs = items.map(item => [hex(item.bytes), hex(item.proof)]);
    return JSON.stringify(["write", "left", null, hex(a.key), hex(proof), pairs.reverse()]);
  });
  assert.equal(swapped, '["refused"]');
  await assert.rejects(db.write(a, "left", null, [items[0], note(b, "other")]), /refused/);
  await assert.rejects(db.write(a, "right", null, items), /refused/);
  const change = amendment(admin, host.parent, policy({ left: b.key, right: b.key }));
  const writer = { key: a.key, sign(message) { host.amend(change); return a.sign(message); } };
  await assert.rejects(db.write(writer, "left", null, items), /refused/);
  assert.equal((await db.read(b, "left")).revision, null);
  assert.equal((await db.read(b, "right")).revision, null);
});

test("32 signed items totaling exactly 128 KiB fit the socket frame", async t => {
  const { start, db, a } = fixture(t);
  await start();
  const items = Array.from({ length: 31 }, (_, i) => note(a, String(i)));
  const blob = size => signed(a, [{
    role: "blob", context: null,
    target: { kind: "bytes", media: "application/octet-stream", contents: new Uint8Array(size) },
  }]);
  const size = batch => batch.reduce((sum, item) => sum + item.bytes.length + item.proof.length, 0);
  const padding = 128 * 1024 - size([...items, blob(65536)]) + 65536;
  const full = [...items, blob(padding)];
  assert.equal(size(full), 128 * 1024);
  await assert.rejects(db.write(a, "left", null, [...items, blob(padding + 1)]), /batch too large/);
  const result = await db.write(a, "left", null, full);
  assert.equal(result.bodiesAdded, 32);
  assert.equal((await db.read(a, "left")).standing.length, 32);
});

test("a socket read refuses 2,049 standing keys and can still read the 2,048-key pin", async t => {
  const { start, host, db, a, b } = fixture(t);
  await start();
  let pin = null;
  for (let i = 0; i < 2048; i += 32) {
    const batch = Array.from({ length: 32 }, (_, j) => note(a, String(i + j)));
    pin = host.write(a, "left", pin, batch).revision;
  }
  host.write(a, "left", pin, [note(a, "extra")]);
  await assert.rejects(db.read(b, "left"), /refused/);
  assert.equal((await db.read(b, "left", pin)).standing.length, 2048);
  assert.equal(host.read(b, "left").standing.length, 2049);
});

test("the query output limit applies before socket reply encoding", async t => {
  const { start, host, db, a, b } = fixture(t);
  await start();
  const large = i => note(a, String(i).repeat(110_000));
  let pin = null;
  for (let i = 0; i < 9; i++) pin = host.write(a, "left", pin, [large(i)]).revision;
  host.write(a, "left", pin, [large(9)]);

  const session = host.session();
  const { proof } = signed(b, challenge(session.nonce, "read", "left"));
  assert.throws(() => session.read({ key: b.key, proof }, "left"), ExecutionLimit);
  await assert.rejects(db.read(b, "left"), /refused/);
  assert.equal((await db.read(b, "left", pin)).standing.length, 9);
  assert.equal(host.read(b, "left").standing.length, 10);
});

test("socket admissions and evidence require fresh, distinct permissions", async t => {
  const { a, b, db, start, host, owners, admin } = fixture(t);
  await start();
  const item = note(a, "carried");
  const bundle = admission(b, "right", null, [item]);
  await assert.rejects(db.admit(b, "right", null, bundle), /refused/);
  const allow = history => policy(owners, { admissions: true, history, administrators: [admin.key] });
  host.amend(amendment(admin, host.parent, allow(false)));
  const { revision } = await db.admit(b, "right", null, bundle);
  await assert.rejects(db.evidence(a, "right", revision, item.ref), /refused/);
  host.amend(amendment(admin, host.parent, allow(true)));
  assert.deepEqual(await db.evidence(b, "right", revision, item.ref), { bytes: item.bytes, proof: item.proof });
  const session = host.session();
  const proof = signed(b, challenge(session.nonce, "evidence", "right", revision, [], item.ref)).proof;
  assert.throws(() => session.evidence({ key: b.key, proof }, "right", revision, bundle[0].ref));
  const gone = signed(a, [{ role: "negates", context: null, target: { kind: "ref", address: item.ref } }]);
  const updated = await db.admit(b, "right", revision, admission(b, "right", revision, [gone]));
  const current = await db.read(b, "right");
  assert(!current.standing.some(row => hex(row.ref) === hex(item.ref)));
  assert.deepEqual(await db.evidence(b, "right", updated.revision, item.ref), { bytes: item.bytes, proof: item.proof });
});
