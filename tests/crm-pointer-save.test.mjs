// The save runs in the pinned flow runtime as one objects_save call per record,
// a failing call tried three times. A MapNode stops at the first record whose
// three tries all fail: the records before it stay saved, the ones after it are
// not tried in that run.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const STEP = "write_company";
const PREPARE = "account_written";
const READ = "account_pointer";
const AFTER = "discovery_summary";
const SAVES = [{ mapId: "save_account_pointers", output: "crmAccounts", variable: "account", kind: "account" }];

// The pointer the CRM connector saves today after each write (crm-connector,
// src/mcp/module.ts and src/integration/pointer-writer-core.ts): this type and
// the record and its CRM origin. The host keeps one row per type, CRM,
// workspace and external_id.
const CONNECTOR_TYPE = {
  account: "@cinatra-ai/entity-accounts:account",
  contact: "@cinatra-ai/entity-contacts:contact",
};
const CONNECTOR_FIELDS = ["external_id", "external_source", "external_workspace", "name", "type"];

const controlEdges = (oas.control_flow_connections ?? []).map((e) => [e.from_node.$component_ref, e.to_node.$component_ref]);
const hasControlEdge = (from, to) => controlEdges.some(([f, t]) => f === from && t === to);
const dataEdges = (oas.data_flow_connections ?? []).map(
  (e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
);

/** The objects_save step inside the subflow of a MapNode. */
function saveStepOf(mapId) {
  const map = refs[mapId];
  assert.equal(map?.component_type, "MapNode", `${mapId} is not a MapNode`);
  const subflow = refs[map.subflow.$component_ref];
  assert.equal(subflow?.component_type, "Flow");
  const steps = Object.values(subflow.$referenced_components).filter((c) => c.component_type === "ApiNode");
  assert.equal(steps.length, 1, "the subflow does not hold exactly one step");
  return { subflow, step: steps[0] };
}

// Follow the released write through the pointer map, including the runtime’s three save attempts.
function walkReleasedWrite(inputs, answers, save) {
  const values = new Map();
  const start = refs[oas.start_node.$component_ref];
  for (const input of start.inputs) values.set(`${start.id}.${input.title}`, inputs[input.title] ?? input.default);
  const inputsOf = (id) => {
    const found = {};
    for (const e of oas.data_flow_connections ?? []) {
      if (e.destination_node.$component_ref !== id) continue;
      const key = `${e.source_node.$component_ref}.${e.source_output}`;
      if (values.has(key) && values.get(key) !== undefined) found[e.destination_input] = values.get(key);
    }
    return found;
  };
  const sent = [];
  let at = STEP;
  for (const out of refs[STEP].outputs) values.set(`${STEP}.${out.title}`, answers[STEP][out.title]);
  for (;;) {
    const next = controlEdges.filter(([from]) => from === at).map(([, to]) => to);
    if (next.length === 0) return { state: "completed", sent };
    at = next[0];
    const node = refs[at];
    if (RUNNERS[node.component_type]) {
      let made;
      try {
        made = RUNNERS[node.component_type](node, inputsOf(at));
      } catch {
        return { state: "failed", sent, why: `${at} stopped the run` };
      }
      for (const { title } of node.outputs) values.set(`${at}.${title}`, made[title]);
    }
    if (node.component_type === "MapNode") {
      const given = inputsOf(at);
      const { step } = saveStepOf(at);
      const listKey = Object.keys(given).find((k) => k.startsWith("iterated_") && Array.isArray(given[k]));
      if (!listKey) return { state: "failed", sent, why: `${at} got no list` };
      for (const item of given[listKey]) {
        const scope = {};
        for (const [k, v] of Object.entries(given)) scope[k.slice("iterated_".length)] = k === listKey ? item : v;
        const body = renderWith(step.data, scope);
        let saved = false;
        for (let tries = 0; tries < 3 && !saved; tries += 1) {
          sent.push(body);
          saved = save(body);
        }
        if (!saved) return { state: "failed", sent };
      }
    }
  }
}

/** What the runtime makes of the two kinds of steps between the CRM write and the saves. */
const RUNNERS = {
  PluginTemplateNode: (node, given) => ({
    output: node.template.replace(/\{\{ (\w+) \| tojson \| replace\('`', '\\\\u0060'\) \}\}/g, (_, name) => {
      assert.notEqual(given[name], undefined, `${name} has no value`);
      return JSON.stringify(given[name]).replaceAll("`", "\\u0060");
    }),
  }),
  PluginExtractNode: (node, given) => Object.fromEntries(node.outputs.map(({ title }) => [
    title,
    JSON.parse(execFileSync("jq", ["-c", node.output_values[title]], { input: given.text, encoding: "utf8", stdio: "pipe" })),
  ])),
};

function renderWith(value, scope) {
  if (typeof value === "string") {
    return value.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, name) =>
      String(name.split(".").reduce((v, part) => (v == null ? v : v[part]), scope)),
    );
  }
  return value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderWith(v, scope)]))
    : value;
}

