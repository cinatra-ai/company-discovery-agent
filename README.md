# Company Discovery Agent

Enter a company name, a domain, or both. The agent normalizes the host, searches the connected CRM and checks the web. It matches by domain first and uses the name when no domain is available. If it cannot verify a single company, it ends without filing an item or opening a card.

The agent files a Company item for this run and keeps the original search result in the CRM artifact extension’s `companies` table. Review the item, then check the approved revision on the publish card. An existing account’s ID appears alongside the item. Rejecting the review or choosing **Do not allow** leaves the CRM unchanged.

On **Allow**, the connector takes the name and domain from the released revision. It updates the matched account or creates a new one. The flow saves the account pointer after the write.

## Setup

Install `@cinatra-ai/company-discovery-agent` with `@cinatra-ai/crm-artifacts` and `@cinatra-ai/crm-connector` (^0.1.7) and connect a CRM. Apollo is optional. Set `apolloLookup` to `false` to skip the availability check. The administration lookup alone supplies no organization ID.

## Inputs and outputs

Supply `companyName`, `domain` or both. The optional `apolloLookup` defaults to `true`.

The flow returns the CRM’s scoped `accountId`, `wasMerged` (true for an update) and `apolloOrganizationId` when available. An empty result has an empty account ID and `wasMerged` set to false.

## Development

The flow lives in `cinatra/oas.json`. The contract tests use Node’s test runner and jq.
