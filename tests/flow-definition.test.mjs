// The definition this agent ships: which flow it is, which model it asks for,
// what its start step asks a person, where its model step calls, and what the
// run ends on. A change of the flow changes this file in the same pull request.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components;
const cinatra = oas.metadata.cinatra;
const titlesAndTypes = (list) => Object.fromEntries(list.map((entry) => [entry.title, entry.type]));

// The connections as sorted text, so that their place in the file does not count.
const dataWires = oas.data_flow_connections
  .map((c) => `${c.source_node.$component_ref}.${c.source_output} > ${c.destination_node.$component_ref}.${c.destination_input}`)
  .sort();
const controlWires = oas.control_flow_connections
  .map((c) => `${c.from_node.$component_ref} > ${c.to_node.$component_ref}`)
  .sort();

// Every call to the application's model bridge, also inside a flow that another step runs.
const modelCalls = (value) => {
  if (!value || typeof value !== "object") return [];
  const own = value.component_type === "ApiNode" && String(value.url).includes("/api/llm-bridge") ? [value] : [];
  return [...own, ...Object.values(value).flatMap(modelCalls)];
};

// The start step's inputs that nothing accounts for. A person is asked for an
// input, or it is declared as plumbing; one in neither list is silently left to
// the caller. The flow that a map step runs for each entry asks nobody: there the
// lists do not count, and the map step has to be given every input.
const givenTo = (flow, step) =>
  new Set(
    flow.data_flow_connections
      .filter((edge) => edge.destination_node.$component_ref === step)
      .map((edge) => edge.destination_input),
  );
const openInputs = (flow, at = "", runBy = []) => {
  const open = [];
  for (const [id, component] of Object.entries(flow.$referenced_components ?? {})) {
    if (component.component_type === "StartNode") {
      const lists = component.metadata?.cinatra ?? {};
      const listed = [...(lists.required ?? []), ...(lists.hidden ?? [])];
      for (const { title } of component.inputs ?? []) {
        const settled = runBy.length > 0 ? runBy.every((fed) => fed.has("iterated_" + title)) : listed.includes(title);
        if (!settled) open.push(at + id + ": " + title);
      }
    }
    if (component.component_type === "MapNode" && component.subflow?.component_type === "Flow") {
      open.push(...openInputs(component.subflow, at + id + ".", [givenTo(flow, id)]));
    }
    if (component.component_type === "Flow") {
      const steps = Object.entries(flow.$referenced_components)
        .filter(([, c]) => c.component_type === "MapNode" && c.subflow?.$component_ref === id)
        .map(([step]) => givenTo(flow, step));
      open.push(...openInputs(component, at + id + ".", steps));
    }
  }
  return open;
};

test("the definition is an Agent Spec 26.1.0 flow that names this package", () => {
  assert.equal(oas.agentspec_version, "26.1.0");
  assert.equal(oas.component_type, "Flow");
  assert.equal(pkg.name, "@cinatra-ai/company-discovery-agent");
  assert.equal(cinatra.packageName, pkg.name);
});

test("the flow asks for this model and nothing else", () => {
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai", preferredModel: "gpt-5.5" });
});

test("the flow declares no toolboxes", () => {
  assert.ok(!Object.hasOwn(cinatra, "toolboxes"), "metadata.cinatra.toolboxes is declared");
});

test("the model step calls the application's model bridge under this agent's id and names no skill path", () => {
  const calls = modelCalls(oas);
  assert.deepEqual(calls.map((step) => step.id), ["discover", "write_company"]);
  for (const step of calls) {
    assert.equal(step, refs[step.id]);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
    assert.equal(step.http_method, "POST");
    assert.deepEqual(step.data.cinatra_llm, cinatra.llm);
    assert.equal(step.data.agent_id, "company-discovery-agent");
    // The bridge finds the skill from the agent id; a path here would bypass that.
    assert.equal(step.data.skill_source_path, undefined);
  }
});

test("the start step asks for these inputs and declares the others as plumbing", () => {
  assert.equal(oas.start_node.$component_ref, "start");
  const { required, hidden } = refs.start.metadata.cinatra;
  // The run asks for these one after the other, so their order counts.
  assert.deepEqual(required, ["companyName", "domain"]);
  assert.deepEqual([...hidden].sort(), ["apolloLookup", "cinatra_run_id"]);
  assert.deepEqual([...required, ...hidden].sort(), refs.start.inputs.map((i) => i.title).sort());
  assert.deepEqual(oas.inputs.map((i) => i.title).sort(), refs.start.inputs.map((i) => i.title).sort());
});

test("every start step input is asked for, declared as plumbing or given by the map step", () => {
  assert.deepEqual(openInputs(oas), []);
});

test("a second model call inside a flow that a step runs is counted", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_account;
  inner.$referenced_components.second_call = { ...refs.discover, id: "second_call" };
  const ids = modelCalls(flow).map((step) => step.id);
  assert.equal(ids.length, modelCalls(oas).length + 1);
  assert.ok(ids.includes("second_call"));
});