/** The host's pointer rows: one per type, CRM, workspace and external id, as the host's identity rule has it. */
function store() {
  const rows = new Map();
  return {
    rows,
    save: (body) => {
      const { external_source, external_workspace, external_id } = body.input.rawData;
      rows.set(JSON.stringify([body.input.typeHint, external_source, external_workspace, external_id]), body.input.rawData);
      return true;
    },
  };
}
const failing = () => false;

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.equal(dep.kind, "connector");
  assert.equal(dep.edgeType, "runtime");
  assert.equal(dep.requirement, "required");
});

for (const save of SAVES) {
  const { mapId, output, variable, kind } = save;

  test(`the flow, not the model, makes each ${kind} pointer from the ID the CRM returned`, () => {
    assert.ok(!refs[STEP].outputs.some((o) => o.title === output), `${STEP} still gives the pointers`);
    assert.doesNotMatch(refs[STEP].data.system, /percent-decode|pointer|workspace/);
    const out = refs[READ].outputs.find((o) => o.title === output);
    assert.equal(out.type, "array");
    assert.deepEqual(Object.keys(out.items.properties).sort(), ["id", "name", "provider", "workspace"]);
    assert.deepEqual([...out.items.required].sort(), ["id", "name", "provider", "workspace"]);
  });

  test(`a MapNode saves each ${kind} of ${output} with one objects_save step, under the run`, () => {
    assert.ok(oas.nodes.some((n) => n.$component_ref === mapId), `${mapId} is not a step of the flow`);
    assert.ok(dataEdges.includes(`${READ}.${output}->${mapId}.iterated_${variable}`), `${mapId} does not iterate ${output}`);
    assert.ok(dataEdges.includes(`start.cinatra_run_id->${mapId}.iterated_agent_run_id`), `${mapId} does not get the run id`);
    const { step } = saveStepOf(mapId);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
    assert.equal(step.http_method, "POST");
    assert.equal(step.data.tool, "objects_save");
    assert.equal(step.data.agent_run_id, "{{ agent_run_id }}");
    assert.equal(step.data.input.typeHint, CONNECTOR_TYPE[kind]);
    assert.equal(step.metadata?.cinatra?.requiresApproval, false);
  });

  test(`each ${kind} save carries the record the CRM connector writes today, plus the run id`, () => {
    const { step } = saveStepOf(mapId);
    const records = [
      { provider: "crm", workspace: "workspace-1", id: `crm-${kind}-1`, name: "Ada Example" },
      { provider: "crm", workspace: "workspace-1", id: `crm-${kind}-2`, name: 'Example "Two"' },
    ];
    const bodies = records.map((r) => renderWith(step.data, { [variable]: r, agent_run_id: "run-1" }));
    assert.equal(bodies.length, records.length, "not one save per record");
    for (const [i, body] of bodies.entries()) {
      assert.equal(body.tool, "objects_save");
      assert.equal(body.agent_run_id, "run-1");
      assert.equal(body.input.typeHint, CONNECTOR_TYPE[kind]);
      assert.deepEqual(Object.keys(body.input.rawData).sort(), CONNECTOR_FIELDS);
      assert.deepEqual(body.input.rawData, { type: kind, external_id: records[i].id, external_source: records[i].provider, external_workspace: records[i].workspace, name: records[i].name });
    }
  });

}

test("the saves run after the step that writes the records, and before the run goes on", () => {
  const chain = [STEP, PREPARE, READ, ...SAVES.map((s) => s.mapId), AFTER];
  for (let i = 0; i < chain.length - 1; i += 1) {
    assert.ok(hasControlEdge(chain[i], chain[i + 1]), `no edge ${chain[i]} -> ${chain[i + 1]}`);
  }
  assert.ok(!hasControlEdge(STEP, AFTER), `${STEP} still skips the saves`);
});

const RUN = { cinatra_run_id: "run-1", companyName: "Acme", domain: "acme.com", apolloLookup: false };
const system = refs[STEP].data.system;
const answerWith = (accountId, accountName = "Acme", wasMerged = false) => ({ [STEP]: { accountId, accountName, wasMerged } });
const SCOPED_ID = "crm:hub%3Aeu:team%20a:42%2F7";
const POINTER = { type: "account", external_id: "42/7", external_source: "hub:eu", external_workspace: "team a", name: "Acme" };

test("the write step declares the ID and the name the CRM returned", () => {
  assert.deepEqual(refs[STEP].outputs.map((o) => [o.title, o.type]), [["accountId", "string"], ["accountName", "string"], ["wasMerged", "boolean"]]);
});

