import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_LIMITS, GENERATION, PROFILE, checkProgram, decodeAssertion, encodeAssertion, makeValue,
  programInterface, programPin, runProgramObserved, runResult, signAssertion, verifyProof,
} from "rhizomatic/algebra";
import { sha256 } from "rhizomatic/assertion";
import { programImportCount } from "rhizomatic/program";
import { storeStanding } from "rhizomatic/store";
import { makeRequest, responseType } from "rhizomatic/coverage";
import { compareValues, decodeValue, inspectValue } from "rhizomatic/value";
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

export function isContainerName(name) {
  return typeof name === "string" && name.isWellFormed() && name.length > 0 && Buffer.byteLength(name) <= 256;
}

function containerLookup(options) {
  if (options === undefined) return dataContainer;
  const containers = options?.containers;
  if (!(containers instanceof Map)) throw new Error("invalid container map");

  function copy(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("invalid coordinate");
    return new Uint8Array(bytes);
  }
  const id = ({ source, boundary }) => `${hex(source)}:${hex(boundary)}`;
  const reserved = new Set([id(governance())]);
  const bindings = new Map();
  for (const [name, pair] of containers) {
    if (!isContainerName(name)) throw new Error("invalid container name");
    const coordinate = { source: copy(pair?.source), boundary: copy(pair?.boundary) };
    const key = id(coordinate);
    if (reserved.has(key)) throw new Error("duplicate or reserved coordinate");
    reserved.add(key);
    bindings.set(name, coordinate);
  }
  return name => {
    if (!bindings.has(name)) throw new Error("unbound container");
    return bindings.get(name);
  };
}

function copy32(bytes, label) {
  if (!(bytes instanceof Uint8Array && bytes.length === 32)) throw new Error(`invalid ${label}`);
  return new Uint8Array(bytes);
}

export const readPin = pin => pin === undefined ? undefined : copy32(pin, "data revision");

function selection(refs) {
  if (refs === undefined) return { all: true };
  const count = Array.isArray(refs) ? refs.length : 0;
  if (!Number.isSafeInteger(count) || count < 1 || count > 64) throw new Error("invalid selection");
  const copies = [];
  for (let i = 0; i < count; i++) copies.push(copy32(refs[i], "ref"));
  if (new Set(copies.map(hex)).size !== count) throw new Error("duplicate ref");
  return { refs: copies };
}

