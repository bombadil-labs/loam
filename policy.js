import { E, Op, T, encodeProgram, rel } from "rhizomatic/algebra";

export const requests = T.set(T.record({ action: T.text, actor: T.key, container: T.text }));
export const rootInterface = {
  parameters: [{ name: "request", kind: "relation", type: requests }],
  slots: [],
  outputs: [{ name: "allow", type: requests }],
};

// The operator pins these bytes, including the owner bindings.
export function policy(owners, { sharedReads = true, administrators = [] } = {}) {
  const hex = key => Buffer.from(key).toString("hex");
  const bindings = Object.entries(owners).map(([name, key]) => [name, hex(key)]);
  const actor = E.field(E.row, "actor");
  const container = E.field(E.row, "container");
  const action = name => E.eq(E.field(E.row, "action"), E.literal(T.text, name));

  const own = E.member(E.tuple(container, actor), E.literal(T.set(T.tuple(T.text, T.key)), bindings));
  const member = E.member(actor, E.literal(T.set(T.key), [...new Set(bindings.map(([, key]) => key))]));
  const shared = E.member(container, E.literal(T.set(T.text), Object.keys(owners)));
  const read = E.and(action("read"), sharedReads ? E.and(member, shared) : own);
  const write = E.and(action("write"), own);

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
