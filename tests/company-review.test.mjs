import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const steps = flow.$referenced_components;

function extract(step, value) {
  const input = JSON.stringify(value);
  return Object.fromEntries(step.outputs.map(({ title }) => {
    const program = step.output_values[title];
    return [title, JSON.parse(execFileSync("jq", ["-c", program], { input, encoding: "utf8" }))];
  }));
}

function next(id, verdict) {
  const branch = steps[id].mapping[verdict] ?? "default";
  return flow.control_flow_connections.find((edge) =>
    edge.from_node.$component_ref === id && edge.from_branch === branch
  ).to_node.$component_ref;
}

test("search only reads and an empty result skips filing and both cards", () => {
  const search = steps.discover;
  assert.equal(search.metadata.cinatra.riskClass, "read_only");
  assert.deepEqual(search.metadata.cinatra.tools, ["crm_account_search", "web_search", "apollo_administration_get"]);
  assert.ok(search.data.toolbox_ids.includes("web_search"));
  assert.doesNotMatch(JSON.stringify(search), /crm_account_(create|update)|objects_save|extension_data/);
  for (const result of [{}, { name: "Acme" }, { sourceProvider: "web", original: { url: "example.com" } }]) {
    assert.equal(next("company_branch", extract(steps.company_record, result).verdict), "no_company");
  }
});

test("one company is filed under the run and its original stays in the artifact table", () => {
  const original = { id: "crm:provider:workspace:42", name: 'Acme "North"', extra: { count: 3 } };
  const result = { name: original.name, domain: "example.com", sourceProvider: "crm", original };
  const record = extract(steps.company_record, result);
  assert.equal(next("company_branch", record.verdict), "file_company");
  assert.equal(record.recordId, original.id);
  assert.deepEqual(JSON.parse(record.original), original);
  assert.deepEqual(JSON.parse(record.content), {
    cinatraCrmRecord: 1, kind: "company", name: original.name, domain: result.domain,
    website: null, industry: null, employeeCount: null, location: null, linkedinUrl: null,
    description: null, source: { provider: "crm", id: null, retrievedAt: null },
  });
  const web = extract(steps.company_record, { ...result, sourceProvider: "web" });
  assert.equal(web.recordId, "");
  assert.equal(web.verdict, "found");

  const filing = steps.file_company.data;
  assert.equal(filing.tool, "artifact_materialize");
  assert.equal(filing.agent_run_id, "{{ cinatra_run_id }}");
  assert.deepEqual(filing.input, {
    extension: "@cinatra-ai/crm-artifacts", objectTypeId: "@cinatra-ai/crm-artifacts:company",
    declaredMime: "application/vnd.cinatra.crm-company+json", node_id: "file_company",
    title: "{{ title }}", content: "{{ content }}",
  });
  const cache = steps.keep_original.data;
  assert.equal(cache.tool, "extension_data");
  assert.equal(cache.agent_run_id, filing.agent_run_id);
  assert.equal(cache.input.package, filing.input.extension);
  assert.equal(cache.input.operation, "insert");
  assert.equal(cache.input.table, "companies");
  assert.deepEqual(cache.input.values, {
    artifact_id: "{{ artifactId }}", artifact_revision_id: "{{ representationRevisionId }}",
    source_provider: "{{ sourceProvider }}", source_json: "{{ original }}",
    name: "{{ name }}", domain: "{{ domain }}",
  });
});

test("only a single approved revision of the filed company reaches the publish card", () => {
  const gate = steps.review_company;
  assert.equal(gate.component_type, "InputMessageNode");
  assert.equal(gate.metadata.cinatra.surfaceGateInputs, true);
  assert.equal(gate.metadata.cinatra.artifactReview.targetsInput, "reviewTargets");
  const artifactId = "company-1";
  const target = { artifactId, representationRevisionId: "regenerated" };
  const review = { envelopeVersion: 1, decision: "approved", targets: [target] };
  const name = 'Acme "North"';
  const check = (answer, recordId = "") => extract(steps.review_answer_check, { artifactId, answer, name, recordId });
  assert.equal(steps.review_target.template,
    '[{"artifactId": {{ artifactId | tojson }}, "representationRevisionId": {{ representationRevisionId | tojson }} }]');
  assert.match(steps.review_answer_wrap.template, /"answer": \{\{ reviewDecision \| tojson/);
  assert.match(steps.review_answer_wrap.template, /"artifactId": \{\{ artifactId \| tojson/);
  assert.match(steps.review_answer_wrap.template, /"name": \{\{ name \| tojson/);
  assert.match(steps.review_answer_wrap.template, /"recordId": \{\{ recordId \| tojson/);
  for (const recordId of ["crm:provider:workspace:42", ""]) {
    const approved = check(JSON.stringify({ approved: true, review }), recordId);
    assert.equal(next("review_answer_branch", approved.verdict), "write_company");
    assert.deepEqual(approved.targets, [target]);
    assert.deepEqual(approved.records, [{ artifactId, name, recordId }]);
  }
  for (const answer of [
    "", "invalid", JSON.stringify({ approved: false, review }),
    JSON.stringify({ review: { ...review, decision: "rejected" } }),
    ...[{ decision: "rejected" }, { envelopeVersion: 2 }, { targets: [] }, { targets: [target, target] },
      { targets: [{ ...target, artifactId: "another" }] }, { targets: [{ ...target, representationRevisionId: " " }] }]
      .map((patch) => JSON.stringify({ approved: true, review: { ...review, ...patch } })),
  ]) {
    const refused = check(answer);
    assert.deepEqual(refused.targets, []);
    assert.deepEqual(refused.records, []);
    assert.equal(next("review_answer_branch", refused.verdict), "refuse_review");
  }
});

test("the host gates the only write and binds the update ID from a drawn row", () => {
  const write = steps.write_company;
  const meta = write.metadata.cinatra;
  assert.deepEqual(Object.values(steps).filter((s) => s.metadata?.cinatra?.publishes), [write]);
  assert.equal(meta.riskClass, "write");
  assert.equal(meta.requiresApproval, false);
  assert.deepEqual(meta.tools, ["crm_account_create", "crm_account_update"]);
  assert.deepEqual(meta.publishRows, [
    { kind: "artifacts", label: "Company", input: "targets" },
    { kind: "list", label: "Company", input: "records", columns: [
      { label: "Name", field: "name" },
      { label: "CRM account ID", field: "recordId" },
    ] },
  ]);
  assert.equal(write.inputs.find((i) => i.title === "targets").type, "array");
  const records = write.inputs.find((i) => i.title === "records");
  assert.equal(records.type, "array");
  assert.deepEqual(records.items.required, ["artifactId", "name", "recordId"]);
  assert.deepEqual(steps.review_answer_check.outputs.find((o) => o.title === "records"), records);
  assert.ok(!write.inputs.some((i) => i.title === "recordId"));
  assert.match(write.data.user, /\{\{ records \| tojson \}\}/);
  assert.match(write.data.system, /crm_account_update when records\[0\].recordId is nonempty or crm_account_create when it is empty, exactly once/);
  assert.match(write.data.system, /Pass only \{"artifactId": targets\[0\].artifactId, "representationRevisionId": targets\[0\].representationRevisionId\}/);
  assert.doesNotMatch(write.data.system, /recordJson|domainName|patch/);
});