test("a failed CRM write saves no pointer", () => {
  // The write step is a model step: its instructions name the answer for a write that failed or was not made.
  const stated = system.match(/On failure or without a single target return (\{.*\})\.$/);
  assert.ok(stated, "the instructions name no answer for a failed write");
  const answer = JSON.parse(stated[1]);
  assert.deepEqual(answer, { accountId: "", accountName: "", wasMerged: false });
  assert.deepEqual(Object.keys(answer).sort(), refs[STEP].outputs.map((o) => o.title).sort());
  assert.deepEqual(walkReleasedWrite(RUN, { [STEP]: answer }, failing), { state: "completed", sent: [] });
});

test("the pointer has the decoded parts of the ID the CRM returned", () => {
  assert.match(system, /On success return accountId exactly as the CRM returned it, accountName as the name the CRM returned, and wasMerged true for update and false for create\./);
  for (const [id, name, parts] of [
    [SCOPED_ID, "Acme `West`", ["hub:eu", "team a", "42/7"]],
    ["crm:hub::9", "", ["hub", "", "9"]],
    ["crm:hub:M%C3%BCnchen%20%E2%82%AC%F0%9F%98%80:a%253Ab", "Acme", ["hub", "München €😀", "a%3Ab"]],
  ]) {
    const run = walkReleasedWrite(RUN, answerWith(id, name), store().save);
    assert.equal(run.state, "completed");
    const [external_source, external_workspace, external_id] = parts;
    assert.deepEqual(run.sent.map((b) => b.input.rawData), [{ type: "account", external_id, external_source, external_workspace, name }]);
  }
});

test("an answer without a scoped ID stops the run and saves nothing", () => {
  for (const id of ["42", "crm:hub:42", "crm::team:42", "crm:hub:team:42\n", "crm:hub:team:4:2", " "]) {
    const run = walkReleasedWrite(RUN, answerWith(id), store().save);
    assert.deepEqual(run, { state: "failed", sent: [], why: `${READ} stopped the run` }, JSON.stringify(id));
  }
});

test("every length of UTF-8 is decoded, at both of its ends", () => {
  for (const text of ["\u0001", "\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}"]) {
    for (const part of [encodeURIComponent(text), encodeURIComponent(text).toLowerCase()]) {
      const run = walkReleasedWrite(RUN, answerWith(`crm:hub:team:${part}`), store().save);
      assert.equal(run.state, "completed", part);
      assert.equal(run.sent[0].input.rawData.external_id, text, part);
    }
  }
});

test("an ID with a broken escape or with bytes that are no UTF-8 stops the run and saves nothing", () => {
  const broken = [
    "%", "%4", "%GG", "A%2", "%80", "%C1%81", "%C0%80", "%C3", "%C3A", "%C3%28", "%E0%81%81", "%E2%82",
    "%ED%A0%80", "%F0%80%80%80", "%F0%9F%98", "%F4%90%80%80", "%F5%80%80%80", "%FF",
  ];
  const ids = broken.flatMap((part) => [`crm:hub:team:${part}`, `crm:hub:${part}:42`, `crm:${part}:team:42`]);
  for (const id of ids) {
    assert.throws(() => decodeURIComponent(id), id);
    const run = walkReleasedWrite(RUN, answerWith(id), store().save);
    assert.deepEqual(run, { state: "failed", sent: [], why: `${READ} stopped the run` }, id);
  }
});

test("a save that fails three times fails the run; the next run saves the pointer of the found account once", () => {
  const host = store();
  const first = walkReleasedWrite(RUN, answerWith(SCOPED_ID), failing);
  assert.equal(first.state, "failed");
  assert.equal(first.sent.length, 3);
  assert.equal(host.rows.size, 0);

  for (const runId of ["run-2", "run-3"]) {
    const later = walkReleasedWrite({ ...RUN, cinatra_run_id: runId }, answerWith(SCOPED_ID, "Acme", true), host.save);
    assert.equal(later.state, "completed");
    assert.deepEqual(later.sent.map((b) => b.agent_run_id), [runId]);
    assert.deepEqual(later.sent[0].input, first.sent[0].input);
    assert.deepEqual([...host.rows.values()], [POINTER]);
  }
});

test("the same record ID in two CRM workspaces gives two pointers", () => {
  const host = store();
  for (const id of ["crm:hub:team%20a:1", "crm:hub:team%20b:1"]) {
    assert.equal(walkReleasedWrite(RUN, answerWith(id), host.save).state, "completed");
  }
  assert.deepEqual([...host.rows.values()].map((r) => [r.external_workspace, r.external_id]), [["team a", "1"], ["team b", "1"]]);
});
