// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { VERSION, digest, reviewGate, directUI, selectTargets, projection, reusable } = require('./policy.cjs');

class API {
  constructor({ repository, token, fetcher = fetch }) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Invalid repository');
    this.repository = repository;
    this.token = token;
    this.fetcher = fetcher;
  }
  async request(route, init = {}) {
    const url = route.startsWith('https://') ? route : `https://api.github.com/${route}`;
    if (new URL(url).origin !== 'https://api.github.com') throw new Error('Foreign pagination URL');
    const response = await this.fetcher(url, {
      ...init, headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', ...init.headers },
    });
    if (!response.ok) throw new Error(`GitHub API ${response.status}: ${route}`);
    return { data: response.status === 204 ? null : await response.json(), link: response.headers.get('link') };
  }
  async pages(route, key) {
    const result = [];
    let next = route + (route.includes('?') ? '&' : '?') + 'per_page=100';
    const seen = new Set();
    while (next) {
      if (seen.has(next)) throw new Error('Pagination loop');
      seen.add(next);
      const { data, link } = await this.request(next);
      const rows = key ? data[key] : data;
      if (!Array.isArray(rows)) throw new Error(`Invalid paged response: ${route}`);
      result.push(...rows);
      next = /<([^>]+)>;\s*rel="next"/.exec(link || '')?.[1];
    }
    return result;
  }
  async threads(pr) {
    const [owner, name] = this.repository.split('/');
    const result = [];
    let after = null;
    const seen = new Set();
    do {
      const { data } = await this.request('graphql', { method: 'POST', body: JSON.stringify({
        query: `query($owner:String!,$name:String!,$pr:Int!,$after:String) {
          repository(owner:$owner,name:$name) { pullRequest(number:$pr) {
            reviewThreads(first:100,after:$after) { pageInfo { hasNextPage endCursor }
              nodes { isResolved comments(first:100) { pageInfo { hasNextPage }
                nodes { pullRequestReview { databaseId } } } }
            }
          } }
        }`, variables: { owner, name, pr, after },
      }) });
      if (data.errors) throw new Error('Review thread query failed');
      const page = data.data?.repository?.pullRequest?.reviewThreads;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error('Missing or invalid review threads');
      }
      for (const thread of page.nodes) {
        // Do not silently truncate large discussions.
        if (!Array.isArray(thread.comments?.nodes) || typeof thread.comments.pageInfo?.hasNextPage !== 'boolean') {
          throw new Error('Invalid review-thread comments');
        }
        if (thread.comments.pageInfo.hasNextPage) throw new Error('Thread exceeds 100 comments; blocked');
        result.push({ isResolved: thread.isResolved,
          comments: thread.comments.nodes.map(c => ({ reviewId: c.pullRequestReview?.databaseId })) });
      }
      if (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || seen.has(page.pageInfo.endCursor))) {
        throw new Error('Invalid review-thread cursor');
      }
      seen.add(page.pageInfo.endCursor);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return result;
  }
  async reviewRequests(pr) {
    const [owner, name] = this.repository.split('/');
    const result = [];
    let after = null;
    const seen = new Set();
    do {
      const { data } = await this.request('graphql', { method: 'POST', body: JSON.stringify({
        query: `query($owner:String!,$name:String!,$pr:Int!,$after:String) {
          repository(owner:$owner,name:$name) { pullRequest(number:$pr) {
            reviewRequests(first:100,after:$after) { pageInfo { hasNextPage endCursor }
              nodes { requestedReviewer { __typename ... on Bot { login } ... on User { login } } }
            }
          } }
        }`, variables: { owner, name, pr, after },
      }) });
      if (data.errors) throw new Error('Review request query failed');
      const page = data.data?.repository?.pullRequest?.reviewRequests;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error('Missing or invalid review requests');
      }
      for (const node of page.nodes) {
        const reviewer = node.requestedReviewer;
        if (!['Bot', 'User', 'Team', 'Mannequin'].includes(reviewer?.__typename) ||
            (['Bot', 'User'].includes(reviewer.__typename) && !reviewer.login)) {
          throw new Error('Unknown requested reviewer');
        }
        result.push({ type: reviewer.__typename, login: reviewer.login });
      }
      if (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || seen.has(page.pageInfo.endCursor))) {
        throw new Error('Invalid review-request cursor');
      }
      seen.add(page.pageInfo.endCursor);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return result;
  }
  async readiness(pr) {
    const [owner, name] = this.repository.split('/');
    const { data } = await this.request('graphql', { method: 'POST', body: JSON.stringify({
      query: `query($owner:String!,$name:String!,$pr:Int!) {
        repository(owner:$owner,name:$name) { pullRequest(number:$pr) {
          headRefOid baseRefOid mergeStateStatus
        } }
      }`, variables: { owner, name, pr },
    }) });
    const state = data.data?.repository?.pullRequest;
    if (data.errors || !state?.headRefOid || !state.baseRefOid || !state.mergeStateStatus) {
      throw new Error('Missing or failed PR readiness query');
    }
    return state;
  }
}

