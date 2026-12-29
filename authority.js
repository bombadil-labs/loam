import { randomBytes } from "node:crypto";
import {
  GENERATION, PROFILE, checkProgram, encodeAssertion, makeValue, programPin,
  runProgramObserved, runResult, signAssertion, verifyProof,
} from "rhizomatic/algebra";
import { storeStanding } from "rhizomatic/store";
import { compareValues } from "rhizomatic/value";
import { requests } from "./policy.js";

function checked(result) {
  if (!result.ok) throw new Error(result.reason);
  return result;
}

export function signed(signer, pointers) {
  const { bytes, ref } = checked(encodeAssertion({
    generation: GENERATION, profile: PROFILE, author: signer.key,
    authored: null, lower: null, upper: null, pointers,
  }));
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

// The operator supplies a fresh store and the trusted program. Callers supply
// a local signer, never an identity string or an authorization decision.
export function authority(store, program) {
  const { plan } = checked(checkProgram(program));

  function authorize(signer, action, name, claim) {
    const challenge = [
      { role: `loam.${action}`, context: null, target: { kind: "text", value: name } },
      { role: "nonce", context: null, target: { kind: "text", value: randomBytes(32).toString("hex") } },
    ];
    if (claim) challenge.push({ role: "item", context: null, target: { kind: "ref", address: claim.ref } });
    const { bytes, proof } = signed(signer, challenge);
    const { signer: actor } = author(bytes, proof);
    if (claim && !Buffer.from(actor).equals(claim.signer)) throw new Error("wrong author");

    const { value } = checked(makeValue(requests, [[
      ["actor", { kind: "key", key: actor }],
      ["action", { kind: "text", value: action }],
      ["container", { kind: "text", value: name }],
    ]]));
    const { run } = checked(runProgramObserved(plan, [["request", value]], ["allow"],
      "answer", null, [], [], [], decision => decision.kind === "execution"));
    const answer = runResult(run, 0).value;
    if (checked(compareValues(answer, value)).order !== "equal") throw new Error("denied");
    return dataContainer(name);
  }

  return {
    pin: programPin(plan),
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
