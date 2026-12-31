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
  .map((c) => `${c.from_node.$component_ref}${c.from_branch ? `[${c.from_branch}]` : ""} > ${c.to_node.$component_ref}`)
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
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai" });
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

test("the filing, the kept original and the refusal are calls to the application's passthrough", () => {
  for (const id of ["file_company", "keep_original", "refuse_review"]) {
    assert.deepEqual([refs[id].component_type, refs[id].url, refs[id].http_method], ["ApiNode", "{{CINATRA_BASE_URL}}/api/agents/passthrough", "POST"], id);
  }
});

test("the flow lists each step that its connections name, once", () => {
  const named = oas.control_flow_connections.flatMap((c) => [c.from_node.$component_ref, c.to_node.$component_ref]);
  assert.deepEqual(oas.nodes.map((n) => n.$component_ref).sort(), [...new Set(named)].sort());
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
    "company_branch[default] > no_company",
    "company_branch[found] > file_company",
    "company_record > company_branch",
    "discover > company_record",
    "discovery_summary > end",
    "file_company > keep_original",
    "keep_original > review_target",
    "no_company > end",
    "refuse_review > review_not_approved",
    "review_answer_branch[approved] > write_company",
    "review_answer_branch[default] > refuse_review",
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
    "company_record.unavailable > no_company.unavailable",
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

/**
 * The first argument of each call in a jq program that takes a pattern, in order. The program is read
 * token by token, so spaces, line breaks and comments make no difference, and text inside a string is
 * no call. A string with code in it is refused, because a call could stand there. An argument that is anything but one plain string is given with a "code: " in front.
 */
const TAKES_PATTERN = new Set(["test", "match", "capture", "scan", "split", "splits", "sub", "gsub"]);
function patternsOf(program) {
  const tokens = [...program.matchAll(/#[^\n]*|"(?:[^"\\]|\\[\s\S])*"|[.$@]?[A-Za-z_]\w*|\s+|[\s\S]/g)].map((m) => m[0]).filter((t) => !/^(#|\s)/.test(t));
  for (const token of tokens) assert.ok(!token.startsWith('"') || /^"(?:[^"\\]|\\[^(])*"$/.test(token), `code inside a string: ${token}`);
  const found = [];
  tokens.forEach((name, i) => {
    if (!TAKES_PATTERN.has(name) || tokens[i + 1] !== "(") return;
    const argument = [];
    for (let depth = 0, at = i + 2; at < tokens.length; at += 1) {
      if (depth === 0 && (tokens[at] === ")" || tokens[at] === ";")) break;
      if ("([{".includes(tokens[at])) depth += 1;
      if (")]}".includes(tokens[at])) depth -= 1;
      argument.push(tokens[at]);
    }
    const [text] = argument;
    const plain = argument.length === 1 && text.startsWith('"');
    found.push(plain ? text.slice(1, -1) : `code: ${argument.join(" ")}`);
  });
  return found;
}

test("every call that takes a pattern is found, however it is written", () => {
  const program = 'def x: test("a"); x';
  assert.deepEqual(patternsOf(program), ["a"]);
  for (const [more, pattern] of [
    ['test( "b" )', "b"], ['test (\n\t"b"; "i")', "b"], ['test # why\n ( # "c"\n "b")', "b"], ['gsub("b"; "c")', "b"], ['[ .[] | match("b") ]', "b"],
    ["test($b)", "code: $b"], ['test("b" + "c")', 'code: "b" + "c"'], ['test(("b"))', 'code: ( "b" )'], ['test(["b", "i"])', 'code: [ "b" , "i" ]'],
  ]) {
    assert.deepEqual(patternsOf(`${program} | ${more}`), ["a", pattern], more);
  }
  for (const none of ['"test(\\"b\\")"', "# test(\"b\")", ".test", "$test", 'contest("b")']) assert.deepEqual(patternsOf(`${program} | ${none}`), ["a"], none);
  for (const hidden of ['"\\(.name | test("b"))"', 'test("\\(.b)")']) assert.throws(() => patternsOf(`${program} | ${hidden}`), /code inside a string/, hidden);
  // So one more pattern in a program of the flow is one more entry in the list below.
  for (const step of Object.values(refs)) {
    for (const own of Object.values(step.output_values ?? {})) assert.deepEqual(patternsOf(`${own} | test( "unexpected" )`), [...patternsOf(own), "unexpected"]);
  }
});

test("the flow programs use these patterns and no others, and each check of a value is held to the whole text", () => {
  // The flow has them as jq text, so each backslash stands twice.
  // The form of an ID has one definition: a value is an ID when it is of this form as a whole, and a web
  // result holds one when any of its texts has this form somewhere.
  const WHOLE_ID = String.raw`code: "\\A" + crmForm + "\\z"`;
  const ID_INSIDE = "code: crmForm";
  const UTF8 = String.raw`\\A([^%]|%[0-7][0-9a-f]|%(c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]|%e0%[ab][0-9a-f]%[89ab][0-9a-f]|%e[1-9a-cef](%[89ab][0-9a-f]){2}|%ed%[89][0-9a-f]%[89ab][0-9a-f]|%f0%[9ab][0-9a-f](%[89ab][0-9a-f]){2}|%f[1-3](%[89ab][0-9a-f]){3}|%f4%8[0-9a-f](%[89ab][0-9a-f]){2})*\\z`;
  const NOT_BLANK = String.raw`\\S`;
  const NO_SPACE = String.raw`\\A\\S+\\z`;
  // One check reads the CRM IDs in both programs: the escapes of an ID and what is decoded, then the form.
  const ID = ["(?<s>(%[0-9A-Fa-f]{2})+)", "%(..)", UTF8, WHOLE_ID, ":"];
  // Each program for itself, in the order it has them.
  const patterns = {};
  for (const [id, step] of Object.entries(refs)) {
    for (const [title, program] of Object.entries(step.output_values ?? {})) {
      const found = patternsOf(program);
      if (found.length > 0) patterns[`${id}.${title}`] = found;
    }
  }
  assert.deepEqual(patterns, {
    "company_record.verdict": [...ID, ID_INSIDE, NOT_BLANK],
    "company_record.title": [NOT_BLANK],
    // The ID of the item, then the ID of its version.
    "review_answer_check.verdict": [NO_SPACE, NO_SPACE],
    "review_answer_check.targets": [NO_SPACE, NO_SPACE],
    "review_answer_check.update": [NOT_BLANK],
    "account_pointer.crmAccounts": ID,
  });
});

test("every program that reads an ID of the CRM has the one definition of its form", () => {
  const definition = String.raw`def crmForm: "crm:[^:\\s]+:[^:\\s]*:[^:\\s]+"; def scoped: type == "string" and test("\\A" + crmForm + "\\z") and utf8; `;
  const readers = [];
  for (const [id, step] of Object.entries(refs)) {
    for (const [title, program] of Object.entries(step.output_values ?? {})) {
      if (!/crm:|crmForm|scoped|crmIds/.test(program)) continue;
      readers.push(`${id}.${title}`);
      assert.equal(program.split(definition).length, 2, `${id}.${title}`);
      assert.doesNotMatch(program.replace(definition, ""), /crm:|def (crmForm|scoped)\b/, `${id}.${title}`);
    }
  }
  assert.deepEqual(readers, ["company_record.verdict", "account_pointer.crmAccounts"]);
});

test("the verdict and the targets come from the same check of the review", () => {
  const { verdict, targets } = refs.review_answer_check.output_values;
  const [ending, all] = [' if approved == [] then "refused" else "approved" end', " approved"];
  assert.ok(verdict.endsWith(ending) && targets.endsWith(all));
  assert.equal(verdict.slice(0, -ending.length), targets.slice(0, -all.length));
});

test("each connection leads from an output its step declares to an input its step declares", () => {
  const titles = (list) => (list ?? []).map((entry) => entry.title);
  // The end step gives what it gets; a map step gets the inputs of its flow under their "iterated_" names.
  const gets = (step) => step.component_type === "EndNode" ? titles(step.outputs)
    : step.component_type === "MapNode" ? titles(refs[step.subflow.$component_ref].inputs).map((title) => `iterated_${title}`) : titles(step.inputs);
  for (const part of [oas, refs.save_one_account]) {
    const steps = part.$referenced_components;
    for (const e of part.data_flow_connections) {
      const [from, to] = [steps[e.source_node.$component_ref], steps[e.destination_node.$component_ref]];
      assert.ok(titles(from.component_type === "StartNode" ? from.inputs : from.outputs).includes(e.source_output), `${from.id} does not declare ${e.source_output}`);
      assert.ok(gets(to).includes(e.destination_input), `${to.id} does not declare ${e.destination_input}`);
    }
  }
});
