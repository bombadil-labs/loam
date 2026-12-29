import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import {
  GENERATION, PROFILE, checkProgram, decodeAssertion, encodeAssertion, makeValue,
  programInterface, programPin, runProgramObserved, runResult, signAssertion, verifyProof,
} from "rhizomatic/algebra";
import { programImportCount } from "rhizomatic/program";
import { storeStanding } from "rhizomatic/store";
import { compareValues } from "rhizomatic/value";
import { requests } from "./policy.js";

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

function author(bytes, proof) {
  const verified = checked(verifyProof(bytes, proof));
  if (!verified.supportsAuthor) throw new Error("author signature required");
  return verified;
}

export function dataContainer(name) {
  return { source: Buffer.from("data"), boundary: Buffer.from(name) };
}

export function governance() {
  return { source: Buffer.from("loam"), boundary: Buffer.from("root") };
}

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
  const expected = {
    parameters: [{ name: "request", kind: "relation", type: requests }],
    slots: [],
    outputs: [{ name: "allow", type: requests }],
  };
  if (programImportCount(plan) || !isDeepStrictEqual(programInterface(plan), expected)) {
    throw new Error("incompatible root");
  }
  return plan;
}

const hex = bytes => Buffer.from(bytes).toString("hex");

// A single writer owns the store. Only accepted amendments advance this head.
export function authority(store, program) {
  let plan = root(program);
  let revision = null;

  function current() {
    const observed = store.head(governance())?.revision ?? null;
    if (!isDeepStrictEqual(observed, revision)) throw new Error("unknown governance head");
    return `${hex(programPin(plan))}@${revision ? hex(revision) : "initial"}`;
  }
  current();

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

  function authorize(signer, action, name, claim) {
    const challenge = [
      { role: `loam.${action}`, context: null, target: { kind: "text", value: name } },
      { role: "nonce", context: null, target: { kind: "text", value: randomBytes(32).toString("hex") } },
    ];
    if (claim) challenge.push({ role: "item", context: null, target: { kind: "ref", address: claim.ref } });
    const { bytes, proof } = signed(signer, challenge);
    const { signer: actor } = author(bytes, proof);
    if (claim && !Buffer.from(actor).equals(claim.signer)) throw new Error("wrong author");

    // Finish caller callbacks before consulting the governing head.
    current();
    enforce(actor, action, name);
    return dataContainer(name);
  }

  return {
    get pin() { current(); return programPin(plan); },
    get parent() { return current(); },
    amend(item) {
      const bytes = Uint8Array.from(item.bytes);
      const proof = Uint8Array.from(item.proof);
      const { signer, ref } = author(bytes, proof);
      const { body } = checked(decodeAssertion(bytes));
      const candidate = body.pointers[1]?.target.contents;
      if (!candidate) throw new Error("missing program");
      const expected = assertion(signer, replacement(current(), candidate));
      if (!isDeepStrictEqual(ref, expected.ref)) throw new Error("invalid amendment or stale parent");

      enforce(signer, "amend", "root");
      const next = root(candidate);
      const result = checked(store.importItems(governance(), [bytes, proof], undefined, revision));
      revision = result.revision;
      plan = next;
    },
    read(signer, name) {
      const container = authorize(signer, "read", name);
      const head = store.head(container);
      if (!head) return { revision: null, standing: [] };
      const { revision } = head;
      const { standing } = checked(storeStanding({ store, container, revision, all: true }));
      return { revision, standing };
    },
    write(signer, name, item) {
      const bytes = Uint8Array.from(item.bytes);
      const proof = Uint8Array.from(item.proof);
      const container = authorize(signer, "write", name, author(bytes, proof));
      return checked(store.importItems(container, [bytes, proof]));
    },
  };
}
