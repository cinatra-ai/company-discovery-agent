// The pointers of the written records, in runs of the whole shipped flow. The
// answers of the two model steps are played: the tests hold what the flow does
// with an answer and what the instructions ask for, not what a model does.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { approval, flow, madeUpCrm, pointerStore, runFlow } from "./flow-run.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const refs = flow.$referenced_components;

const RUN = { cinatra_run_id: "run-1", companyName: "Acme", domain: "acme.com" };
const WEB = { sourceProvider: "web", name: "Acme", domain: "acme.com", original: { url: "https://acme.com" } };

/** One run. `found` is the answer of the search step, `write` plays the write step, `save` takes a pointer. */
function run({ found = WEB, write, save, id = "run-1" }) {
  let item;
  return runFlow({ ...RUN, cinatra_run_id: id }, (step, given, body) => {
    if (step === "discover") return { result: JSON.stringify(found) };
    if (step === "file_company") item = given.content;
    if (step === "file_company") return { artifactId: "item-1", representationRevisionId: "revision-1" };
    if (step === "review_company") return { reviewDecision: approval(given.reviewTargets) };
    if (step === "write_company") return write(item, given.update);
    if (step === "save_account_pointer") return save(body);
    assert.equal(step, "keep_original");
  });
}
const answer = (accountId, accountName = "Acme") => () => ({ accountId, accountName, wasMerged: false });
const failing = () => { throw new Error("not saved"); };
const never = () => assert.fail("a pointer was saved");

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.deepEqual([dep.kind, dep.edgeType, dep.requirement], ["connector", "runtime", "required"]);
});

test("the flow, not the model, makes the pointer from the ID the CRM returned", () => {
  const { outputs, data } = refs.write_company;
  assert.deepEqual(outputs.map((o) => [o.title, o.type]), [["accountId", "string"], ["accountName", "string"], ["wasMerged", "boolean"]]);
  assert.doesNotMatch(data.system, /percent-decode|pointer|workspace/);
  assert.match(data.system, /On success return accountId exactly as the CRM returned it, accountName as the name the CRM returned, and wasMerged true for update and false for create\./);
  const [list] = refs.account_pointer.outputs;
  assert.deepEqual([list.title, list.type], ["crmAccounts", "array"]);
  assert.deepEqual([...list.items.required].sort(), ["id", "name", "provider", "workspace"]);
});

test("one objects_save call under the run saves the record the CRM connector writes today", () => {
  const sent = [];
  const done = run({ write: answer("crm:hub:team:42", 'Acme "West"'), save: (body) => sent.push(body) });
  assert.equal(done.state, "completed", done.why);
  assert.deepEqual(sent, [{
    tool: "objects_save",
    agent_run_id: "run-1",
    input: {
      typeHint: "@cinatra-ai/entity-accounts:account",
      rawData: { type: "account", external_id: "42", external_source: "hub", external_workspace: "team", name: 'Acme "West"' },
    },
  }]);
  const { save_account_pointer: step } = refs.save_one_account.$referenced_components;
  assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
  assert.equal(step.http_method, "POST");
  assert.equal(step.metadata.cinatra.requiresApproval, false);
  assert.deepEqual(done.trace.slice(done.trace.indexOf("write_company")),
    ["write_company", "account_written", "account_pointer", "save_account_pointers", "discovery_summary", "end"]);
});

test("a failed CRM write saves no pointer", () => {
  // The instructions name the answer for a write that failed or was not made.
  const stated = refs.write_company.data.system.match(/On failure or without a single target return (\{.*\})\.$/);
  assert.ok(stated, "the instructions name no answer for a failed write");
  const done = run({ write: () => JSON.parse(stated[1]), save: never });
  assert.equal(done.state, "completed", done.why);
  assert.deepEqual(done.outputs, { accountId: "", wasMerged: false, apolloOrganizationId: "" });
});