function policyDigest(root) {
  const files = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (!item.name.endsWith('.test.cjs')) files.push([path.relative(root, full).replaceAll('\\', '/'), fs.readFileSync(full, 'utf8')]);
    }
  }
  walk(path.join(root, '.github/scripts/ui-verification'));
  for (const file of ['ui-verification.md', 'ui-verification-worker.yml']) {
    const full = path.join(root, '.github/workflows', file);
    if (fs.existsSync(full)) files.push([file, fs.readFileSync(full, 'utf8')]);
  }
  return digest(files.sort((a, b) => a[0].localeCompare(b[0])));
}

async function evaluate(api, pr, { expectedHead, root, checkReuse = true } = {}) {
  const prefix = `repos/${api.repository}`;
  const getPR = async () => (await api.request(`${prefix}/pulls/${pr}`)).data;
  const before = await getPR();
  if (before.state !== 'open' || before.draft) return { eligible: false, reason: 'not-open-ready-pr' };
  if (expectedHead && before.head.sha !== expectedHead) return { eligible: false, reason: 'head-moved' };
  const [reviews, reviewComments, threads, issueComments, requests] = await Promise.all([
    api.pages(`${prefix}/pulls/${pr}/reviews`), api.pages(`${prefix}/pulls/${pr}/comments`),
    api.threads(pr), api.pages(`${prefix}/issues/${pr}/comments`),
    api.reviewRequests(pr),
  ]);
  const review = reviewGate({ head: before.head.sha, reviews, reviewComments, threads, issueComments,
    requestedReviewers: requests });
  if (!review.eligible) return review;
  const readiness = await api.readiness(pr);
  if (readiness.headRefOid !== before.head.sha || readiness.baseRefOid !== before.base.sha) {
    return { eligible: false, reason: 'head-or-base-moved' };
  }
  if (!['CLEAN', 'HAS_HOOKS'].includes(readiness.mergeStateStatus)) {
    return { eligible: false, reason: 'pr-checks-not-ready', mergeStateStatus: readiness.mergeStateStatus };
  }
  const [files, base, head, repo] = await Promise.all([
    api.pages(`${prefix}/pulls/${pr}/files`),
    api.request(`${prefix}/git/trees/${before.base.sha}?recursive=1`),
    api.request(`${prefix}/git/trees/${before.head.sha}?recursive=1`), api.request(prefix),
  ]);
  if (base.data.truncated || head.data.truncated || files.length !== before.changed_files || files.length >= 3000) {
    throw new Error('Incomplete file/tree pagination; UI scope unknown');
  }
  // An absent patch in a source-code modification could hide a direct native UI edit.
  if (files.some(f => [f.filename, f.previous_filename].filter(Boolean).some(p =>
    /^src\//.test(p) && /\.(?:cs|cpp|hpp|h|c)$/i.test(p)) && !f.patch)) {
    throw new Error('Missing source patch; direct UI scope unknown');
  }
  const uiFiles = files.filter(directUI);
  if (!uiFiles.length) return { eligible: false, reason: 'no-direct-ui-changes' };
  // Use the trusted base project catalogue. PR-controlled build projects execute only in the guest.
  const selected = selectTargets(uiFiles, base.data.tree);
  if (selected.blocked.length) return { eligible: false, reason: 'unsupported-direct-ui-target', blocked: selected.blocked };
  const projected = projection(files, base.data.tree, head.data.tree);
  const fingerprint = digest(projected);
  const policy = policyDigest(root);
  const result = { version: VERSION, eligible: true, pr, head: before.head.sha, base: before.base.sha,
    trustedSha: repo.data.default_branch, fingerprint, uiFingerprint: fingerprint, policyDigest: policy,
    directPaths: [...new Set(projected.flatMap(f => [f.path, f.previous].filter(Boolean)))].sort(),
    targets: selected.targets,
    reviewIds: review.reviewIds, reason: 'verification-required' };
  if (checkReuse) {
    const workflow = (await api.request(`${prefix}/actions/workflows/ui-verification-worker.yml`)).data;
    const name = `ui-success-v${VERSION}-pr${pr}-${fingerprint}-${policy}`;
    const artifacts = await api.pages(`${prefix}/actions/artifacts?name=${encodeURIComponent(name)}`, 'artifacts');
    const runs = new Map();
    for (const artifact of artifacts) {
      const id = artifact.workflow_run?.id;
      if (artifact.name !== name || artifact.expired || !(artifact.size_in_bytes > 0) ||
          !Number.isSafeInteger(id) || id < 1) continue;
      if (!runs.has(id)) runs.set(id, (await api.request(`${prefix}/actions/runs/${id}`)).data);
      const run = runs.get(id);
      if (run.id === id && reusable(run, [artifact], { pr, fingerprint, policyDigest: policy,
        workflowId: workflow.id, defaultBranch: repo.data.default_branch })) {
        result.eligible = false;
        result.reason = 'reused-successful-ui-verification';
        result.reusedRun = run.id;
        break;
      }
    }
  }
  const after = await getPR();
  if (after.head.sha !== before.head.sha || after.base.sha !== before.base.sha || after.state !== 'open' || after.draft) {
    return { eligible: false, reason: 'head-or-base-moved' };
  }
  const [latestReviews, latestComments, latestThreads, latestIssueComments, latestRequests, latestReadiness] = await Promise.all([
    api.pages(`${prefix}/pulls/${pr}/reviews`), api.pages(`${prefix}/pulls/${pr}/comments`),
    api.threads(pr), api.pages(`${prefix}/issues/${pr}/comments`),
    api.reviewRequests(pr),
    api.readiness(pr),
  ]);
  if (digest([reviews, reviewComments, threads, issueComments, requests]) !==
      digest([latestReviews, latestComments, latestThreads, latestIssueComments, latestRequests])) {
    return { eligible: false, reason: 'review-state-moved' };
  }
  if (digest(readiness) !== digest(latestReadiness)) return { eligible: false, reason: 'pr-readiness-moved' };
  const final = await getPR();
  if (final.head.sha !== before.head.sha || final.base.sha !== before.base.sha || final.state !== 'open' || final.draft) {
    return { eligible: false, reason: 'head-or-base-moved' };
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = name => args[args.indexOf(name) + 1];
  const pr = Number(arg('--pr'));
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('Expected --pr positive integer');
  const api = new API({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const result = await evaluate(api, pr, { expectedHead: args.includes('--head') ? arg('--head') : undefined,
    root: process.cwd(), checkReuse: !args.includes('--no-reuse') });
  if (args.includes('--fingerprint') && result.fingerprint !== arg('--fingerprint')) {
    result.eligible = false; result.reason = 'ui-fingerprint-changed';
  }
  if (args.includes('--policy') && result.policyDigest !== arg('--policy')) {
    result.eligible = false; result.reason = 'trusted-policy-changed';
  }
  console.log(JSON.stringify(result, null, 2));
  if (args.includes('--output')) fs.writeFileSync(arg('--output'), JSON.stringify(result, null, 2));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,
    `eligible=${result.eligible}\nhead=${result.head || ''}\nfingerprint=${result.fingerprint || ''}\npolicy_digest=${result.policyDigest || ''}\n`);
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { API, evaluate, policyDigest };
