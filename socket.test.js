import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localSigner } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { amendment, authority, challenge, signed } from "./authority.js";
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
