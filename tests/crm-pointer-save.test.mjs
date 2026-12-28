// The pointer of the written account. These tests read the flow definition and run
// its jq programs one by one. They do not run the flow, a model or the host.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const refs = read("../cinatra/oas.json").$referenced_components;
const pkg = read("../package.json");

const ACCOUNT = {
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" }, provider: { type: "string" }, workspace: { type: "string" } },
  required: ["id", "name", "provider", "workspace"],
};
/** What the program of the pointer step gives for an answer of the write step. It throws when the program stops. */
const pointers = (id, name = "Acme") =>
  JSON.parse(execFileSync("jq", ["-c", refs.account_pointer.output_values.crmAccounts], { input: JSON.stringify({ id, name }), encoding: "utf8", stdio: "pipe" }));

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.deepEqual([dep.kind, dep.edgeType, dep.requirement], ["connector", "runtime", "required"]);
});

test("the write step gets the released target and the update flag, and gives the ID and the name the CRM returned", () => {
  const { outputs, data } = refs.write_company;
  assert.equal(data.user, "{# pyagentspec-input-hint: {{ targets }} {{ update }} #}Released company: {{ targets | tojson }}\nUpdate: {{ update | tojson }}");
  assert.deepEqual(outputs, [{ title: "accountId", type: "string" }, { title: "accountName", type: "string" }, { title: "wasMerged", type: "boolean" }]);
  assert.equal(data.agent_run_id, "{{ agent_run_id }}");
  assert.equal(data.system, [
    "Use only the single released target. If there is not exactly one target, make no call. Call crm_account_update when Update is true or crm_account_create when it is false, exactly once. Pass only {\"artifactId\": targets[0].artifactId, \"representationRevisionId\": targets[0].representationRevisionId}. The host reads every value from that revision, the ID of an existing account included. Never retry or switch tools.",
    "On success return accountId exactly as the CRM returned it, accountName as the name the CRM returned, and wasMerged true for update and false for create. Never guess a value. On failure or without a single target return {\"accountId\":\"\",\"accountName\":\"\",\"wasMerged\":false}.",
  ].join("\n"));
});

test("two fixed steps make the pointer from that answer", () => {
  const { account_written: written, account_pointer: pointer } = refs;
  assert.equal(written.component_type, "PluginTemplateNode");
  assert.equal(written.template, String.raw`{"id": {{ accountId | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "name": {{ accountName | tojson | replace('` + "`" + String.raw`', '\\u0060') }}}`);
  assert.equal(pointer.component_type, "PluginExtractNode");
  assert.deepEqual(pointer.outputs, [{ title: "crmAccounts", type: "array", items: ACCOUNT }]);
});

test("the pointer has the decoded parts of the ID", () => {
  const whole = ["\u0001", "\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}"];
  for (const [id, name, [provider, workspace, record]] of [
    ["crm:hub%3Aeu:team%20a:42%2F7", "Acme `West`", ["hub:eu", "team a", "42/7"]],
    ["crm:hub:team%20b:42%2F7", "Acme", ["hub", "team b", "42/7"]],
    ["crm:hub::9", "", ["hub", "", "9"]],
    ["crm:p:team/a:7", "Acme", ["p", "team/a", "7"]],
    ["crm:hub:M%C3%BCnchen%20%E2%82%AC%F0%9F%98%80:a%253Ab", "Acme", ["hub", "München €😀", "a%3Ab"]],
    ...whole.flatMap((text) => [encodeURIComponent(text), encodeURIComponent(text).toLowerCase()].map((part) => [`crm:hub:team:${part}`, "Acme", ["hub", "team", text]])),
  ]) {
    assert.deepEqual(pointers(id, name), [{ id: record, name, provider, workspace }], id);
  }
});

test("a write that failed gives no pointer, and an answer without a whole scoped ID stops the program", () => {
  assert.deepEqual(pointers("", ""), []);
  const broken = [
    "%", "%4", "%GG", "A%2", "%80", "%C1%81", "%C0%80", "%C3", "%C3A", "%C3%28", "%E0%81%81", "%E2%82",
    "%ED%A0%80", "%F0%80%80%80", "%F0%9F%98", "%F4%90%80%80", "%F5%80%80%80", "%FF",
  ];
  for (const part of broken) assert.throws(() => decodeURIComponent(part), part);
  const ids = [
    ...broken.flatMap((part) => [`crm:hub:team:${part}`, `crm:hub:${part}:42`, `crm:${part}:team:42`]),
    "42", "crm:hub:42", "crm::team:42", "crm:hub:team:4:2", " ", "xcrm:hub:team:42",
    "crm:hub:team:42\n", "crm:hub:team:42\nx", "\ncrm:hub:team:42", "x\ncrm:hub:team:42",
  ];
  // The error message also holds the program, so the reason is read from what jq wrote.
  for (const id of ids) assert.throws(() => pointers(id), (error) => /the CRM gave no valid ID/.test(error.stderr), JSON.stringify(id));
});

test("the map step runs one objects_save call per account, with these connections and no others", () => {
  assert.equal(refs.save_account_pointers.component_type, "MapNode");
  assert.equal(refs.save_account_pointers.subflow.$component_ref, "save_one_account");
  const each = refs.save_one_account;
  const [start, call, end] = ["one_account_start", "save_account_pointer", "one_account_end"];
  assert.equal(each.start_node.$component_ref, start);
  assert.deepEqual(each.nodes.map((n) => n.$component_ref), [start, call, end]);
  assert.deepEqual(Object.entries(each.$referenced_components).map(([id, step]) => [id, step.component_type]),
    [[start, "StartNode"], [call, "ApiNode"], [end, "EndNode"]]);
  assert.deepEqual(each.control_flow_connections.map((e) => [e.from_node.$component_ref, e.to_node.$component_ref]), [[start, call], [call, end]]);
  assert.deepEqual(each.data_flow_connections.map((e) => [e.source_node.$component_ref, e.source_output, e.destination_node.$component_ref, e.destination_input]), [
    [start, "account", call, "account"], [start, "agent_run_id", call, "agent_run_id"], [call, "objectId", end, "objectId"],
  ]);
  const inputs = [{ title: "account", ...ACCOUNT }, { title: "agent_run_id", type: "string" }];
  const step = each.$referenced_components[call];
  assert.deepEqual([each.inputs, each.$referenced_components[start].inputs, step.inputs], [inputs, inputs, inputs]);
  assert.deepEqual([step.url, step.http_method, step.metadata.cinatra.requiresApproval], ["{{CINATRA_BASE_URL}}/api/agents/passthrough", "POST", false]);
  // The record the CRM connector writes today.
  assert.deepEqual(step.data, {
    tool: "objects_save",
    agent_run_id: "{{ agent_run_id }}",
    input: {
      typeHint: "@cinatra-ai/entity-accounts:account",
      rawData: {
        type: "account",
        external_id: "{{ account.id }}",
        name: "{# pyagentspec-input-hint (do not remove): {{ account }} #}{{ account.name }}",
        external_source: "{{ account.provider }}",
        external_workspace: "{{ account.workspace }}",
      },
    },
  });
});
