// Public GitHub evidence only. Authentication stays in a Cloudflare Secret.
export const ROOT = 'https://raw.githubusercontent.com/xudukongju/open-source-observatory/main/data/';
export const SNAPSHOT_MAX_REUSE_MS = 30 * 60 * 1000;
const LIMIT = 100;
const NPM_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const INTERNAL_REFERRERS = new Set(['github.com', 'raw.githubusercontent.com']);
const repoName = name => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw Error('Invalid repository');
  return name;
};
export const npmPackageName = name => {
  if (typeof name !== 'string' || !name || name.length > 214 || !NPM_PKG_RE.test(name)) throw Error('Invalid npm package');
  return name;
};
const delay = ms => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();

export function githubClient(token, fetcher = (...args) => fetch(...args)) {
  return async (path, query, options = {}) => {
    if (path !== 'graphql' && !/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/|\?|$)/.test(path)) throw Error('Invalid API path');
    const response = await fetcher('https://api.github.com/' + path, {
      method: query ? 'POST' : 'GET', redirect: 'manual',
      headers: {
        Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'User-Agent': 'xudukongju-observatory', ...(query ? {'Content-Type': 'application/json'} : {})
      },
      ...(query ? {body: JSON.stringify({query})} : {}), signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      const remaining = response.headers?.get('x-ratelimit-remaining');
      const reset = response.headers?.get('x-ratelimit-reset');
      if (response.status === 429 || (response.status === 403 && remaining === '0')) {
        const err = Error('GitHub rate limit exceeded (HTTP ' + response.status +
          (remaining != null ? ', remaining=' + remaining : '') +
          (reset ? ', reset=' + reset : '') + ')');
        err.rateLimited = true;
        err.httpStatus = response.status;
        throw err;
      }
      throw Error('GitHub HTTP ' + response.status);
    }
    const data = await response.json();
    if (data?.errors && !options.allowPartialErrors) throw Error('GitHub GraphQL failure');
    return data;
  };
}
export async function pages(api, path) {
  const result = [];
  for (let page = 1; page <= LIMIT; page++) {
    const batch = await api(path + (path.includes('?') ? '&' : '?') + `per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw Error('Invalid GitHub page');
    result.push(...batch);
    if (batch.length < 100) return result;
  }
  throw Error('Pagination limit reached');
}
export function feedbackState(author, comments, account, closed = false, stateReason = null) {
  if (closed) return stateReason === 'completed' ? 'resolved' : 'closed';
  const external = comments.filter(c => c.author && c.author !== account);
  const owner = comments.filter(c => c.author === account);
  if (author === account && !external.length) return 'watching';
  const latest = list => list.map(c => c.created_at).sort().at(-1) || '';
  return owner.length && latest(owner) > latest(external) ? 'replied' : 'needs_reply';
}
export async function source(previous = {}, fn, checked) {
  try { return {ok: true, checked_at: checked, observed_at: checked, value: await fn(), error: null}; }
  catch (err) {
    return {
      ok: false, checked_at: checked, observed_at: previous.observed_at ?? null,
      value: previous.value ?? null,
      error: err?.rateLimited
        ? (err.sourceLabel || 'GitHub') + ' API 限流（429/RateLimit）；保留最后成功值与原始时间'
        : '来源读取失败；保留最后成功值与原始时间'
    };
  }
}
export async function npmRegistryLatest(name, fetcher = (...args) => fetch(...args)) {
  const pkg = npmPackageName(name);
  const response = await fetcher('https://registry.npmjs.org/' + encodeURIComponent(pkg) + '/latest', {
    method: 'GET', redirect: 'manual',
    headers: {Accept: 'application/json', 'User-Agent': 'xudukongju-observatory'},
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 404) return {published: false, latest_version: null};
  if (!response.ok) {
    const err = Error('npm registry HTTP ' + response.status);
    if (response.status === 429) { err.rateLimited = true; err.sourceLabel = 'npm'; }
    throw err;
  }
  const data = await response.json();
  return {published: true, latest_version: typeof data?.version === 'string' ? data.version : null};
}
function normalizeNpmPoint(row) {
  if (row == null) return null;
  if (typeof row !== 'object' || typeof row.downloads !== 'number') throw Error('Invalid npm downloads payload');
  return {downloads: row.downloads, start: row.start ?? null, end: row.end ?? null};
}
async function fetchNpmDownloadSingle(period, pkg, fetcher) {
  const response = await fetcher(`https://api.npmjs.org/downloads/point/${period}/${encodeURIComponent(pkg)}`, {
    method: 'GET', redirect: 'manual',
    headers: {Accept: 'application/json', 'User-Agent': 'xudukongju-observatory'},
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const err = Error('npm downloads HTTP ' + response.status);
    if (response.status === 429) { err.rateLimited = true; err.sourceLabel = 'npm'; }
    throw err;
  }
  return normalizeNpmPoint(await response.json());
}
export async function npmDownloadsPoint(period, names, fetcher = (...args) => fetch(...args)) {
  if (period !== 'last-week' && period !== 'last-month') throw Error('Invalid npm period');
  const unique = [...new Set(names.map(npmPackageName))];
  const results = new Map();
  if (!unique.length) return results;
  const scoped = unique.filter(n => n.includes('/'));
  const unscoped = unique.filter(n => !n.includes('/'));
  const tasks = [];
  if (unscoped.length >= 2) {
    tasks.push((async () => {
      try {
        const path = unscoped.map(encodeURIComponent).join(',');
        const response = await fetcher(`https://api.npmjs.org/downloads/point/${period}/${path}`, {
          method: 'GET', redirect: 'manual',
          headers: {Accept: 'application/json', 'User-Agent': 'xudukongju-observatory'},
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) {
          const err = Error('npm bulk downloads HTTP ' + response.status);
          if (response.status === 429) { err.rateLimited = true; err.sourceLabel = 'npm'; }
          throw err;
        }
        const data = await response.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid npm bulk payload');
        for (const pkg of unscoped) {
          try { results.set(pkg, {ok: true, value: normalizeNpmPoint(data[pkg] ?? null)}); }
          catch (err) { results.set(pkg, {ok: false, error: err}); }
        }
      } catch (err) {
        for (const pkg of unscoped) results.set(pkg, {ok: false, error: err});
      }
    })());
  }
  const singles = [...(unscoped.length === 1 ? unscoped : []), ...scoped];
  for (const pkg of singles) {
    tasks.push((async () => {
      try { results.set(pkg, {ok: true, value: await fetchNpmDownloadSingle(period, pkg, fetcher)}); }
      catch (err) { results.set(pkg, {ok: false, error: err}); }
    })());
  }
  await Promise.all(tasks);
  return results;
}
export async function fetchDistribution(api, item) {
  const repo = repoName(item.repo);
  if (!Number.isSafeInteger(item.number) || item.number < 1) throw Error('Invalid distribution number');
  if (item.kind === 'github_pr') {
    const pr = await api(`repos/${repo}/pulls/${item.number}`);
    if (pr.base?.repo?.private === true) throw Error('Public repository required');
    const state = (pr.merged || pr.merged_at) ? 'merged' : (pr.state === 'closed' ? 'closed' : 'open');
    return {
      state,
      title: pr.title,
      comments: typeof pr.comments === 'number' ? pr.comments : 0,
      review_comments: typeof pr.review_comments === 'number' ? pr.review_comments : 0,
      merged_at: pr.merged_at ?? null,
      updated_at: pr.updated_at ?? null,
      url: pr.html_url || item.url,
      ...(item.note ? {note: item.note} : {})
    };
  }
  if (item.kind === 'github_issue') {
    const issue = await api(`repos/${repo}/issues/${item.number}`);
    return {
      state: issue.state === 'closed' ? 'closed' : 'open',
      title: issue.title,
      comments: typeof issue.comments === 'number' ? issue.comments : 0,
      updated_at: issue.updated_at ?? null,
      url: issue.html_url || item.url,
      ...(item.note ? {note: item.note} : {})
    };
  }
  throw Error('Unsupported live distribution kind');
}
function isGraphQLRateLimit(err) {
  return err?.type === 'RATE_LIMITED' || /rate.?limit/i.test(err?.message || '');
}
function countReviewComments(pr) {
  if (Array.isArray(pr?.reviewThreads?.nodes)) {
    return pr.reviewThreads.nodes.reduce(
      (sum, thread) => sum + (typeof thread?.comments?.totalCount === 'number' ? thread.comments.totalCount : 0),
      0
    );
  }
  if (typeof pr?.reviewThreads?.totalCount === 'number') return pr.reviewThreads.totalCount;
  return 0;
}
function normalizeBatchDistribution(entry, item) {
  if (!entry || typeof entry !== 'object') throw Error('Distribution repository missing in batch');
  if (entry.isPrivate !== false) throw Error('Public repository required');
  if (item.kind === 'github_pr') {
    const pr = entry.pullRequest;
    if (!pr || typeof pr !== 'object' || typeof pr.state !== 'string' || typeof pr.title !== 'string') {
      throw Error('Pull request missing in batch');
    }
    const state = (pr.merged || pr.mergedAt || pr.state === 'MERGED')
      ? 'merged'
      : (pr.state === 'CLOSED' ? 'closed' : 'open');
    return {
      state,
      title: pr.title,
      comments: typeof pr.comments?.totalCount === 'number' ? pr.comments.totalCount : 0,
      review_comments: countReviewComments(pr),
      merged_at: pr.mergedAt ?? null,
      updated_at: pr.updatedAt ?? null,
      url: pr.url || item.url,
      ...(item.note ? {note: item.note} : {})
    };
  }
  if (item.kind === 'github_issue') {
    const issue = entry.issue;
    if (!issue || typeof issue !== 'object' || typeof issue.state !== 'string' || typeof issue.title !== 'string') {
      throw Error('Issue missing in batch');
    }
    return {
      state: issue.state === 'CLOSED' ? 'closed' : 'open',
      title: issue.title,
      comments: typeof issue.comments?.totalCount === 'number' ? issue.comments.totalCount : 0,
      updated_at: issue.updatedAt ?? null,
      url: issue.url || item.url,
      ...(item.note ? {note: item.note} : {})
    };
  }
  throw Error('Unsupported live distribution kind');
}
// One authenticated GraphQL batch replaces one REST PR/Issue call per live external distribution.
// Per-item 404/private/null failures stay isolated to that alias; whole-batch rate limits never amplify via REST.
export async function fetchBatchDistributions(api, items) {
  const live = (items || []).filter(item => item && !item.freeze && (item.kind === 'github_pr' || item.kind === 'github_issue'));
  const out = new Map();
  if (!live.length) return out;
  const queried = [];
  const seen = new Set();
  for (const item of live) {
    const key = distributionKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const repo = repoName(item.repo);
      if (!Number.isSafeInteger(item.number) || item.number < 1) throw Error('Invalid distribution number');
      const [owner, name] = repo.split('/');
      queried.push({alias: 'd' + queried.length, key, item, owner, name});
    } catch (err) {
      out.set(key, {ok: false, error: err});
    }
  }
  if (!queried.length) return out;
  const q = 'query{' + queried.map(({alias, item, owner, name}) => {
    const sel = item.kind === 'github_pr'
      ? `pullRequest(number:${item.number}){state merged mergedAt title url updatedAt comments{totalCount} reviewThreads(first:100){nodes{comments{totalCount}}}}`
      : `issue(number:${item.number}){state title url updatedAt comments{totalCount}}`;
    return `${alias}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){isPrivate ${sel}}`;
  }).join(' ') + '}';
  const response = await api('graphql', q, {allowPartialErrors: true});
  const errors = Array.isArray(response?.errors) ? response.errors : [];
  const rateLimitErr = errors.find(isGraphQLRateLimit);
  const data = response?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (rateLimitErr) {
      const err = Error('GitHub rate limit exceeded (GraphQL)');
      err.rateLimited = true;
      throw err;
    }
    throw Error('Invalid batch distributions response');
  }
  const erroredAliases = new Map();
  for (const err of errors) {
    const alias = Array.isArray(err?.path) && typeof err.path[0] === 'string' ? err.path[0] : null;
    if (alias && !erroredAliases.has(alias)) erroredAliases.set(alias, err);
  }
  const hasAnyAlias = queried.some(({alias}) =>
    Object.prototype.hasOwnProperty.call(data, alias) || erroredAliases.has(alias)
  );
  if (!hasAnyAlias) {
    if (rateLimitErr) {
      const err = Error('GitHub rate limit exceeded (GraphQL)');
      err.rateLimited = true;
      throw err;
    }
    throw Error('Invalid batch distributions response');
  }
  for (const {alias, key, item} of queried) {
    try {
      if (erroredAliases.has(alias)) {
        const aliasErr = erroredAliases.get(alias);
        if (isGraphQLRateLimit(aliasErr)) {
          const err = Error('GitHub rate limit exceeded (GraphQL)');
          err.rateLimited = true;
          throw err;
        }
        throw Error('Distribution unavailable in batch');
      }
      out.set(key, {ok: true, value: normalizeBatchDistribution(data[alias], item)});
    } catch (err) {
      out.set(key, {ok: false, error: err});
    }
  }
  return out;
}
export async function issues(api, repo, account) {
  const result = [];
  for (const issue of await pages(api, `repos/${repoName(repo)}/issues?state=all&sort=updated&direction=desc`)) {
    if (issue.pull_request) continue;
    const cs = issue.comments ? await pages(api, `repos/${repo}/issues/${issue.number}/comments`) : [];
    const comments = cs.map(c => ({author: c.user?.login, created_at: c.created_at}));
    const author = issue.user?.login;
    result.push({
      id: issue.html_url, url: issue.html_url, title: issue.title, author,
      created_at: issue.created_at, updated_at: issue.updated_at, kind: 'issue',
      state: feedbackState(author, comments, account, issue.state === 'closed', issue.state_reason ?? null),
      comments: cs.length, external_comments: comments.filter(c => c.author && c.author !== account).length,
      state_reason: issue.state_reason ?? null
    });
  }
  return result;
}
function advance(page, seen) {
  if (!page.hasNextPage) return null;
  if (!page.endCursor || seen.has(page.endCursor)) throw Error('Invalid pagination cursor');
  seen.add(page.endCursor);
  return page.endCursor;
}
export async function discussion(api, item, account) {
  const [owner, repo] = repoName(item.repo).split('/');
  if (!Number.isSafeInteger(item.number) || item.number < 1) throw Error('Invalid discussion');
  const comments = [], seen = new Set();
  let cursor = null, meta;
  for (let count = 0; count < LIMIT; count++) {
    const after = cursor ? ',after:' + JSON.stringify(cursor) : '';
    const q = `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}){isPrivate discussion(number:${item.number}){title url createdAt updatedAt upvoteCount comments(first:100${after}){pageInfo{hasNextPage endCursor} nodes{id url bodyText createdAt author{login} replies(first:100){pageInfo{hasNextPage endCursor} nodes{url bodyText createdAt author{login}}}}}}}}`;
    const repository = (await api('graphql', q)).data?.repository;
    if (repository?.isPrivate !== false) throw Error('Public discussion required');
    const node = repository.discussion;
    if (!node) throw Error('Discussion unavailable');
    meta = node;
    for (const c of node.comments.nodes) {
      const replies = [...c.replies.nodes], replySeen = new Set();
      let next = advance(c.replies.pageInfo, replySeen);
      for (let n = 0; next && n < LIMIT; n++) {
        const rq = `query{node(id:${JSON.stringify(c.id)}){... on DiscussionComment{replies(first:100,after:${JSON.stringify(next)}){pageInfo{hasNextPage endCursor} nodes{url bodyText createdAt author{login}}}}}}`;
        const page = (await api('graphql', rq)).data.node.replies;
        replies.push(...page.nodes); next = advance(page.pageInfo, replySeen);
      }
      if (next) throw Error('Reply pagination limit reached');
      const normalized = replies.map(r => ({author: r.author?.login, created_at: r.createdAt}));
      const author = c.author?.login;
      comments.push({
        id: c.url, url: c.url, title: c.bodyText.slice(0, 180) || '（空评论）', author,
        kind: 'discussion', created_at: c.createdAt,
        updated_at: [c.createdAt, ...replies.map(r => r.createdAt)].sort().at(-1),
        comments: replies.length, external_comments: normalized.filter(r => r.author && r.author !== account).length,
        state: feedbackState(author, normalized, account)
      });
    }
    cursor = advance(node.comments.pageInfo, seen);
    if (!cursor) return {
      url: meta.url, title: meta.title, channel: item.channel, upvotes: meta.upvoteCount,
      comments, comment_count: comments.reduce((n, c) => n + 1 + c.comments, 0), updated_at: meta.updatedAt
    };
  }
  throw Error('Discussion pagination limit reached');
}
const METRIC_FIELDS = [['stargazers_count', 'stargazerCount'], ['forks_count', 'forkCount'], ['subscribers_count', 'watchers'], ['pushed_at', 'pushedAt'], ['archived', 'isArchived']];
export function validateBatchMetricsShape(entry) {
  if (!entry || typeof entry !== 'object') throw Error('Repository metrics missing in batch');
  if (typeof entry.isPrivate !== 'boolean' || typeof entry.isArchived !== 'boolean' ||
      typeof entry.stargazerCount !== 'number' || typeof entry.forkCount !== 'number' ||
      typeof entry.watchers?.totalCount !== 'number' || typeof entry.pushedAt !== 'string') {
    throw Error('Invalid batch metrics shape');
  }
  return {
    private: entry.isPrivate,
    stargazers_count: entry.stargazerCount,
    forks_count: entry.forkCount,
    subscribers_count: entry.watchers.totalCount,
    pushed_at: entry.pushedAt,
    archived: entry.isArchived
  };
}
// One authenticated GraphQL batch replaces one REST repos/<owner>/<name> call per project.
// Any transport or shape failure makes callers fall back to the original per-repo REST path.
export async function batchRepoMetrics(api, repos) {
  const unique = [...new Set(repos.map(repoName))];
  const aliases = new Map(unique.map((repo, i) => ['r' + i, repo]));
  const q = 'query{' + unique.map((repo, i) => {
    const [owner, name] = repo.split('/');
    return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){isPrivate isArchived pushedAt stargazerCount forkCount watchers{totalCount}}`;
  }).join(' ') + '}';
  const data = (await api('graphql', q)).data;
  if (!data || typeof data !== 'object') throw Error('Invalid batch metrics response');
  const out = new Map();
  for (const [alias, repo] of aliases) out.set(repo, validateBatchMetricsShape(data[alias]));
  return out;
}
export function mergeHistory(...histories) {
  const result = new Map();
  for (const row of histories.flat()) result.set(JSON.stringify([row.project, row.at]), row);
  return [...result.values()].sort((a, b) => a.at.localeCompare(b.at));
}
function stripSourceTimestamps(s) {
  if (!s || typeof s !== 'object') return null;
  const {checked_at, observed_at, ...rest} = s;
  return rest;
}
function normalizeTrafficReferrers(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item.referrer === 'string' && item.referrer.trim())
    .map(item => ({
      referrer: item.referrer.trim(),
      count: typeof item.count === 'number' && Number.isFinite(item.count) ? item.count : 0,
      uniques: typeof item.uniques === 'number' && Number.isFinite(item.uniques) ? item.uniques : 0
    }));
}
export function resolveRepoTraffic(trafficData, repo) {
  if (!trafficData || typeof trafficData !== 'object') return null;
  const map = trafficData.repos && typeof trafficData.repos === 'object' ? trafficData.repos : trafficData;
  const row = map[repo];
  if (!row || typeof row !== 'object') return null;
  const views_14d = typeof row.views_14d === 'number' && Number.isFinite(row.views_14d) ? row.views_14d : null;
  const uniques_14d = typeof row.uniques_14d === 'number' && Number.isFinite(row.uniques_14d) ? row.uniques_14d : null;
  if (views_14d === null && uniques_14d === null) return null;
  const referrers_14d = normalizeTrafficReferrers(row.referrers_14d);
  const external_referrers_14d = Array.isArray(row.external_referrers_14d)
    ? normalizeTrafficReferrers(row.external_referrers_14d)
    : referrers_14d.filter(item => !INTERNAL_REFERRERS.has(item.referrer.toLowerCase()));
  return {views_14d, uniques_14d, referrers_14d, external_referrers_14d};
}
export function snapshotSubstance(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    schema: snapshot.schema,
    account: snapshot.account,
    timezone: snapshot.timezone,
    strategy: snapshot.strategy ?? null,
    traffic_synced_at: snapshot.traffic_synced_at ?? null,
    releases: snapshot.releases || [],
    followups: snapshot.followups || [],
    projects: (snapshot.projects || []).map(p => {
      const {metrics, releases, issues, promotions, package_metrics, distribution_status, traffic, ...config} = p;
      return {
        ...config,
        traffic: traffic ?? null,
        metrics: stripSourceTimestamps(metrics),
        releases: stripSourceTimestamps(releases),
        issues: stripSourceTimestamps(issues),
        promotions: (promotions || []).map(stripSourceTimestamps),
        package_metrics: (package_metrics || []).map(stripSourceTimestamps),
        distribution_status: (distribution_status || []).map(stripSourceTimestamps)
      };
    })
  };
}
export function hasSubstantiveChange(previous, next) {
  if (!previous) return true;
  return JSON.stringify(snapshotSubstance(previous)) !== JSON.stringify(snapshotSubstance(next));
}
async function prefetchNpm(registry, fetcher) {
  const names = [...new Set(
    registry.projects.flatMap(p => (p.packages || []).filter(pkg => pkg.ecosystem === 'npm').map(pkg => pkg.name))
  )];
  if (!names.length) return {reg: new Map(), w7: new Map(), m30: new Map()};
  const regEntries = new Map();
  const [w7, m30] = await Promise.all([
    npmDownloadsPoint('last-week', names, fetcher),
    npmDownloadsPoint('last-month', names, fetcher),
    Promise.all(names.map(async name => {
      try { regEntries.set(name, {ok: true, value: await npmRegistryLatest(name, fetcher)}); }
      catch (err) { regEntries.set(name, {ok: false, error: err}); }
    }))
  ]);
  return {reg: regEntries, w7, m30};
}
function distributionKey(item) {
  if (item.kind === 'github_pr' || item.kind === 'github_issue') return item.repo + '#' + item.number;
  return item.kind + ':' + (item.channel || item.label || 'unknown');
}
export async function collect(registry, ledger, previous, api, checked = new Date().toISOString(), fetcher = (...args) => fetch(...args), trafficData = null) {
  if (registry.account !== 'xudukongju' || !Array.isArray(registry.projects) || !Array.isArray(ledger.entries)) throw Error('Invalid registry');
  const npmPromise = prefetchNpm(registry, fetcher);
  const batchPromise = batchRepoMetrics(api, registry.projects.map(p => p.repo)).catch(() => null);
  const liveDistributions = registry.projects.flatMap(p =>
    (p.distributions || []).filter(item => item && !item.freeze && (item.kind === 'github_pr' || item.kind === 'github_issue'))
  );
  const distBatchPromise = liveDistributions.length
    ? fetchBatchDistributions(api, liveDistributions)
        .then(map => ({ok: true, map}))
        .catch(err => (err?.rateLimited ? {ok: false, rateLimitedError: err} : {ok: false, fallback: true}))
    : Promise.resolve({ok: true, map: new Map()});
  const projects = await Promise.all(registry.projects.map(async config => {
    const repo = repoName(config.repo), before = previous.projects?.find(p => p.id === config.id) || {};
    const p = {...config};
    let publicRepo = false;
    p.metrics = await source(before.metrics, async () => {
      const batch = await batchPromise;
      const r = batch?.get(repo) ?? await api(`repos/${repo}`);
      if (r.private !== false) throw Error('Public repository required');
      publicRepo = true;
      return Object.fromEntries(METRIC_FIELDS.map(([rest]) => [rest, r[rest]]));
    }, checked);
    const publicAPI = (...args) => { if (!publicRepo) throw Error('Public visibility not verified'); return api(...args); };
    const [releasesResult, issuesResult, promotions, packageMetrics, distributionStatus] = await Promise.all([
      source(before.releases, async () => (await pages(publicAPI, `repos/${repo}/releases`)).filter(r => !r.draft).map(r => ({
        tag: r.tag_name, url: r.html_url, published_at: r.published_at, prerelease: r.prerelease,
        assets: r.assets.map(a => ({name: a.name, downloads: a.download_count}))
      })), checked),
      source(before.issues, () => issues(publicAPI, repo, registry.account), checked),
      Promise.all((config.discussions || []).map(async d => {
        const key = d.repo + '#' + d.number, prior = before.promotions?.find(s => s.key === key);
        return {...await source(prior, () => discussion(api, d, registry.account), checked), key};
      })),
      Promise.all((config.packages || []).map(async pkg => {
        const key = pkg.ecosystem + ':' + pkg.name;
        const prior = before.package_metrics?.find(s => s.key === key);
        const result = await source(prior, async () => {
          if (pkg.ecosystem !== 'npm') throw Error('Unsupported package ecosystem');
          const {reg, w7, m30} = await npmPromise;
          const regState = reg.get(pkg.name);
          if (!regState?.ok) throw regState?.error || Error('npm registry lookup failed');
          const url = 'https://www.npmjs.com/package/' + pkg.name;
          if (!regState.value.published) {
            return {
              ecosystem: 'npm', name: pkg.name, published: false, latest_version: null,
              downloads_7d: 0, downloads_30d: 0, period_7d: null, period_30d: null, url
            };
          }
          const d7 = w7.get(pkg.name), d30 = m30.get(pkg.name);
          if (!d7?.ok) throw d7?.error || Error('npm 7d downloads failed');
          if (!d30?.ok) throw d30?.error || Error('npm 30d downloads failed');
          return {
            ecosystem: 'npm', name: pkg.name, published: true,
            latest_version: regState.value.latest_version,
            downloads_7d: d7.value?.downloads ?? 0,
            downloads_30d: d30.value?.downloads ?? 0,
            period_7d: d7.value ? {start: d7.value.start, end: d7.value.end} : null,
            period_30d: d30.value ? {start: d30.value.start, end: d30.value.end} : null,
            url
          };
        }, checked);
        return {...result, key, ecosystem: pkg.ecosystem, name: pkg.name};
      })),
      Promise.all((config.distributions || []).map(async item => {
        const key = distributionKey(item);
        if (item.kind === 'github_pr' || item.kind === 'github_issue') {
          if (item.freeze) {
            return {
              key, kind: item.kind, label: item.label || key, repo: item.repo, number: item.number,
              frozen: true, ok: true, checked_at: checked,
              observed_at: item.updated_at || checked, error: null,
              value: {
                state: item.state || 'closed',
                title: item.title || item.label || key,
                comments: typeof item.comments === 'number' ? item.comments : 0,
                ...(item.kind === 'github_pr' ? {
                  review_comments: typeof item.review_comments === 'number' ? item.review_comments : 0,
                  merged_at: item.merged_at ?? null
                } : {}),
                updated_at: item.updated_at ?? null,
                url: item.url || `https://github.com/${item.repo}/${item.kind === 'github_pr' ? 'pull' : 'issues'}/${item.number}`,
                ...(item.note ? {note: item.note} : {})
              }
            };
          }
          const prior = before.distribution_status?.find(s => s.key === key);
          return {
            ...await source(prior, async () => {
              const batch = await distBatchPromise;
              if (batch.rateLimitedError) throw batch.rateLimitedError;
              if (batch.ok) {
                const entry = batch.map.get(key);
                if (!entry) throw Error('Distribution missing from batch');
                if (!entry.ok) throw entry.error;
                const {note: _ignoredNote, ...base} = entry.value;
                return {...base, url: base.url || item.url, ...(item.note ? {note: item.note} : {})};
              }
              return fetchDistribution(api, item);
            }, checked),
            key, kind: item.kind, label: item.label || key, repo: item.repo, number: item.number
          };
        }
        return {
          key, kind: item.kind, channel: item.channel || item.label, label: item.label || item.channel,
          static: true, ok: true, checked_at: checked, observed_at: checked, error: null,
          value: {
            state: item.status || 'planned',
            url: item.url ?? null,
            ...(item.note ? {note: item.note} : {})
          }
        };
      }))
    ]);
    p.releases = releasesResult;
    p.issues = issuesResult;
    p.promotions = promotions;
    p.package_metrics = packageMetrics;
    p.distribution_status = distributionStatus;
    p.traffic = resolveRepoTraffic(trafficData, repo);
    return p;
  }));
  const cutoff = new Date(Date.parse(checked) - 90 * 86400000).toISOString();
  const added = projects.filter(p => p.metrics.ok).map(p => {
    const row = {
      at: checked, project: p.id,
      stars: p.metrics.value.stargazers_count, forks: p.metrics.value.forks_count
    };
    const npmPkgs = (p.package_metrics || []).filter(s => s.ecosystem === 'npm');
    if (npmPkgs.length && npmPkgs.every(s => s.ok && s.value)) {
      row.npm_7d = npmPkgs.reduce((sum, s) => sum + (s.value.downloads_7d || 0), 0);
      row.npm_30d = npmPkgs.reduce((sum, s) => sum + (s.value.downloads_30d || 0), 0);
    }
    return row;
  });
  return {
    schema: 1, generated_at: checked, account: registry.account, timezone: registry.timezone,
    collection_interval_minutes: 15, collector: 'cloudflare-cron',
    strategy: registry.strategy && typeof registry.strategy === 'object' ? registry.strategy : null,
    traffic_synced_at: typeof trafficData?.synced_at === 'string' ? trafficData.synced_at : null,
    projects, releases: ledger.entries,
    followups: registry.followups || [], history: mergeHistory(previous.history || [], added).filter(h => h.at >= cutoff)
  };
}
export function failures(data) {
  return data.projects.flatMap(p => [
    p.metrics, p.releases, p.issues,
    ...(p.promotions || []),
    ...(p.package_metrics || []),
    ...(p.distribution_status || [])
  ]).filter(s => !s.ok).length;
}
async function publicJSON(name, fetcher, retryDelayMs = 250) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await fetcher(ROOT + name, {signal: AbortSignal.timeout(15000), redirect: 'manual', headers: {'Cache-Control': 'no-cache'}, cf: {cacheTtl: 0}});
    } catch (cause) {
      const error = Error('Public configuration fetch failed');
      error.publicCode = /illegal invocation|incorrect.*this/i.test(cause.message) ? 'config_fetch_context' : 'config_fetch_failed';
      error.publicSource = name;
      if (attempt === 0 && error.publicCode !== 'config_fetch_context') {
        await delay(retryDelayMs);
        continue;
      }
      throw error;
    }
    if (!r.ok) {
      if (attempt === 0 && (r.status === 429 || r.status >= 500)) {
        await delay(retryDelayMs);
        continue;
      }
      const error = Error('Public configuration unavailable');
      error.publicCode = 'config_http_' + r.status;
      error.publicSource = name;
      throw error;
    }
    return r.json();
  }
}
async function optionalPublicJSON(name, fetcher, retryDelayMs = 250) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await fetcher(ROOT + name, {signal: AbortSignal.timeout(15000), redirect: 'manual', headers: {'Cache-Control': 'no-cache'}, cf: {cacheTtl: 0}});
    } catch {
      if (attempt === 0) {
        await delay(retryDelayMs);
        continue;
      }
      return null;
    }
    if (r.status === 404) return null;
    if (!r.ok) {
      if (attempt === 0 && (r.status === 429 || r.status >= 500)) {
        await delay(retryDelayMs);
        continue;
      }
      return null;
    }
    try {
      return await r.json();
    } catch {
      return null;
    }
  }
  return null;
}
export async function scheduledRun(event, env, fetcher = (...args) => fetch(...args), options = {}) {
  const attempted = options.now ?? new Date().toISOString();
  const retryDelayMs = options.retryDelayMs ?? 250;
  const maxReuseMs = options.maxReuseMs ?? SNAPSHOT_MAX_REUSE_MS;
  let stage = 'authorization';
  try {
    if (!env.GITHUB_READ_TOKEN) throw Error('missing_read_token');
    stage = 'configuration';
    const [registry, ledger, archived, traffic, cached] = await Promise.all([
      publicJSON('registry.json', fetcher, retryDelayMs),
      publicJSON('releases.json', fetcher, retryDelayMs),
      publicJSON('snapshot.json', fetcher, retryDelayMs),
      optionalPublicJSON('traffic.json', fetcher, retryDelayMs),
      env.OBSERVATORY.get('snapshot', 'json')
    ]);
    const previous = cached && Date.parse(cached.generated_at) >= Date.parse(archived.generated_at) ? cached : archived;
    previous.history = mergeHistory(archived.history || [], cached?.history || []);
    stage = 'collection';
    const snapshot = await collect(registry, ledger, previous, githubClient(env.GITHUB_READ_TOKEN, fetcher), attempted, fetcher, traffic);
    stage = 'persist_snapshot';
    const cachedAgeMs = cached ? Date.parse(attempted) - Date.parse(cached.generated_at) : Infinity;
    const canSkipWrite = Boolean(
      cached &&
      cached.collector === snapshot.collector &&
      Date.parse(cached.generated_at) >= Date.parse(archived.generated_at) &&
      Number.isFinite(cachedAgeMs) && cachedAgeMs >= 0 && cachedAgeMs < maxReuseMs &&
      !hasSubstantiveChange(cached, snapshot)
    );
    if (!canSkipWrite) {
      await env.OBSERVATORY.put('snapshot', JSON.stringify(snapshot));
    }
    const count = failures(snapshot);
    await env.OBSERVATORY.put('health', JSON.stringify({
      attempted_at: attempted, scheduled_at: new Date(event.scheduledTime).toISOString(),
      status: count ? 'partial_failure' : 'ok', source_failures: count,
      snapshot_at: canSkipWrite ? cached.generated_at : snapshot.generated_at,
      snapshot_unchanged: canSkipWrite
    }));
    if (count) throw Error('source_failure');
  } catch (err) {
    if (err.message !== 'source_failure') await env.OBSERVATORY.put('health', JSON.stringify({
      attempted_at: attempted,
      status: err.message === 'missing_read_token' ? 'awaiting_authorization' : 'failed',
      snapshot_retained: true, stage,
      ...(err.publicCode ? {code: err.publicCode, source: err.publicSource} : {})
    }));
    // Never log response bodies, request headers or arbitrary upstream errors.
    throw Error('Observatory scheduled collection failed; see public health status');
  }
}
export default {
  scheduled(controller, env) { return scheduledRun(controller, env); },
  async fetch(request, env) {
    if (request.method !== 'GET') return new Response('Method not allowed', {status: 405});
    const path = new URL(request.url).pathname;
    const key = path === '/health' ? 'health' : path === '/snapshot' ? 'snapshot' : null;
    if (!key) return new Response('Not found', {status: 404});
    const value = await env.OBSERVATORY.get(key, 'json');
    return Response.json(value || {status: 'awaiting_first_collection'}, {
      status: value ? 200 : 503,
      headers: {'Cache-Control': 'public, max-age=30'}
    });
  }
};
