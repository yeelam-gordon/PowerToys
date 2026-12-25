# Reviewed, incremental live UI verification

## Architecture

1. `ui-verification-observer.yml` observes review submission/edit/dismissal and inline
   comment changes with **no permissions and no checkout**. A fork cannot obtain a
   write token through that job. Actions has no native thread-resolved trigger:
   resolving a thread alone never starts expensive work. A fresh clean review or
   manual admission rechecks the full current state.
2. `ui-verification-controller.yml` runs trusted default-branch policy on PR
   metadata events, observer/CI workflow completion, external check completion,
   commit-status changes, or manual admission. Its write token can
   dispatch workflows, but it never checks out or executes candidate code.
3. `ui-verification.md` is compiled by official `github/gh-aw` **v1.4.8** into
   `ui-verification.lock.yml`. A deterministic job runs **before activation**, so
   ineligible/reusable requests do not start an AI engine. The Linux agent derives
   a Scenario B checklist; it does **not** launch Windows UI. A detection-accepted
   safe-output job revalidates before dispatching the Windows workflow.
4. `ui-verification-worker.yml` revalidates again **before allocating Windows**.
   A GitHub-hosted `windows-2025-vs2026` VM installs the exact `global.json` .NET SDK,
   pinned official Copilot CLI and pinned winapp release, checks/repairs the VS
   toolchain, then uses the trusted verification skill and typed local MCP bridge
   for essentials-first, scoped builds and real interactive UI checks.
5. Only validated command/assertion/raw screenshot/annotated story/finalized video receipts, successful process cleanup,
   and a final fresh review/head/scope gate produce the reusable success artifact.
   A successful Linux plan, an agent's prose, an empty test run, or an unfinished
   Windows workflow cannot produce reusable success.
6. A separate trusted reporting job runs after success, failure or cancellation.
   It posts a commit-pinned, AI-labeled PR review with tested claims, evidence and
   explicit product/test/environment/improvement findings. Stale-head results are
   not presented as current review results.

See [the Windows contract](windows-worker.md) for dependency setup, same-runner
trust assumptions, supported launch adapters and evidence.

## Deterministic admission

All conditions are ANDed, in order: PR readiness/head, review eligibility,
GitHub-computed merge readiness, direct UI scope/target mapping, then
successful-proof reuse. A blocked review returns
before fetching files, either Git tree, repository metadata or workflow history.
No AI makes the readiness decision.

* Open, non-draft PR, unchanged expected head and base during admission.
* No pending review or outstanding review request from **any User, Team or Bot**.
  Read every REST review/comment
  page and every GraphQL review-thread/review-request page. GraphQL is the sole
  requested-reviewer source and preserves Bot versus User identity. A discussion
  exceeding the bounded per-thread query is
  explicitly blocked, not truncated.
* Every latest Copilot review identity is completed on the **current head**.
  Require an explicit clean summary (`generated no comments`, `Findings: None`,
  zero new comments/open findings) or approval, no contradictory finding count,
  no inline findings on that review and no Copilot conversation/inline comments
  created **or edited** at or after that identity's latest clean review. A later
  clean review from another identity cannot clear those comments; comments with
  unknown identity IDs use the earliest latest-clean time conservatively. Unknown comment authors or
  missing/malformed Copilot timestamps block. Ordinary review-summary prose is
  allowed; unknown/skipped/failed/incomplete or explicitly partial summaries fail
  closed, even when they also contain a zero count or approval. Explicit `[P0]`
  through `[P3]` severity findings and HTML-formatted nonzero open-issue counts
  contradict clean summaries. Severity markers are conservatively treated as
  active even in historical sections; this is not a semantic findings parser.
  Markdown quoted/fenced and HTML pre/code/blockquote examples are not
  clean-summary signals. Resolving a dirty review's comments
  does not make it clean.
* **Zero unresolved threads**, including human and outdated threads.
* GitHub's current-head/base `mergeStateStatus` must be **CLEAN** or **HAS_HOOKS**,
  meaning mergeable with passing commit status. This uses GitHub's computed
  readiness rather than recreating branch-protection/ruleset requirements or
  treating absent check results as success. Missing/pending/failed required
  gates, blocked/unknown/outdated/conflicting states do not admit work. This is
  deliberately conservative: **UNSTABLE** also waits on optional failing checks.
  The UI verification workflow itself must not be a prerequisite required check
  for this admission gate; that would create a circular dependency.
