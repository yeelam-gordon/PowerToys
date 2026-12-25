// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
// Executes real controller/gate/HTTP adapter/dispatch/worker-admission code.
// Only GitHub's HTTP service and the eventual Windows execution are replaced.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { API, evaluate } = require('./gate.cjs');
const { runController } = require('./controller.cjs');
const { dispatch } = require('./dispatch.cjs');
const { admitWorker } = require('./worker-admission.cjs');
const root = require('node:path').resolve(__dirname, '../../..');
const initialHead = 'a'.repeat(40);
const base = 'b'.repeat(40);
const cleanReview = (body, overrides = {}) => ({ id: 8, commit_id: initialHead, state: 'COMMENTED',
  user: { id: 99, type: 'Bot', login: 'copilot-pull-request-reviewer[bot]' },
  submitted_at: '2026-12-01T10:00:00Z', body, ...overrides });
function fixture() {
  const state = { head: initialHead, threads: [], pending: [], reviewComments: [], runs: [], artifacts: [],
    headUIBlob: 'current-ui-blob', dispatches: [], requests: [], lateFinding: false, issueComments: [],
    reviewRequestReads: 0, requestDuringRead: false, failReviews: false, file: null,
    mergeStateStatus: 'CLEAN', readinessReads: 0, readinessDuringRead: false, failReadiness: false, reviews: null,
    artifactPages: null, artifactQueries: [] };
  const repo = 'microsoft/PowerToys';
  const uiPath = 'src/modules/Hosts/Hosts/MainWindow.xaml';
  const catalogue = [{ path: uiPath, sha: 'base-ui-blob' },
    { path: 'src/modules/Hosts/Hosts/Hosts.csproj', sha: 'project' },
    { path: 'src/modules/Hosts/HostsModuleInterface/HostsModuleInterface.vcxproj', sha: 'interface' },
    { path: 'src/modules/Hosts/Hosts.UITests/Hosts.UITests.csproj', sha: 'test-project' }];
  const pull = () => ({ number: 123, state: 'open', draft: false, changed_files: 1,
    head: { sha: state.head }, base: { sha: base, repo: { full_name: repo } } });
  const fetcher = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.equal(init.headers.Authorization, 'Bearer integration-placeholder-no-real-credential');
    state.requests.push([parsed.pathname, init.method || 'GET']);
    const route = parsed.pathname;
    let data, link = null;
    if (init.method === 'POST' && route.endsWith('/dispatches')) {
      state.dispatches.push({ workflow: route.split('/').at(-2), ...JSON.parse(init.body) });
      return { ok: true, status: 204, headers: { get: () => null }, json: () => { throw Error('204 has no JSON body'); } };
    } else if (route === '/graphql') {
      const { query } = JSON.parse(init.body);
      if (query.includes('mergeStateStatus')) {
        if (state.failReadiness) return { ok: false, status: 503 };
        if (++state.readinessReads === 2 && state.readinessDuringRead) state.mergeStateStatus = 'BLOCKED';
        data = { data: { repository: { pullRequest: {
          headRefOid: state.head, baseRefOid: base, mergeStateStatus: state.mergeStateStatus,
        } } } };
      } else {
        const field = query.includes('reviewThreads(') ? 'reviewThreads' : 'reviewRequests';
        if (field === 'reviewRequests' && ++state.reviewRequestReads === 2 && state.requestDuringRead) {
          state.pending = ['copilot-pull-request-reviewer'];
        }
        data = { data: { repository: { pullRequest: { [field]: {
          nodes: field === 'reviewThreads' ? state.threads.map(t => ({ ...t,
            comments: { nodes: [], pageInfo: { hasNextPage: false } } })) :
            state.pending.map(reviewer => ({ requestedReviewer: typeof reviewer === 'string' ?
              { __typename: 'Bot', login: reviewer } : reviewer })),
          pageInfo: { hasNextPage: false },
        } } } } };
      }
    } else if (route.endsWith('/commits/' + state.head + '/pulls')) data = [pull()];
    else if (route.endsWith('/pulls/123')) data = pull();
    else if (route.endsWith('/reviews')) {
      if (state.failReviews) return { ok: false, status: 503 };
      data = state.reviews || [{ id: 8, user: { id: 99, type: 'Bot', login: 'copilot-pull-request-reviewer[bot]' },
      state: 'COMMENTED', commit_id: state.head, submitted_at: '2026-12-01T10:00:00Z',
      body: 'Copilot reviewed all changed files and generated no comments.' }];
    }
    else if (route.endsWith('/pulls/123/comments')) {
      data = parsed.searchParams.get('page') === '2' ? [{ pull_request_review_id: 8 }] : state.reviewComments;
      if (state.lateFinding && !parsed.searchParams.has('page')) {
        link = `<https://api.github.com${route}?per_page=100&page=2>; rel="next"`;
      }
    } else if (route.endsWith('/issues/123/comments')) data = state.issueComments;
    else if (route.endsWith('/files')) data = [state.file || { filename: uiPath, status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }];
    else if (route.includes('/git/trees/')) data = { truncated: false, tree: catalogue.map(f =>
      f.path === uiPath && !route.includes(base) ? { ...f, sha: state.headUIBlob } : f) };
    else if (route.endsWith('/actions/workflows/ui-verification-worker.yml')) data = { id: 44 };
    else if (route === `/repos/${repo}/actions/artifacts`) {
      state.artifactQueries.push(parsed.searchParams.get('name'));
      const page = Number(parsed.searchParams.get('page') || 1);
      data = { artifacts: state.artifactPages ? state.artifactPages[page - 1] : state.artifacts };
      if (state.artifactPages && page < state.artifactPages.length) {
        parsed.searchParams.set('page', String(page + 1));
        link = `<${parsed.href}>; rel="next"`;
      }
    } else if (/\/actions\/runs\/\d+$/.test(route)) {
      data = state.runs.find(run => run.id === Number(route.split('/').at(-1)));
      if (!data) return { ok: false, status: 404 };
    }
    else if (route === `/repos/${repo}`) data = { default_branch: 'main' };
    else throw new Error('Unmocked GitHub HTTP route: ' + url);
    return { ok: true, status: 200, json: async () => data, headers: { get: name => name === 'link' ? link : null } };
  };
  const api = new API({ repository: repo, token: 'integration-placeholder-no-real-credential', fetcher });
  const options = { api, root, githubRef: 'refs/heads/main', eventName: 'workflow_dispatch' };
  const event = () => ({ workflow_run: { name: 'UI review state changed', status: 'completed',
    repository: { full_name: repo }, head_sha: state.head } });
  return { state, api, options, event };
}
async function workerDispatch(f) {
  return dispatch({ pr: 123, expectedHead: f.state.head, worker: true,
    checklist: JSON.stringify([{ target: 'Hosts', action: 'open editor and inspect changed control' }]) }, f.options);
}
async function reuseFixture(runOverrides = {}) {
  const f = fixture();
  const gate = await evaluate(f.api, 123, { root, checkReuse: false });
  f.state.runs = [{ id: 7, workflow_id: 44, status: 'completed', conclusion: 'success',
    event: 'workflow_dispatch', head_branch: 'main', ...runOverrides }];
  f.state.artifacts = [{ name: `ui-success-v1-pr123-${gate.fingerprint}-${gate.policyDigest}`,
    expired: false, size_in_bytes: 500, workflow_run: { id: 7, head_branch: 'main' } }];
  f.state.requests = [];
  return f;
}
test('real controller -> HTTP gate -> gh-aw dispatch -> worker admission -> worker schema -> final attestation', async () => {
  const f = fixture();
  const controlled = await runController(f.api, f.event(), 'workflow_run', f.options);
  assert.equal(controlled[0].dispatched, true);
  assert.equal(f.state.dispatches[0].workflow, 'ui-verification.lock.yml');
  const sent = await workerDispatch(f);
  const wire = f.state.dispatches[1];
  assert.equal(wire.workflow, 'ui-verification-worker.yml');
  assert.equal(wire.ref, 'main');
  assert.deepEqual(wire.inputs, sent.inputs);
  const scope = await admitWorker(f.api, wire.inputs, { root, trustedSha: base });
  const { validateGate } = await import('./windows/contracts.mjs');
  assert.doesNotThrow(() => validateGate(scope));
  assert.equal(scope.targets[0].name, 'Hosts');
  const receipt = { status: 'PASS', head: scope.head, base: scope.base, pr: scope.pr,
    uiFingerprint: scope.uiFingerprint, cleanupErrors: [] };
  const attested = await admitWorker(f.api, wire.inputs, { root, trustedSha: base, receipt });
  assert.equal(attested.eligible, true);
  assert.equal(attested.fingerprint, scope.fingerprint);
});
test('HTML code/pre/blockquote examples cannot admit the real controller, including quoted v2 approval', async () => {
  for (const tag of ['pre', 'code', 'blockquote']) {
    for (const state of ['COMMENTED', 'APPROVED']) {
      for (const text of ['Findings: None', '<!-- ccr-overview-v2 -->\n### 🟢 Approval recommended']) {
        const f = fixture();
        f.state.reviews = [cleanReview(`<${tag}>\n${text}\n</${tag}>`, { state })];
        const result = await runController(f.api, f.event(), 'workflow_run', f.options);
        assert.equal(result[0].gate.reason, 'latest-copilot-review-not-clean-current-head');
        assert.equal(f.state.dispatches.length, 0, `${tag} ${state} ${text}`);
      }
    }
  }
  for (const body of ['<pre><code>Findings: None</code>\nFindings: None</pre>',
    '<blockquote>\nFindings: None', '```\nFindings: None\n```', '> Findings: None']) {
    const f = fixture();
    f.state.reviews = [cleanReview(body)];
    await runController(f.api, f.event(), 'workflow_run', f.options);
    assert.equal(f.state.dispatches.length, 0, body);
  }
});
test('active severity findings or HTML-split open counts override v2 approval in actual admission', async () => {
  for (const finding of ['[P0] Null dereference causes crash', '[P1] Null dereference causes crash',
    '[P2] Null dereference causes crash', '[P3] Null dereference causes crash',
    '<strong>1</strong> open issue', '<summary><strong>1 open issue</strong></summary>']) {
    const f = fixture();
    f.state.reviews = [cleanReview('<!-- ccr-overview-v2 -->\n### 🟢 Approval recommended\n\n' + finding)];
    const result = await runController(f.api, f.event(), 'workflow_run', f.options);
    assert.equal(result[0].gate.reason, 'latest-copilot-review-not-clean-current-head');
    assert.equal(f.state.dispatches.length, 0, finding);
  }
});
test('one Copilot identity cannot launder another identity new or edited comments in either channel', async () => {
  for (const field of ['issueComments', 'reviewComments']) {
    for (const edited of [false, true]) {
      for (const user of [{ id: 99, type: 'Bot', login: 'copilot-pull-request-reviewer[bot]' },
        { id: 99, type: 'Bot', login: 'copilot-pull-request-reviewer' },
        { type: 'Bot', login: 'copilot-pull-request-reviewer[bot]' }]) {
        const f = fixture();
        f.state.reviews = [cleanReview('Findings: None'), cleanReview('Findings: None', {
          id: 9, user: { id: 100, type: 'Bot', login: 'copilot-pull-request-reviewer' },
          submitted_at: '2026-12-01T11:00:00Z',
        })];
        f.state[field] = [{ user, pull_request_review_id: 1,
          created_at: edited ? '2026-12-01T09:00:00Z' : '2026-12-01T10:30:00Z',
          updated_at: '2026-12-01T10:30:00Z' }];
        const result = await runController(f.api, f.event(), 'workflow_run', f.options);
        assert.equal(result[0].gate.reason, 'new-copilot-conversation-comment');
        assert.equal(f.state.dispatches.length, 0, `${field} ${edited} ${user.login}`);
      }
    }
  }
});
test('native API names in backend comment-only changes do not start planning', async () => {
  for (const comment of ['// ShowWindow(hwnd, SW_SHOW);', '/* ShowWindow(hwnd, SW_SHOW); */',
    '* ShowWindow(hwnd, SW_SHOW);']) {
    const f = fixture();
    f.state.file = { filename: 'src/modules/Hosts/Hosts/Models/Host.cs', status: 'modified',
      patch: '@@ -1 +1 @@\n-// old comment\n+' + comment };
    const result = await runController(f.api, f.event(), 'workflow_run', f.options);
    assert.equal(result[0].gate.reason, 'no-direct-ui-changes');
    assert.equal(f.state.dispatches.length, 0, comment);
  }
});
test('genuine legacy/v2 clean summaries still dispatch once, and each comment uses its own identity clean time', async () => {
  for (const body of ['Findings: None', '<!-- ccr-overview-v2 -->\n### 🟢 Approval recommended',
    'Findings: None\n<pre>[P1] Example finding</pre>']) {
    const f = fixture();
    f.state.reviews = [cleanReview(body), cleanReview('Findings: None', {
      id: 9, user: { id: 100, type: 'Bot', login: 'copilot-pull-request-reviewer' },
      submitted_at: '2026-12-01T11:00:00Z',
    })];
    f.state.issueComments = [{ user: { id: 100, type: 'Bot', login: 'copilot-pull-request-reviewer' },
      created_at: '2026-12-01T10:30:00Z', updated_at: '2026-12-01T10:30:00Z' }];
    assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, true);
    assert.equal(f.state.dispatches.length, 1);
  }
});
test('review-edited observer completion wakes the real gate but never bypasses a dirty edited summary', async () => {
  const f = fixture();
  f.state.reviews = [cleanReview('Findings: None\n[P1] Null dereference causes crash')];
  assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, false);
  assert.equal(f.state.dispatches.length, 0);
  f.state.reviews = [cleanReview('Findings: None')];
  assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, true);
  assert.equal(f.state.dispatches.length, 1);
});
test('thread-resolution-only hold can be manually admitted without requiring a replacement clean review', async () => {
  const f = fixture();
  f.state.reviews = [cleanReview('Findings: None')];
  f.state.threads = [{ isResolved: false }];
  assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, false);
  assert.equal(f.state.dispatches.length, 0);
  f.state.threads[0].isResolved = true;
  const result = await runController(f.api, { inputs: { pr: '123' } }, 'workflow_dispatch', f.options);
  assert.equal(result[0].dispatched, true);
  assert.equal(f.state.dispatches.length, 1);
  assert.equal(f.state.reviews[0].submitted_at, '2026-12-01T10:00:00Z');
});
test('combined active threads, pending reviews and requested reviewers report active threads first', async () => {
  const f = fixture();
  f.state.threads = [{ isResolved: false }];
  f.state.reviews = [cleanReview('Findings: None'), { id: 9, state: 'PENDING' }];
  f.state.pending = ['copilot-pull-request-reviewer'];
  const result = await runController(f.api, f.event(), 'workflow_run', f.options);
  assert.equal(result[0].gate.reason, 'unresolved-review-thread');
  assert.equal(f.state.dispatches.length, 0);
});
test('late-page findings, unresolved threads and GraphQL-only pending Bot requests stop actual dispatch', async () => {
  for (const change of [s => s.lateFinding = true, s => s.threads = [{ isResolved: false }],
    s => s.pending = ['copilot-pull-request-reviewer']]) {
    const f = fixture(); change(f.state);
    await runController(f.api, f.event(), 'workflow_run', f.options);
    assert.equal(f.state.dispatches.length, 0);
    assert.equal(f.state.requests.some(([route]) => route.endsWith('/files') || route.includes('/git/trees/') ||
      route.includes('/actions/') || route === '/repos/microsoft/PowerToys'), false);
    assert.equal(f.state.requests.some(([route]) => route.endsWith('/requested_reviewers')), false);
  }
});
test('instrumented HTTP admission counts: blocked reviews stop at six; eligible gate includes two readiness reads', async () => {
  const blocked = fixture();
  blocked.state.pending = ['copilot-pull-request-reviewer'];
  assert.equal((await evaluate(blocked.api, 123, { root })).reason, 'review-requested');
  assert.equal(blocked.state.requests.length, 6);
  const eligible = fixture();
  assert.equal((await evaluate(eligible.api, 123, { root })).eligible, true);
  assert.equal(eligible.state.requests.length, 21);
  assert.equal(eligible.state.reviewRequestReads, 2);
  assert.equal(eligible.state.readinessReads, 2);
  assert.equal(eligible.state.requests.filter(([route]) => route.endsWith('/requested_reviewers')).length, 0);
});
test('any outstanding human, team or other Bot review request blocks before scope', async () => {
  for (const reviewer of [{ __typename: 'User', login: 'human' }, { __typename: 'Team' },
    { __typename: 'Bot', login: 'another-reviewer' }]) {
    const f = fixture();
    f.state.pending = [reviewer];
    const result = await workerDispatch(f);
    assert.equal(result.gate.reason, 'review-requested');
    assert.equal(f.state.dispatches.length, 0);
    assert.equal(f.state.requests.length, 6);
  }
});
test('GitHub-computed required-gate readiness blocks nonclean or unknown state before expensive scope', async () => {
  for (const mergeStateStatus of ['BLOCKED', 'UNKNOWN', 'UNSTABLE', 'BEHIND', 'DIRTY', 'DRAFT', 'NEW_STATE']) {
    const f = fixture();
    f.state.mergeStateStatus = mergeStateStatus;
    const result = await workerDispatch(f);
    assert.equal(result.gate.reason, 'pr-checks-not-ready');
    assert.equal(f.state.dispatches.length, 0);
    assert.equal(f.state.requests.length, 7);
    assert.equal(f.state.requests.some(([route]) => route.endsWith('/files') || route.includes('/git/trees/') ||
      route.includes('/actions/')), false);
  }
  const hooks = fixture();
  hooks.state.mergeStateStatus = 'HAS_HOOKS';
  assert.equal((await workerDispatch(hooks)).dispatched, true);
});
test('server readiness failure or a required-gate change during admission never dispatches', async () => {
  const failed = fixture();
  failed.state.failReadiness = true;
  await assert.rejects(() => workerDispatch(failed), /GitHub API 503/);
  assert.equal(failed.state.dispatches.length, 0);
  assert.equal(failed.state.requests.some(([route]) => route.endsWith('/files') || route.includes('/git/trees/')), false);
  const moved = fixture();
  moved.state.readinessDuringRead = true;
  assert.equal((await workerDispatch(moved)).gate.reason, 'pr-readiness-moved');
  assert.equal(moved.state.dispatches.length, 0);
});
test('CI workflow, external checks and commit-status wakeups run the complete AND gate', async () => {
  for (const eventName of ['workflow_run', 'check_run', 'check_suite', 'status']) {
    const f = fixture();
    const event = eventName === 'workflow_run' ? { workflow_run: { name: 'Required CI', status: 'completed',
      head_sha: initialHead, repository: { full_name: f.api.repository } } } :
      eventName === 'status' ? { sha: initialHead, repository: { full_name: f.api.repository } } :
        { action: 'completed', [eventName]: { head_sha: initialHead }, repository: { full_name: f.api.repository } };
    f.state.mergeStateStatus = 'BLOCKED';
    const blocked = await runController(f.api, event, eventName, f.options);
    assert.equal(blocked[0].gate.reason, 'pr-checks-not-ready');
    assert.equal(f.state.dispatches.length, 0);
    f.state.mergeStateStatus = 'CLEAN';
    assert.equal((await runController(f.api, event, eventName, f.options))[0].dispatched, true);
    f.state.threads = [{ isResolved: false }];
    assert.equal((await runController(f.api, event, eventName, f.options))[0].gate.reason, 'unresolved-review-thread');
    assert.equal(f.state.dispatches.length, 1, 'completion is a wakeup, not permission to bypass reviews');
  }
});
test('own UI workflow completions cannot recursively wake admission', async () => {
  const f = fixture();
  for (const name of ['UI verification admission', 'Agentic UI verification plan', 'Hosted Windows live UI verification']) {
    assert.deepEqual(await runController(f.api, { workflow_run: { name } }, 'workflow_run', f.options), []);
  }
  assert.equal(f.state.requests.length, 0);
});
test('both edited Copilot comment channels block the composed controller before scope or history reads', async () => {
  for (const field of ['issueComments', 'reviewComments']) {
    const f = fixture();
    f.state[field] = [{ user: { type: 'Bot', login: 'copilot-pull-request-reviewer[bot]' },
      pull_request_review_id: 1, created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T10:01:00Z' }];
    await runController(f.api, f.event(), 'workflow_run', f.options);
    assert.equal(f.state.dispatches.length, 0);
    assert.equal(f.state.requests.some(([route]) => route.endsWith('/files') || route.includes('/git/trees/') ||
      route.includes('/actions/')), false);
  }
});
test('a new GraphQL-only Bot review request during admission stops actual dispatch', async () => {
  const f = fixture();
  f.state.requestDuringRead = true;
  const result = await workerDispatch(f);
  assert.equal(result.gate.reason, 'review-state-moved');
  assert.equal(f.state.dispatches.length, 0);
  assert.equal(f.state.reviewRequestReads, 2);
});
test('review API failure is not an eligibility fallback and never queries scope', async () => {
  const f = fixture();
  f.state.failReviews = true;
  await assert.rejects(() => workerDispatch(f), /GitHub API 503/);
  assert.equal(f.state.dispatches.length, 0);
  assert.equal(f.state.requests.some(([route]) => route.endsWith('/files') || route.includes('/git/trees/') ||
    route.includes('/actions/')), false);
});
test('missing native patches fail closed on addition, removal and either side of rename', async () => {
  for (const file of [
    { filename: 'src/modules/Hosts/Hosts/helpers.hpp', status: 'added' },
    { filename: 'src/modules/Hosts/Hosts/helpers.HPP', status: 'modified' },
    { filename: 'src/modules/Hosts/Hosts/helpers.cpp', status: 'removed' },
    { filename: 'src/modules/Hosts/Hosts/helpers.hpp', status: 'renamed', previous_filename: 'src/modules/Hosts/Hosts/old.hpp' },
    { filename: 'src/modules/Hosts/Hosts/data.dat', status: 'renamed', previous_filename: 'src/modules/Hosts/Hosts/old.hpp' },
  ]) {
    const f = fixture();
    f.state.file = file;
    await assert.rejects(() => workerDispatch(f), /Missing source patch/);
    assert.equal(f.state.dispatches.length, 0);
  }
});
test('success-only reuse prevents actual model and worker dispatch after a backend-only follow-up', async () => {
  const f = fixture();
  const sent = await workerDispatch(f);
  f.state.head = 'c'.repeat(40); // same UI blob and diff; new current-head clean review.
  f.state.dispatches = [];
  f.state.runs = [{ id: 7, workflow_id: 44, status: 'completed', conclusion: 'success',
    event: 'workflow_dispatch', head_branch: 'main' }];
  f.state.artifacts = [{ name: `ui-success-v1-pr123-${sent.inputs.fingerprint}-${sent.inputs.policy}`,
    expired: false, size_in_bytes: 500, workflow_run: { id: 7 } }];
  await runController(f.api, f.event(), 'workflow_run', f.options);
  await workerDispatch(f);
  assert.equal(f.state.dispatches.length, 0);
  f.state.runs[0].conclusion = 'failure';
  await workerDispatch(f);
  assert.equal(f.state.dispatches.length, 1, 'a failed run with a similarly named artifact is not reusable');
});
test('exact receipt query reuses one matching run without scanning irrelevant workflow history', async () => {
  const f = await reuseFixture();
  f.state.runs.push(...Array.from({ length: 1000 }, (_, i) => ({ ...f.state.runs[0], id: i + 100 })));
  const result = await runController(f.api, f.event(), 'workflow_run', f.options);
  assert.equal(result[0].gate.reason, 'reused-successful-ui-verification');
  assert.equal(f.state.dispatches.length, 0);
  assert.deepEqual(f.state.artifactQueries, [f.state.artifacts[0].name]);
  assert.equal(f.state.requests.filter(([route]) => /\/actions\/runs\/\d+$/.test(route)).length, 1);
  assert.equal(f.state.requests.filter(([route]) => /\/actions\/workflows\/\d+\/runs$/.test(route)).length, 0);
  assert.equal(f.state.requests.filter(([route]) => /\/actions\/runs\/\d+\/artifacts$/.test(route)).length, 0);
});
test('invalid exact-receipt candidates never cause run lookups or reuse', async () => {
  const f = await reuseFixture();
  const artifact = f.state.artifacts[0];
  f.state.artifacts = [{ ...artifact, expired: true }, { ...artifact, size_in_bytes: 0 },
    { ...artifact, name: 'irrelevant-receipt' }, { ...artifact, workflow_run: undefined },
    ...[0, -1, '7', Number.MAX_SAFE_INTEGER + 1].map(id => ({ ...artifact, workflow_run: { id } }))];
  assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, true);
  assert.equal(f.state.dispatches.length, 1);
  assert.equal(f.state.requests.filter(([route]) => /\/actions\/runs\/\d+$/.test(route)).length, 0);
});
test('actual run provenance and success are required; duplicate receipts use only one run lookup', async () => {
  for (const overrides of [{ conclusion: 'failure' }, { workflow_id: 45 }, { head_branch: 'candidate' },
    { status: 'in_progress' }, { event: 'push' }]) {
    const f = await reuseFixture(overrides);
    f.state.artifacts.push({ ...f.state.artifacts[0] });
    assert.equal((await runController(f.api, f.event(), 'workflow_run', f.options))[0].dispatched, true);
    assert.equal(f.state.dispatches.length, 1);
    assert.equal(f.state.requests.filter(([route]) => /\/actions\/runs\/\d+$/.test(route)).length, 1);
  }
});
test('exact receipt pagination retains a later-page successful proof', async () => {
  const f = await reuseFixture();
  f.state.artifactPages = [[], f.state.artifacts];
  const result = await runController(f.api, f.event(), 'workflow_run', f.options);
  assert.equal(result[0].gate.reason, 'reused-successful-ui-verification');
  assert.equal(f.state.dispatches.length, 0);
  assert.deepEqual(f.state.artifactQueries, [f.state.artifacts[0].name, f.state.artifacts[0].name]);
  assert.equal(f.state.requests.filter(([route]) => /\/actions\/runs\/\d+$/.test(route)).length, 1);
});
test('associated-run API failure blocks admission rather than trusting receipt metadata', async () => {
  const f = await reuseFixture();
  f.state.runs = [];
  await assert.rejects(() => runController(f.api, f.event(), 'workflow_run', f.options), /GitHub API 404/);
  assert.equal(f.state.dispatches.length, 0);
});
test('new UI blob reruns, while stale head/policy and invalid cleanup cannot attest', async () => {
  const f = fixture();
  const sent = await workerDispatch(f);
  const scope = await admitWorker(f.api, sent.inputs, { root, trustedSha: base });
  const receipt = { status: 'PASS', head: scope.head, base: scope.base, pr: scope.pr,
    uiFingerprint: scope.fingerprint, cleanupErrors: [] };
  await assert.rejects(() => admitWorker(f.api, { ...sent.inputs, policy: 'wrong' }, { root, trustedSha: base }), /policy changed/);
  await assert.rejects(() => admitWorker(f.api, sent.inputs, { root, trustedSha: base,
    receipt: { ...receipt, cleanupErrors: ['VM destruction failed'] } }), /receipt/);
  f.state.headUIBlob = 'new-direct-ui';
  await assert.rejects(() => admitWorker(f.api, sent.inputs, { root, trustedSha: base, receipt }), /fingerprint/);
  const newer = await workerDispatch(f);
  assert.notEqual(newer.inputs.fingerprint, sent.inputs.fingerprint);
  f.state.head = 'd'.repeat(40);
  await assert.rejects(() => admitWorker(f.api, sent.inputs, { root, trustedSha: base, receipt }), /head-moved/);
});
test('manual non-default ref cannot dispatch even with an otherwise eligible clean UI PR', async () => {
  const f = fixture();
  await assert.rejects(() => dispatch({ pr: 123 }, { ...f.options, githubRef: 'refs/heads/untrusted' }), /default branch/);
  assert.equal(f.state.dispatches.length, 0);
});
