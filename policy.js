import { E, Op, T, encodeProgram, rel } from "rhizomatic/algebra";

export const requests = T.set(T.record({ action: T.text, actor: T.key, container: T.text }));
export const rootInterface = {
  parameters: [{ name: "request", kind: "relation", type: requests }],
  slots: [],
  outputs: [{ name: "allow", type: requests }],
};

// The operator pins these bytes, including the owner bindings.
export function policy(owners, { sharedReads = true, administrators = [], privateOwners = {}, admissions = false, history = false } = {}) {
  if (typeof admissions !== "boolean" || typeof history !== "boolean") throw new Error("invalid permission");
  const privateNames = Object.keys(privateOwners);
  if (privateNames.some(name => Object.hasOwn(owners, name))) {
    throw new Error("ambiguous container");
  }
  const hex = key => Buffer.from(key).toString("hex");
  const bindings = Object.entries({ ...owners, ...privateOwners }).map(([name, key]) => [name, hex(key)]);
  const actor = E.field(E.row, "actor");
  const container = E.field(E.row, "container");
  const action = name => E.eq(E.field(E.row, "action"), E.literal(T.text, name));

  const own = E.member(E.tuple(container, actor), E.literal(T.set(T.tuple(T.text, T.key)), bindings));
  const member = E.member(actor, E.literal(T.set(T.key), [...new Set(Object.values(owners).map(hex))]));
  const shared = E.member(container, E.literal(T.set(T.text), Object.keys(owners)));
  const sharedAccess = E.and(member, shared);
  // Preserve the original program pin when there are no private containers.
  const readable = privateNames.length ? E.or(own, sharedAccess) : sharedAccess;
  // Leave existing policy bytes unchanged unless the operator opts in.
  const read = E.and(history ? E.or(action("read"), action("evidence")) : action("read"), sharedReads ? readable : own);
  const write = E.and(admissions ? E.or(action("write"), action("admit")) : action("write"), own);

  const admins = E.literal(T.set(T.key), administrators.map(hex));
  const amend = E.and(action("amend"), E.member(actor, admins));

  const result = encodeProgram({
    parameters: rootInterface.parameters,
    instructions: [{ name: "permitted", ...Op.where(rel("request"), E.or(E.or(read, write), amend)) }],
    outputs: [{ ...rootInterface.outputs[0], relation: rel("permitted", "rows") }],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.bytes;
}
