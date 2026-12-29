import { E, Op, T, encodeProgram, rel } from "rhizomatic/algebra";

export const requests = T.set(T.record({ actor: T.key, action: T.text, container: T.text }));

// The operator pins these bytes, including the owner bindings.
export function policy(owners, { sharedReads = true } = {}) {
  const bindings = Object.entries(owners).map(([name, key]) => [name, Buffer.from(key).toString("hex")]);
  const actor = E.field(E.row, "actor");
  const container = E.field(E.row, "container");
  const action = name => E.eq(E.field(E.row, "action"), E.literal(T.text, name));

  const own = E.member(E.tuple(container, actor), E.literal(T.set(T.tuple(T.text, T.key)), bindings));
  const member = E.member(actor, E.literal(T.set(T.key), bindings.map(([, key]) => key)));
  const shared = E.member(container, E.literal(T.set(T.text), Object.keys(owners)));
  const read = E.and(action("read"), sharedReads ? E.and(member, shared) : own);
  const write = E.and(action("write"), own);

  const result = encodeProgram({
    parameters: [{ name: "request", kind: "relation", type: requests }],
    instructions: [{ name: "permitted", ...Op.where(rel("request"), E.or(read, write)) }],
    outputs: [{ name: "allow", type: requests, relation: rel("permitted", "rows") }],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.bytes;
}
