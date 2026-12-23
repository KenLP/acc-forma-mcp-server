# Unreleased

Clients using client_approval_only must send `dry_run=false` explicitly to execute after approval. Omitted or true now returns only a preview. Both `FORMA_MUTATION_MODE=readonly` and `FORMA_READONLY=true` reject mutation calls, including previews.

Audit consumers should pair `executing` with the outcome using `operation_id`. Check APS before retrying an unmatched intent. If fail-closed intent logging fails after token consumption, obtain a new preview.
