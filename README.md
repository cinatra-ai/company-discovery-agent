# Company Discovery Agent

Enter a company name, a domain, or both. The agent normalizes the host, searches the connected CRM and checks the web. It matches by domain first and uses the name when no domain is available. If it cannot verify a single company, it ends without filing an item or opening a card.

The agent files a Company item for this run and keeps the original search result in the CRM artifact extension's `companies` table. You review the item and then check the approved revision on the publish card; an existing account's ID appears alongside it. Rejecting the review or choosing **Do not allow** leaves the CRM unchanged. On **Allow**, the connector takes the name and domain from the released revision, updates the matched account or creates a new one, and the flow saves the account pointer.

**Install.** Add `@cinatra-ai/company-discovery-agent` with `@cinatra-ai/crm-artifacts` and `@cinatra-ai/crm-connector` (^0.1.7), and connect a CRM. Apollo is optional.

**API contract.** Inputs: `companyName`, `domain` or both, and the optional `apolloLookup` (default `true`). Outputs: the CRM's scoped `accountId`, `wasMerged` (true for an update) and `apolloOrganizationId` when available. An empty result has an empty account ID and `wasMerged` set to false.

**Development.** The flow lives in `cinatra/oas.json`. The contract tests use Node's test runner and jq.

## Works with

- Apollo
- Twenty (default CRM)

## Capabilities

- Find a company by name or domain without writing to the CRM
- File the company as an item with its original search result
- Ask a person to review the item and to release the approved revision
- Create or update the account only after the release
- Save the account pointer after the write