* Direct UI diff: XAML/code-behind, UI source folders and filenames, native UI
  handlers/API edits, UI resources/assets and web surfaces. Test/model/backend
  changes are not promoted to UI merely because they might affect behavior.
  Additions, deletions and both sides of renames participate.
* Every direct path needs a trusted owning-project mapping. Shared UI with no
  complete adapter and known packaged/Explorer targets (`cmdpal`, `NewPlus`,
  `previewpane`) report **unsupported-direct-ui-target** with exact paths/reasons.
  Other unsupported launch/registration/hardware cases remain BLOCKED at runtime.
  No target is dropped to make a run green. A module without a pre-existing UI
  suite still needs live agent assertions; it is not automatically exempt.

Native classification is deliberately mechanical, not a dependency-closure or an
AI claim about every backend edit. Extend `directUI` and its fixtures when adding
new direct UI source conventions; do not broaden it to entire backend modules.
Incomplete Git trees, changed-file pagination limits or missing native patches
on either rename side or any change kind block admission rather than guessing
scope. Explicit native UI handlers/API edits still count inside a backend-looking
directory; unchanged context and changed comment-only lines alone do not.

API failures, missing pagination metadata and cursor cycles fail closed.
Head/base, complete review state and server merge readiness are reread before an eligible result is
returned, including reused success. GitHub provides no atomic snapshot across
these reads and dispatch: a change after the final read remains possible.
Worker admission and final attestation recheck state; this is not a guarantee
against every concurrent mutation.

