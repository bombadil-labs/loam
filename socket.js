import { once } from "node:events";
import { lstatSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { batch, challenge, isContainerName, readPin, signed } from "./authority.js";

const requestLimit = 320 * 1024;
const replyLimit = 1024 * 1024;
const hex = bytes => Buffer.from(bytes).toString("hex");

function requireValid(ok) {
  if (!ok) throw new Error("invalid request or response");
}

function privatePath(path) {
  requireValid(process.platform !== "win32" && typeof path === "string" && isAbsolute(path) && resolve(path) === path &&
    path.isWellFormed() && !path.includes("\0") && Buffer.byteLength(path) <= 100);
  const dir = lstatSync(dirname(path));
  requireValid(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o777) === 0o700);
  return path;
}

function binary(text, size) {
  requireValid(typeof text === "string" && (size === undefined || text.length === size * 2));
  const bytes = Buffer.from(text, "hex");
  requireValid(hex(bytes) === text);
  return new Uint8Array(bytes);
}

// One JSON document per direction, terminated by a half-close. The server
// prefixes its reply with a fixed 64-byte hex nonce to start the exchange.
async function receive(socket, limit, onNonce) {
  const revive = onNonce ? decode : undefined;
  const frame = Buffer.allocUnsafe(limit);
  let used = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    requireValid(used + chunk.length <= (onNonce ? 64 : limit));
    used += chunk.copy(frame, used);
    if (onNonce && used === 64) {
      const nonce = frame.toString("utf8", 0, used);
      binary(nonce, 32);
      onNonce(nonce);
      onNonce = undefined;
      used = 0;
    }
  }
  requireValid(!onNonce && used > 0);
  const args = JSON.parse(frame.toString("utf8", 0, used), revive);
  requireValid(Array.isArray(args) && frame.subarray(0, used).equals(Buffer.from(JSON.stringify(args, encode))));
  return args;
}

function deadline(socket) {
  const timer = setTimeout(() => socket.destroy(new Error("socket timeout")), 5000);
  socket.on("error", () => socket.destroy());
  socket.once("close", () => clearTimeout(timer));
}

function dispatch(session, args) {
  const [op, name, pin, key, proof, items] = args;
  requireValid(isContainerName(name));
  const credentials = { key: binary(key, 32), proof: binary(proof, 167) };
  const revision = pin === null ? null : binary(pin, 32);
  if (op === "read" && args.length === 5) return session.read(credentials, name, revision ?? undefined);
  if (op === "evidence" && args.length === 6) return session.evidence(credentials, name, revision, binary(items, 32));
  requireValid((op === "write" || op === "admit") && args.length === 6 && Array.isArray(items));
  const claims = items.map(pair => {
    requireValid(Array.isArray(pair) && pair.length === 2);
    return { bytes: binary(pair[0]), proof: binary(pair[1], 167) };
  });
  return session[op](credentials, name, revision, claims);
}

function encode(_key, value) {
  if (value instanceof Uint8Array) return { $bytes: hex(value) };
  if (typeof value === "bigint") return { $int: value.toString() };
  return value;
}

function decode(_key, value) {
  if (value?.$bytes !== undefined) return binary(value.$bytes);
  if (value?.$int !== undefined) return BigInt(value.$int);
  return value;
}

export async function listen(host, path) {
  const server = createServer({ allowHalfOpen: true }, async socket => {
    deadline(socket);
    try {
      const session = host.session();
      socket.write(session.nonce);
      const result = dispatch(session, await receive(socket, requestLimit));
      const reply = Buffer.from(JSON.stringify(["ok", result], encode));
      requireValid(reply.length <= replyLimit);
      socket.end(reply);
    } catch {
      if (socket.writable) socket.end('["refused"]');
    }
  });
  server.maxConnections = 8;
  server.listen({ path: privatePath(path) });
  await once(server, "listening");
  return { close: () => new Promise(resolve => server.close(resolve)) };
}

export function client(path) {
  async function exchange(signer, op, name, revision, claims, selected) {
    requireValid(isContainerName(name));
    const socket = createConnection({ path: privatePath(path), allowHalfOpen: true });
    deadline(socket);
    try {
      const result = await receive(socket, replyLimit, nonce => {
        const { proof } = signed(signer, challenge(nonce, op, name, revision, claims, selected));
        const args = [op, name, revision ? hex(revision) : null, hex(signer.key), hex(proof)];
        if (selected) args.push(hex(selected));
        if (claims) args.push(claims.map(item => [hex(item.bytes), hex(item.proof)]));
        const frame = Buffer.from(JSON.stringify(args));
        requireValid(frame.length <= requestLimit);
        socket.end(frame);
      });
      if (result.length !== 2 || result[0] !== "ok") throw new Error("refused");
      return result[1];
    } finally {
      socket.destroy();
    }
  }

  return {
    async read(signer, name, pin) {
      return exchange(signer, "read", name, readPin(pin));
    },
    async evidence(signer, name, pin, ref) {
      if (!pin || !ref) throw new Error("pin and ref required");
      return exchange(signer, "evidence", name, readPin(pin), undefined, readPin(ref));
    },
    async admit(signer, name, expectedHead, items) {
      const { expected, claims } = batch(expectedHead, items);
      return exchange(signer, "admit", name, expected, claims);
    },
    async write(signer, name, expectedHead, items) {
      const { expected, claims } = batch(expectedHead, items);
      return exchange(signer, "write", name, expected, claims);
    },
  };
}
