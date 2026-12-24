# v0.3.2

**Behaviour change.** With `FORMA_MUTATION_MODE=client_approval_only`, a client must send `dry_run=false` explicitly to execute. An omitted or `true` flag now returns only a preview. The default mode, `preview_required`, keeps its two-step flow. `FORMA_MUTATION_MODE=readonly` and `FORMA_READONLY=true` both reject mutation calls, including previews.

**Identifier checks.** Project, issue and other resource ids are validated and encoded before they become part of an Autodesk API path. An id that contains path characters is refused, so it cannot point a call at a project outside the allow-list.

**Audit log.** An `executing` entry is written before each mutation runs. Pair it with the outcome using `operation_id`, and check APS before retrying an unmatched intent. If intent logging fails in fail-closed mode after the token was consumed, obtain a new preview.

**Tool annotations.** Every tool declares the MCP hints `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`.

**Dependencies.** Production dependencies are refreshed, including `cross-spawn` 7.1.2 and `axios` 1.22 or later.

**Read tools fixed.**

- `issues_list_root_causes` and `issues_list_attachments` no longer answer 404.
- `admin_list_projects`, `admin_list_companies` and `admin_list_users` return rows instead of an empty list. The `admin_list_projects` status filter accepts `active`, `pending`, `archived` and `suspended`; `inactive` is no longer accepted. `admin_list_users` returns at most 100 rows per page.
- `admin_get_project` returns camelCase fields (`startDate`, not `start_date`) and refuses a project outside the named hub.
- `md_get_properties` with `group_by` names the unit found in the model values. It used to say ft² for every model, including metric ones.
- `mp_diff_versions` counts every changed row and lists added, removed, moved and reshaped elements first. On large models it could leave added and removed elements out of the detail list.
