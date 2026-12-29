// Two field notebooks, one local socket. Only the host opens SQLite.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { localSigner } from "rhizomatic/algebra";
import { localStore } from "rhizomatic/store";
import { amendment, authority, signed } from "./authority.js";
import { policy } from "./policy.js";
import { client, listen } from "./socket.js";

export async function notebooks() {
  const mira = localSigner(randomBytes(32));
  const jo = localSigner(randomBytes(32));
  const admin = localSigner(randomBytes(32));
  const owners = { marsh: mira.key, meadow: jo.key };
  const rules = sharedReads => policy(owners, { sharedReads, administrators: [admin.key] });
  const count = value => signed(mira, [
    { role: "herons", context: null, target: { kind: "text", value } },
  ]);

  const dir = mkdtempSync("/tmp/loam-");
  const path = dir + "/field.sock";
  let store, service;
  try {
    store = localStore(dir + "/field.sqlite");
    const host = authority(store, rules(true));
    service = await listen(host, path);
    const db = client(path);

    // Mira keeps a pin to the original and corrects the count in one write.
    const first = count("4");
    const { revision } = await db.write(mira, "marsh", null, [first]);
    const withdrawal = signed(mira, [
      { role: "negates", context: null, target: { kind: "ref", address: first.ref } },
    ]);
    await db.write(mira, "marsh", revision, [withdrawal, count("7")]);

    async function read(reader, pin) {
      const { standing } = await db.read(reader, "marsh", pin);
      const counts = standing.flatMap(item => item.pointers).filter(p => p.role === "herons");
      assert.equal(counts.length, 1);
      return counts[0].target.value;
    }
    const row = async (name, reader, access) =>
      [name, access, await read(reader, revision), await read(reader)];
    const results = [await row("Mira", mira, "Shared"), await row("Jo", jo, "Shared")];

    // The old program must accept the new one. No data item changes.
    host.amend(amendment(admin, host.parent, rules(false)));
    results.push(await row("Mira", mira, "Owner only"));
    for (const pin of [revision, undefined]) {
      // The socket deliberately gives no reason. Confirm the cause on the host.
      assert.throws(() => host.read(jo, "marsh", pin), /denied/);
      await assert.rejects(db.read(jo, "marsh", pin), /refused/);
    }
    return [...results, ["Jo", "Owner only", "Denied", "Denied"]];
  } finally {
    await service?.close();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  console.table((await notebooks()).map(([Reader, Access, Original, Corrected]) =>
    ({ Reader, Access, Original, Corrected })));
}
