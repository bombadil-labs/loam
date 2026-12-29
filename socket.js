import { once } from "node:events";
import { lstatSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { challenge, signed } from "./authority.js";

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

function validName(name) {
  requireValid(typeof name === "string" && name.isWellFormed() && name.length && Buffer.byteLength(name) <= 256);
}

// One JSON document per direction, terminated by a half-close. The server
// prefixes its reply with a fixed 64-byte hex nonce to start the exchange.
async function receive(socket, limit, onNonce) {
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
  return frame.subarray(0, used);
}

function deadline(socket) {
  const timer = setTimeout(() => socket.destroy(new Error("socket timeout")), 5000);
  socket.on("error", () => socket.destroy());
  socket.once("close", () => clearTimeout(timer));
}

function dispatch(session, frame) {
  const args = JSON.parse(frame.toString());
  requireValid(Array.isArray(args) && args.length === 5 && frame.equals(Buffer.from(JSON.stringify(args))));
  const [op, name, pin, key, proof] = args;
  requireValid(op === "read");
  validName(name);
  const credentials = { key: binary(key, 32), proof: binary(proof, 167) };
  return session.read(credentials, name, pin === null ? undefined : binary(pin, 32));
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
      const frame = await receive(socket, requestLimit);
      const result = dispatch(session, frame);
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
  return {
    async read(signer, name, pin) {
      validName(name);
      requireValid(pin === undefined || (pin instanceof Uint8Array && pin.length === 32));
      const requested = pin && new Uint8Array(pin);
      const socket = createConnection({ path: privatePath(path), allowHalfOpen: true });
      deadline(socket);
      try {
        const reply = await receive(socket, replyLimit, nonce => {
          const { proof } = signed(signer, challenge(nonce, "read", name, requested));
          const args = ["read", name, requested ? hex(requested) : null, hex(signer.key), hex(proof)];
          socket.end(JSON.stringify(args));
        });
        const result = JSON.parse(reply.toString(), decode);
        if (!Array.isArray(result) || result.length !== 2 || result[0] !== "ok") throw new Error("refused");
        requireValid(reply.equals(Buffer.from(JSON.stringify(result, encode))));
        return result[1];
      } finally {
        socket.destroy();
      }
    },
  };
}