function signedView(scope) {
  // An inventory needs a first pass to learn which proofs to check, including withdrawals.
  const checkSigned = scope.refs ?? checked(storeStanding(scope)).existing;
  const { existing, standing, signed } = checked(storeStanding({ ...scope, checkSigned }));
  if (scope.all && !isDeepStrictEqual(new Set(existing.map(hex)), new Set(checkSigned.map(hex)))) {
    throw new Error("inconsistent inventory");
  }
  if (existing.some(ref => !signed.has(hex(ref)))) throw new Error("missing author proof");
  return { existing, standing };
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

export function batch(expectedHead, items) {
  const expected = expectedHead === null ? null : copy32(expectedHead, "expected head");
  const count = Array.isArray(items) ? items.length : 0;
  if (!Number.isSafeInteger(count) || count < 1 || count > 32) throw new Error("invalid batch size");
  const claims = [];
  let remaining = 128 * 1024;
  for (let i = 0; i < count; i++) {
    const claim = verified(items[i], remaining);
    remaining -= claim.bytes.length + claim.proof.length;
    claims.push(claim);
  }
  return { expected, claims };
}

// The destination owner signs a separate statement. Its presence is evidence of intent.
// Replaying such a statement as ordinary data never grants permission to write.
function membership(name, expected, claims) {
  return [
    { role: "loam.admission", context: null, target: { kind: "text", value: name } },
    { role: "parent", context: null, target: { kind: "text", value: expected ? hex(expected) : "initial" } },
    ...claims.map(({ ref }) => ({ role: "member", context: null, target: { kind: "ref", address: ref } })),
  ];
}

export function admission(signer, name, expectedHead, items) {
  if (!isContainerName(name)) throw new Error("invalid container name");
  const { expected, claims } = batch(expectedHead, items);
  const statement = signed(signer, membership(name, expected, claims));
  return [statement, ...claims.map(({ bytes, proof }) => ({ bytes, proof }))];
}

// A proof lookup alone cannot distinguish an absent body from an unsigned one.
function evidenceAt(store, container, revision, ref, limits) {
  const key = checked(makeValue({ kind: "record", fields: [["ref", { kind: "ref" }]] },
    [["ref", { kind: "ref", address: ref }]])).value;
  const requests = ["body", "proof"].map(index => checked(makeRequest({
    generation: GENERATION, profile: PROFILE, ...container, revision, cutoffs: [], at: null, index, key,
  })).request);
  const [body, proofs] = store.query(requests, { includeBodies: true, limits });
  if (body.kind !== "complete" || proofs.kind !== "complete") throw new Error("incomplete evidence");
  if (!body.bodies.length) return null;
  const [bytes] = body.bodies;
  const decoded = checked(decodeAssertion(bytes));
  if (body.bodies.length !== 1 || !isDeepStrictEqual(decoded.ref, ref)) throw new Error("unexpected body");
  const rows = checked(decodeValue(proofs.rows, responseType(requests[1]), limits)).value;
  for (const row of inspectValue(rows).value) {
    const fields = new Map(new Map(row).get("value"));
    if (isDeepStrictEqual(fields.get("signer").key, decoded.body.author)) {
      const proof = fields.get("proof").contents;
      verified({ bytes, proof });
      return { bytes, proof };
    }
  }
  throw new Error("missing author proof");
}

export function challenge(nonce, action, name, expected, claims = [], selected) {
  const pointers = [
    { role: `loam.${action}`, context: null, target: { kind: "text", value: name } },
    { role: "nonce", context: null, target: { kind: "text", value: nonce } },
  ];
  if (expected !== undefined) {
    const value = expected === null ? "initial" : hex(expected);
    pointers.push({ role: "revision", context: null, target: { kind: "text", value } });
  }
  if (action === "evidence") {
    pointers.push({ role: "selected", context: null, target: { kind: "ref", address: selected } });
  }
  for (const { ref, proof } of claims) {
    pointers.push({ role: "item", context: hex(sha256(proof)), target: { kind: "ref", address: ref } });
  }
  return pointers;
}

function localActor(signer, ...args) {
  const pointers = challenge(randomBytes(32).toString("hex"), ...args);
  return verified(signed(signer, pointers)).signer;
}

export function authority(store, program, options) {
  return createHost(store, program, options);
}

// The trusted application authenticates and binds the entire request before use.
export function embedded(store, program, options) {
  const authenticate = options?.authenticate;
  if (typeof authenticate !== "function") throw new Error("invalid authenticator");
  function actor(credential, action, name) {
    if (!isContainerName(name)) throw new Error("invalid container name");
    return copy32(authenticate(credential, action, name), "actor");
  }
  return createHost(store, program, options, actor);
}

// A single writer owns the store. Only accepted amendments advance this head.
function createHost(store, program, options, embeddedActor) {
  const lookup = containerLookup(options);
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

  function authorize(actor, action, name) {
    // Finish caller callbacks before consulting the governing head.
    checkHead();
    if (action === "admit") enforce(actor, "write", name);
    if (action === "evidence") enforce(actor, "read", name);
    enforce(actor, action, name);
    return lookup(name);
  }

  function reader(authenticate, limits) {
    return (credentials, name, pin) => {
      const requested = readPin(pin);
      const actor = authenticate(credentials, "read", name, requested);
      const container = authorize(actor, "read", name);
      const revision = requested ?? store.head(container)?.revision;
      if (!revision) return { revision: null, standing: [] };
      const { standing } = checked(storeStanding({ store, container, revision, all: true, limits }));
      return { revision, standing };
    };
  }

  function evidence(authenticate, limits) {
    return (credentials, name, pin, selected) => {
      const revision = copy32(pin, "data revision");
      const ref = copy32(selected, "ref");
      const actor = authenticate(credentials, "evidence", name, revision, [], ref);
      return evidenceAt(store, authorize(actor, "evidence", name), revision, ref, limits);
    };
  }

  function writer(authenticate, action = "write") {
    return (credentials, name, expectedHead, items) => {
      const { expected, claims } = batch(expectedHead, items);
      const actor = authenticate(credentials, action, name, expected, claims);
      if (action === "admit") {
        const [statement, ...sources] = claims;
        if (!sources.length || !isDeepStrictEqual(statement.ref, assertion(actor, membership(name, expected, sources)).ref)) {
          throw new Error("invalid admission");
        }
      } else if (claims.some(claim => !isDeepStrictEqual(actor, claim.signer))) {
        throw new Error("wrong author");
      }
      const container = authorize(actor, action, name);
      const members = claims.flatMap(({ bytes, proof }) => [bytes, proof]);
      return checked(store.importItems(container, members, undefined, expected));
    };
  }

  if (embeddedActor) {
    return {
      read(credential, name, pin, refs) {
        const revision = copy32(pin, "data revision");
        const selected = selection(refs);
        const actor = embeddedActor(credential, "read", name);
        const container = authorize(actor, "read", name);
        return signedView({ store, container, revision, ...selected });
      },
      write: writer(embeddedActor),
      admit: writer(embeddedActor, "admit"),
      evidence: evidence(embeddedActor),
    };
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
    // Each store query has its own budget. A standing read can issue many queries.
    const limits = { ...DEFAULT_LIMITS, keyColumns: 2048, outputOctets: 2 ** 20 };
    return { nonce, read: reader(actor, limits), write: writer(actor),
      admit: writer(actor, "admit"), evidence: evidence(actor, limits) };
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
    read: reader(localActor),
    write: writer(localActor),
    admit: writer(localActor, "admit"),
    evidence: evidence(localActor),
  };
}
