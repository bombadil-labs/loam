import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_LIMITS, GENERATION, PROFILE, checkProgram, decodeAssertion, encodeAssertion, makeValue,
  programInterface, programPin, runProgramObserved, runResult, signAssertion, verifyProof,
} from "rhizomatic/algebra";
import { sha256 } from "rhizomatic/assertion";
import { programImportCount } from "rhizomatic/program";
import { storeStanding } from "rhizomatic/store";
import { compareValues } from "rhizomatic/value";
import { requests, rootInterface } from "./policy.js";

function checked(result) {
  if (!result.ok) throw new Error(result.reason);
  return result;
}

function assertion(author, pointers) {
  return checked(encodeAssertion({
    generation: GENERATION, profile: PROFILE, author,
    authored: null, lower: null, upper: null, pointers,
  }));
}

export function signed(signer, pointers) {
  const { bytes, ref } = assertion(signer.key, pointers);
  return { bytes, ref, proof: checked(signAssertion(bytes, "author", signer)).proof };
}

// Snapshot caller-owned bytes once. Only the proof establishes the author and Ref.
function verified({ bytes, proof }, remaining = Infinity) {
  if (!(bytes instanceof Uint8Array && proof instanceof Uint8Array)) throw new Error("invalid item");
  if (bytes.byteLength + proof.byteLength > remaining) throw new Error("batch too large");
  bytes = new Uint8Array(bytes);
  proof = new Uint8Array(proof);
  const { supportsAuthor, signer, ref } = checked(verifyProof(bytes, proof));
  if (!supportsAuthor) throw new Error("author signature required");
  return { bytes, proof, signer, ref };
}

const container = (source, name) => ({ source: Buffer.from(source), boundary: Buffer.from(name) });
export const dataContainer = name => container("data", name);
export const governance = () => container("loam", "root");

function replacement(parent, program) {
  return [
    { role: "loam.parent", context: null, target: { kind: "text", value: parent } },
    { role: "loam.program", context: null, target: { kind: "bytes", media: "application/cbor", contents: program } },
  ];
}

export function amendment(signer, parent, program) {
  return signed(signer, replacement(parent, program));
}

function root(program) {
  const { plan } = checked(checkProgram(program));
  if (programImportCount(plan) || !isDeepStrictEqual(programInterface(plan), rootInterface)) {
    throw new Error("incompatible root");
  }
  return plan;
}

const hex = bytes => Buffer.from(bytes).toString("hex");

function copyRevision(bytes, label) {
  if (!(bytes instanceof Uint8Array && bytes.length === 32)) throw new Error(`invalid ${label}`);
  return new Uint8Array(bytes);
}

// Require one new standing amendment with author proof at each revision.
// A later signature cannot make an earlier unsigned amendment acceptable.
function* history(store) {
  const container = governance();
  const count = store.head(container)?.rev ?? 0;
  const seen = new Set();
  for (let rev = 1; rev <= count; rev++) {
    const at = store.revision(container, rev);
    if (!at) throw new Error("missing governance revision");
    const scope = { store, container, revision: at.revision };
    const { standing, existing } = checked(storeStanding({ ...scope, all: true }));
    const added = standing.filter(row => !seen.has(hex(row.ref)));
    if (existing.length !== rev || standing.length !== rev || added.length !== 1) {
      throw new Error("invalid governance history");
    }
    const [change] = added;
    const refs = [change.ref];
    const { signed } = checked(storeStanding({ ...scope, refs, checkSigned: refs }));
    if (!signed.has(hex(change.ref))) throw new Error("unsigned amendment");
    seen.add(hex(change.ref));
    yield { change, revision: at.revision };
  }
}

export function challenge(nonce, action, name, expected, claims = []) {
  const challenge = [
    { role: `loam.${action}`, context: null, target: { kind: "text", value: name } },
    { role: "nonce", context: null, target: { kind: "text", value: nonce } },
  ];
  if (expected !== undefined) {
    const value = expected === null ? "initial" : hex(expected);
    challenge.push({ role: "revision", context: null, target: { kind: "text", value } });
  }
  for (const { ref, proof } of claims) {
    challenge.push({ role: "item", context: hex(sha256(proof)), target: { kind: "ref", address: ref } });
  }
  return challenge;
}