test("the pointer has the decoded parts of the ID the CRM returned", () => {
  const whole = ["\u0001", "\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}"];
  for (const [id, name, parts] of [
    ["crm:hub%3Aeu:team%20a:42%2F7", "Acme `West`", ["hub:eu", "team a", "42/7"]],
    ["crm:hub::9", "", ["hub", "", "9"]],
    ["crm:hub:M%C3%BCnchen%20%E2%82%AC%F0%9F%98%80:a%253Ab", "Acme", ["hub", "München €😀", "a%3Ab"]],
    ...whole.map(encodeURIComponent).flatMap((part, i) => [part, part.toLowerCase()].map((id) => [`crm:hub:team:${id}`, "Acme", ["hub", "team", whole[i]]])),
  ]) {
    const pointers = pointerStore();
    assert.equal(run({ write: answer(id, name), save: pointers.save }).state, "completed", id);
    const [external_source, external_workspace, external_id] = parts;
    assert.deepEqual(pointers.rows(), [{ type: "account", external_id, external_source, external_workspace, name }]);
  }
});

test("an answer without a whole scoped ID stops the run and saves nothing", () => {
  const broken = [
    "%", "%4", "%GG", "A%2", "%80", "%C1%81", "%C0%80", "%C3", "%C3A", "%C3%28", "%E0%81%81", "%E2%82",
    "%ED%A0%80", "%F0%80%80%80", "%F0%9F%98", "%F4%90%80%80", "%F5%80%80%80", "%FF",
  ];
  for (const part of broken) assert.throws(() => decodeURIComponent(part), part);
  const ids = [
    ...broken.flatMap((part) => [`crm:hub:team:${part}`, `crm:hub:${part}:42`, `crm:${part}:team:42`]),
    "42", "crm:hub:42", "crm::team:42", "crm:hub:team:42\n", "crm:hub:team:4:2", " ",
  ];
  for (const id of ids) {
    const done = run({ write: answer(id), save: never });
    assert.deepEqual([done.state, done.at], ["failed", "account_pointer"], JSON.stringify(id));
  }
});

test("a run after a failed save finds the account it created, updates it and saves its pointer: one record, one pointer", () => {
  // The search is a model step. Its instructions ask for the CRM first and for the row it found, unchanged.
  const { system } = refs.discover.data;
  assert.match(system, /Search the CRM again with the verified name and domain before treating it as new\./);
  assert.match(system, /always the CRM search row with its exact scoped id for a match/);
  assert.match(system, /Set sourceProvider to crm for a match and web for a new company\./);

  const crm = madeUpCrm();
  const pointers = pointerStore();
  const search = () => {
    const [row] = crm.rows().filter((r) => r.domain === RUN.domain);
    return row ? { ...WEB, sourceProvider: "crm", original: row } : WEB;
  };
  const write = (item, update) => {
    const row = crm.write(item, update);
    return { accountId: row.id, accountName: row.name, wasMerged: update };
  };
  let tries = 0;
  const first = run({ found: search(), write, save: () => { tries += 1; failing(); } });
  assert.deepEqual([first.state, first.at, tries], ["failed", "save_account_pointers", 3]);
  assert.equal(crm.rows().length, 1);
  assert.deepEqual(pointers.rows(), []);

  for (const id of ["run-2", "run-3"]) {
    const later = run({ found: search(), write, save: pointers.save, id });
    assert.equal(later.state, "completed", later.why);
    assert.deepEqual([later.outputs.accountId, later.outputs.wasMerged], [crm.rows()[0].id, true]);
    assert.equal(crm.rows().length, 1, "a later run made a second record");
    assert.deepEqual(pointers.rows(), [
      { type: "account", external_id: "1/7", external_source: "hub:eu", external_workspace: "team a", name: "Acme" },
    ]);
  }
});

test("the same record ID in two CRM workspaces gives two pointers", () => {
  const pointers = pointerStore();
  for (const id of ["crm:hub:team%20a:1", "crm:hub:team%20b:1"]) assert.equal(run({ write: answer(id), save: pointers.save }).state, "completed");
  assert.deepEqual(pointers.rows().map((r) => [r.external_workspace, r.external_id]), [["team a", "1"], ["team b", "1"]]);
});
