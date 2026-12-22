# Seshat Finance

## Project specialists

Use the project-scoped Codex agents in `.codex/agents/` for substantive development work: `backend-dev`, `frontend-dev`, `qa-engineer`, `devops-engineer`, and `code-reviewer`. Keep the primary session responsible for scope, ordering, decisions, integration, and reporting. Delegate only the specialists needed for the current story, with a bounded brief naming the Jira issue, acceptance criteria, checkout, owned files, dependencies, and required evidence. Prefer a fresh agent context with that brief. Do not assign two agents to edit the same files; serialize dependent work. These agents follow this file and the user's instructions. Do not create separate user-facing chats for delegation.

## Workspace and versioning

Keep new agent checkouts, worktrees, and development artifacts for this project inside `D:\SeshatFinance`. Do not create sibling project folders or agent worktrees elsewhere. Before reusing an existing checkout, inspect its Git status, branch, and worktree registration; do not move or remove existing external worktrees as part of this rule. Develop each increment on a branch in this repository and publish its commits and pull request to the project's GitHub remote. Local folders are not the versioning record.

## Product boundary

- This application only records and organizes financial information.
- Never add capabilities that initiate, authorize, block, prevent, cancel, or modify external financial transactions.
- A confirmation records the user's declaration that an event occurred outside the application.

## Architecture

- Preserve the modular monolith: web, API, and worker.
- Keep Domain independent from frameworks, ORM, HTTP, storage, and providers.
- Presentation calls Application use cases; Infrastructure implements Application ports.
- The API is the only financial write boundary. The browser never writes financial tables directly.
- Do not access another module's internal repository or tables.
- Record significant architectural changes as ADRs.

## Financial correctness

- Never use JavaScript number for money or precision-sensitive rates.
- Money always carries an explicit currency.
- Composite financial writes must be atomic and idempotent.
- Preserve the invariants in 08-catalogo-de-invariantes-seshat-finance.md.
- Inject clocks and identifiers in domain and application code.

## Code

- Use strict TypeScript and explicit public return types.
- Use English for code, APIs, database names, logs, and commits; use pt-BR for user-facing copy.
- Use kebab-case files, PascalCase types, camelCase values, and snake_case database identifiers.
- Validate every external input and authorize every server-side action.
- Do not expose Prisma models through API contracts.
- Do not add a production dependency without justification.

## Security and privacy

- Never commit secrets or real personal financial data.
- Never log financial values, transaction descriptions, account numbers, tokens, OTPs, or attachments.
- Keep storage private and use signed URLs.
- Apply least privilege and reauthentication for sensitive operations.

## Testing

- Add regression tests with every bug fix.
- Test affected financial invariants for changes to balances, statements, installments, forecasts, imports, or net worth.
- Use unit tests for Domain, PostgreSQL integration tests for persistence, and Playwright for critical journeys.
- Run formatting, lint, type checking, and affected tests before completion.
- CI (`.github/workflows/ci.yml`) runs the gates in parallel jobs: `static`, `unit`, `e2e` (two Playwright shards), `integration` (two database shards) and `integration-rest`. The final `quality` job is the only check required by `main` and passes only when every other job succeeded. After an unrelated failure, use `gh run rerun <run-id> --failed`: it repeats only the failed jobs and `quality`.
- To add, move, or remove a CI gate, change `requiredGates` in `tools/verify-ci-gates.mjs` in the same pull request. `pnpm test:ci` and `pnpm test` reject a workflow that lost a gate.
- If Docker or Testcontainers reports that no container runtime is available, start Docker Desktop, wait for the engine to become ready, and rerun the affected integration tests before reporting an environment limitation or leaving the verification pending.

## Change discipline

- Develop each backlog increment on its own descriptive branch; never commit directly to main.
- Keep branch scope aligned with one reviewable backlog increment and publish it before starting the next branch.
- Preserve existing identifiers in requirements and architecture documents.
- Update requirements, rules, acceptance criteria, invariants, and traceability when behavior changes.
- Keep commits small and use Conventional Commits.
- Inspect the final diff and do not overwrite unrelated user changes.

## Jira blockers

- Move a Jira item to **Bloqueado** when implementation cannot proceed safely because a product, domain, security, privacy, architectural, or acceptance-criteria decision is missing.
- When leaving that task, first add a concise comment identifying the unresolved decision, affected requirement or invariant, and the condition for resuming work; then move it to **Bloqueado**. Do not use **Bloqueado** for ordinary implementation work, review feedback, transient environment failures, or work that can safely continue in the same task.
- When the decision is recorded, resume implementation. At the next Jira update boundary, move the item from **Bloqueado** to the accurate active status or **Done** and link the decision to the implementation evidence.

## Jira completion per task

- Read Jira when needed to understand or triage a story. Write to Jira only at a task boundary: after the scoped work is complete and the required CI has passed, or immediately before switching to another task for any reason. Do not add progress comments or transition statuses while continuing work on the same task.
- At that boundary, add one concise evidence comment and set the accurate status. Include completed verification and precisely what remains if the task is unfinished; avoid separate comments for each intermediate commit, CI run, or review step.
- Move an item to **Done** only when its scoped implementation is complete, the required formatting, linting, type checking and affected tests have passed, relevant financial invariants have been checked, and the work is committed and published in its reviewable branch or pull request. Include links or identifiers for the commit, pull request and verification in the Jira comment.
- If any of those completion conditions is pending, do not move the item to **Done**. Keep it in the applicable active/review status and comment precisely what remains. If a missing decision prevents safe progress, use **Bloqueado** following the blocker rules above.
- Do not switch to another task or finish a completed task without this boundary update, unless no Jira item is in scope; state that exception explicitly in the final report.

## Sprint execution cadence

- Work through all detailed BDD/Gherkin stories in the planned sprints. Triage the backlog in batches, then implement each story on its own reviewable branch without repeatedly redoing the same discovery.
- Favor focused local verification and the required quality gates. Do not spend time repeatedly checking GitHub or Jira for a response after an action has been submitted.
- Use the project's signed GitHub and Jira webhooks as the completion signal for asynchronous events. Wait for the corresponding event instead of polling either provider. If a webhook fails or is unavailable, record the failure once and continue with independent work; use a direct status check only when needed to resolve that specific failure.
- Before moving to the next safe story after publishing an increment, perform the single Jira boundary update for the story being left. Document any missing decision that makes a story unsafe to implement and move that story to **Bloqueado** using the Jira blocker process above.