function localActor(signer, ...args) {
  const pointers = challenge(randomBytes(32).toString("hex"), ...args);
  return verified(signed(signer, pointers)).signer;
}

// A single writer owns the store. Only accepted amendments advance this head.
export function authority(store, program) {
  let plan = root(program);
  let revision = null;

  const parent = () => `${hex(programPin(plan))}@${revision ? hex(revision) : "initial"}`;

  function checkHead() {
    const observed = store.head(governance())?.revision ?? null;
    if (!isDeepStrictEqual(observed, revision)) throw new Error("unknown governance head");
  }

  function enforce(actor, action, name) {
    const { value } = checked(makeValue(requests, [[
      ["actor", { kind: "key", key: actor }],
      ["action", { kind: "text", value: action }],
      ["container", { kind: "text", value: name }],
    ]]));
    const { run } = checked(runProgramObserved(plan, [["request", value]], ["allow"],
      "answer", null, [], [], [], decision => decision.kind === "execution"));
    const answer = runResult(run, 0).value;
    if (checked(compareValues(answer, value)).order !== "equal") throw new Error("denied");
  }

  function successor({ author, pointers, ref }) {
    const candidate = pointers[1]?.target.contents;
    if (!candidate) throw new Error("missing program");
    const expected = assertion(author, replacement(parent(), candidate));
    if (!isDeepStrictEqual(ref, expected.ref)) throw new Error("invalid amendment or stale parent");
    enforce(author, "amend", "root");
    return root(candidate);
  }

  for (const step of history(store)) {
    plan = successor(step.change);
    revision = step.revision;
  }
  checkHead();

  function authorize(actor, action, name, claims = []) {
    if (claims.some(claim => !isDeepStrictEqual(actor, claim.signer))) throw new Error("wrong author");

    // Finish caller callbacks before consulting the governing head.
    checkHead();
    enforce(actor, action, name);
    return dataContainer(name);
  }

  function read(actor, name, requested, limits) {
    const container = authorize(actor, "read", name);
    const revision = requested ?? store.head(container)?.revision;
    if (!revision) return { revision: null, standing: [] };
    const { standing } = checked(storeStanding({ store, container, revision, all: true, limits }));
    return { revision, standing };
  }

  // One fresh challenge per connection. No authorization survives the round trip.
  function session() {
    const nonce = hex(randomBytes(32));
    let used = false;
    function actor({ key, proof }, ...args) {
      if (used) throw new Error("spent challenge");
      used = true;
      const { bytes } = assertion(key, challenge(nonce, ...args));
      return verified({ bytes, proof }).signer;
    }
    return {
      nonce,
      read(credentials, name, pin) {
        const requested = pin === undefined ? undefined : copyRevision(pin, "data revision");
        const reader = actor(credentials, "read", name, requested);
        return read(reader, name, requested, { ...DEFAULT_LIMITS, candidates: 2048, suppliedOctets: 2 ** 20 });
      },
    };
  }

  return {
    session,
    get pin() { checkHead(); return programPin(plan); },
    get parent() { checkHead(); return parent(); },
    amend(item) {
      const { bytes, proof, ref } = verified(item);
      const { body } = checked(decodeAssertion(bytes));
      checkHead();
      const next = successor({ ...body, ref });
      const result = checked(store.importItems(governance(), [bytes, proof], undefined, revision));
      revision = result.revision;
      plan = next;
    },
    read(signer, name, pin) {
      const requested = pin === undefined ? undefined : copyRevision(pin, "data revision");
      return read(localActor(signer, "read", name, requested), name, requested);
    },
    write(signer, name, expectedHead, items) {
      const expected = expectedHead === null ? null : copyRevision(expectedHead, "expected head");
      const count = Array.isArray(items) ? items.length : 0;
      if (!Number.isSafeInteger(count) || count < 1 || count > 32) throw new Error("invalid batch size");
      const claims = [];
      let remaining = 128 * 1024;
      for (let i = 0; i < count; i++) {
        const claim = verified(items[i], remaining);
        remaining -= claim.bytes.length + claim.proof.length;
        claims.push(claim);
      }
      const actor = localActor(signer, "write", name, expected, claims);
      const container = authorize(actor, "write", name, claims);
      const members = claims.flatMap(({ bytes, proof }) => [bytes, proof]);
      return checked(store.importItems(container, members, undefined, expected));
    },
  };
}