Current public `ccr-overview-v2` reviews can say **No open issues** while explicitly
requiring **Needs a closer look**. Such summaries are not clean. The captured
**Approval recommended** disposition (see
[public issue and captured fixtures](https://github.com/mfittko/dev-loops/issues/2290))
is accepted only as the single recognized v2 disposition header, without
contradictory findings/incomplete-review text; all inline/thread/freshness checks
still apply. Unknown dispositions block, even with approval or zero issues.

Triggers are wakeups, never permission to start work: every event runs the same
AND pipeline. Actions-generated check events do not reliably trigger check-event
workflows, so CI `workflow_run` completion is also observed. The three UI
admission/planner/worker workflows are excluded from completion wakeups to avoid
self-trigger loops. GitHub Actions has no thread-resolution event here: resolving
the final thread without a later review/CI/PR event leaves work safely idle until
the existing manual `workflow_dispatch` admission is used. A missing event never
starts work early. Manual admission rechecks the existing current-head clean
review; no replacement review after thread resolution is required. The contract
is that work starts **only after all gates pass**, not that every transition to
passing gates automatically starts it. No polling schedule, complete automatic
wakeup coverage or atomic-trigger guarantee is implied.

## Incremental reuse

The fingerprint covers sorted direct paths, rename origins, change kinds and
base/head blob identities, **not the PR head commit**. A backend-only follow-up
with the same UI projection reuses success only **after a clean review of that
new head**. Any changed UI projection or trusted policy/worker digest reruns.

Reuse additionally requires the exact worker workflow ID, default-branch manual
dispatch, completed **successful** run, and its nonexpired, nonempty
`ui-success-v1-pr<PR>-<UI fingerprint>-<policy digest>` artifact. Failed, cancelled,
skipped, in-progress or receipt-less runs are never reused. Artifact expiry loses
the optimization, not correctness. Serial per-PR worker concurrency revalidates
queued duplicates before Windows work.

Admission queries the repository artifact API with that **exact name** and reads
every matching page, instead of scanning all successful worker history. Expired,
empty, nonmatching or invalid-run-ID candidates cause no run lookup. Only each
candidate's associated run is fetched (once per run ID) to verify actual success,
workflow ID, event and default branch; artifact metadata alone is not proof.

## Evidence and PR reporting

The planner derives claims from the **PR description and diff**, not just app startup.
For each user-visible PASS claim, the Windows agent must:

* Record the actual reproduction/action/asserted outcome with native `winapp ui record`.
  Capture starts only after the current-head app is ready, maximized and foreground,
  and the recorder has emitted its first-frame readiness event. Builds/setup are not
  the video. The recorder and UI commands share one `WINAPP_UI_WORKFLOW_ID`.
* Capture an unmodified post-state PNG and inspect it visually. Keep the original.
* Produce a separate annotated PNG with numbered highlights and a readable story:
  the tested action, expected result and observed result. The story is bound to the
  same claim, expected/observed values and raw screenshot hash as the passing assertion.
* Finalize a nonempty H.264 MP4 that spans the interaction, assertion and screenshot.
  File existence or a partial container is not successful recording evidence.

Failures and improvements use structured findings with reproduction, expected/observed
behavior and actual evidence IDs. Source-local findings become inline review comments
only when their paths/lines are valid changed-file anchors; other findings stay in the
review summary. A setup failure or malformed test command is not called a product defect.
Safely bound recordings/images from failed tests are labeled **diagnostic**, not PASS
proof. A raw-only failure capture is explicitly unannotated; absent media is never invented.

The report job uses its short-lived `GITHUB_TOKEN` for review posting. By default it
posts **artifact download links**, clearly labeled as downloads. GitHub's user-attachments
endpoint does not accept that installation token. To embed screenshots/video inline,
configure **`UI_MEDIA_UPLOAD_TOKEN`** with a supported OAuth/PAT credential; it is exposed
only to the trusted report job, never the Windows/candidate job. Upload failures are
explicit and do not silently become successful inline publication. No PR body is edited.
The reporting job can be retried independently of the Windows job. It revalidates current
evidence, restores only matching path/hash media entries from its own trusted bot review,
uploads missing files, and updates that same review. Genuine current FAIL/BLOCKED stays
nonzero. Historical inline comments are not silently resolved or rewritten. An upload
completed before a failed review write may be unjournaled and need reconciliation.

## Rollout prerequisites

Before production rollout, maintainers must configure:

* Organization/repository Copilot access for `copilot-requests: write` on Linux
  **and Windows**, with sufficient AI budget. The Windows worker defaults to the
  job token (`COPILOT_GITHUB_TOKEN: ${{ secrets.COPILOT_GITHUB_TOKEN || github.token }}`),
  matching official gh-aw job-token authentication. The secret override is optional,
  not a setup prerequisite; hosted acceptance must prove repository entitlement.
* Protected environment `powertoys-ui-verification`, restricted to trusted default
  branch deployments. Use normal environment approval controls for
  admitting untrusted fork PR execution; the candidate never controls workflow code.
* Availability of the GitHub-hosted `windows-2025-vs2026` label and usual network
  access to official SDK/package sources. Missing tools are installed by the job;
  no custom image, offline cache, guest credentials or self-hosted runner is needed.

The ephemeral runner is the ordinary CI trust boundary, **not credential isolation**.
The checkout tokens are read-only and not persisted. Model authentication is scoped
to the trusted agent entry step and filtered from candidate subprocess environments;
same-account PR code could still attack credentials or falsify evidence. Environment
filtering and typed receipts do not make an adversarial candidate tamper-proof.
The metadata-only privileged controller never executes candidate code; all candidate
execution occurs in the separate Windows job with read-only repository access plus
the explicit Copilot-request permission.

The first authorized hosted run must prove dependency provisioning, CLI MCP wiring,
interactive input desktop, current-head responsive launch, complete module tests/live
assertions, finalized video, raw/annotated screenshots, review publication and cleanup.
Local mocked tests are not live UI proof.

## Local checks

```powershell
node --test .github/scripts/ui-verification/*.test.cjs .github/scripts/ui-verification/windows/*.test.mjs
gh aw compile .github/workflows/ui-verification.md --no-check-update --actions-lock=false
```

Compiler/runtime pins are official, not hand-authored lock YAML. actionlint
1.7.12 does not yet recognize six generated uses of current GitHub features
(`job.workflow_ref`, `job.workflow_sha`, `copilot-requests`, `cache-mode`, `queue`).
Keep raw lint findings visible; do not edit the generated lock to hide them.
These fields are documented in the official [contexts reference](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts),
[workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
and [Agentic Workflows authentication](https://docs.github.com/copilot/concepts/agents/about-github-agentic-workflows).