test("an input that the map step does not give is reported, also when it is listed", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_account;
  const start = inner.$referenced_components.one_account_start;
  const extra = { title: "extra", type: "string" };
  inner.inputs.push(extra);
  start.inputs.push(extra);
  start.metadata = { cinatra: { hidden: ["extra"] } };
  assert.deepEqual(openInputs(flow), ["save_one_account.one_account_start: extra"]);
  const [step] = Object.keys(refs).filter((id) => refs[id].subflow?.$component_ref === "save_one_account");
  const fed = { destination_node: { $component_ref: step }, destination_input: "iterated_extra" };
  flow.data_flow_connections.push(fed);
  assert.deepEqual(openInputs(flow), []);
});

test("the run ends on these values", () => {
  for (const outputs of [refs.end.outputs, oas.outputs]) {
    assert.deepEqual(titlesAndTypes(outputs), {
      accountId: "string",
      wasMerged: "boolean",
      apolloOrganizationId: "string",
    });
  }
});

test("only the approval path reaches the CRM write and pointer save", () => {
  assert.deepEqual(controlWires, [
    "account_pointer > save_account_pointers",
    "account_written > account_pointer",
    "company_branch > file_company",
    "company_branch > no_company",
    "company_record > company_branch",
    "discover > company_record",
    "discovery_summary > end",
    "file_company > keep_original",
    "keep_original > review_target",
    "no_company > end",
    "refuse_review > review_not_approved",
    "review_answer_branch > refuse_review",
    "review_answer_branch > write_company",
    "review_answer_check > review_answer_branch",
    "review_answer_wrap > review_answer_check",
    "review_company > review_answer_wrap",
    "review_not_approved > end",
    "review_target > review_company",
    "save_account_pointers > discovery_summary",
    "start > discover",
    "write_company > account_written",
  ]);
  assert.deepEqual(dataWires, [
    "account_pointer.crmAccounts > save_account_pointers.iterated_account",
    "account_written.output > account_pointer.text",
    "company_record.apolloOrganizationId > end.apolloOrganizationId",
    "company_record.content > file_company.content",
    "company_record.domain > keep_original.domain",
    "company_record.name > keep_original.name",
    "company_record.original > keep_original.original",
    "company_record.recordId > review_answer_wrap.recordId",
    "company_record.sourceProvider > keep_original.sourceProvider",
    "company_record.title > file_company.title",
    "company_record.verdict > company_branch.verdict",
    "discover.result > company_record.text",
    "file_company.artifactId > keep_original.artifactId",
    "file_company.artifactId > review_answer_wrap.artifactId",
    "file_company.artifactId > review_target.artifactId",
    "file_company.representationRevisionId > keep_original.representationRevisionId",
    "file_company.representationRevisionId > review_target.representationRevisionId",
    "review_answer_check.targets > write_company.targets",
    "review_answer_check.update > write_company.update",
    "review_answer_check.verdict > review_answer_branch.verdict",
    "review_answer_wrap.output > review_answer_check.text",
    "review_company.reviewDecision > review_answer_wrap.reviewDecision",
    "review_target.output > review_company.reviewTargets",
    "start.apolloLookup > discover.apolloLookup",
    "start.cinatra_run_id > discover.agent_run_id",
    "start.cinatra_run_id > file_company.cinatra_run_id",
    "start.cinatra_run_id > keep_original.cinatra_run_id",
    "start.cinatra_run_id > refuse_review.cinatra_run_id",
    "start.cinatra_run_id > save_account_pointers.iterated_agent_run_id",
    "start.cinatra_run_id > write_company.agent_run_id",
    "start.companyName > discover.companyName",
    "start.domain > discover.domain",
    "write_company.accountId > account_written.accountId",
    "write_company.accountId > discovery_summary.accountId",
    "write_company.accountId > end.accountId",
    "write_company.accountName > account_written.accountName",
    "write_company.wasMerged > discovery_summary.wasMerged",
    "write_company.wasMerged > end.wasMerged",
  ]);
});

test("every pattern of the flow programs is held to the whole text, and one check reads the CRM IDs", () => {
  const programs = Object.values(refs).flatMap((step) => Object.values(step.output_values ?? {}));
  const patterns = programs.flatMap((program) =>
    [...program.matchAll(/\b(?:test|match|capture|scan|split|splits|sub|gsub)\("((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]));
  assert.ok(patterns.length > 5);
  // `$` also stands before a last line break; outside a character class neither anchor may be used.
  for (const pattern of patterns) assert.doesNotMatch(pattern.replace(/\[[^\]]*\]/g, ""), /[$^]/, pattern);
  const checks = programs.filter((program) => program.includes("crm:")).map((program) => program.match(/^def hex: .*?def identity: [^;]*;/)?.[0]);
  assert.equal(checks.length, 2);
  assert.equal(new Set(checks).size, 1, "a step reads a CRM ID in its own way");
  assert.ok(checks[0]);
});
