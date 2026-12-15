#!/usr/bin/env node
/**
 * Sync 14-day GitHub repository traffic (views & popular referrers) using the
 * local owner-authenticated official `gh` CLI.
 *
 * Cloudflare Worker's read-only public PAT intentionally lacks `/traffic` push
 * scope, so this script runs locally under the repo owner account and writes
 * public aggregate metrics into `data/traffic.json` for Worker & collect.py.
 */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_LOCAL_GH = '/Users/huangxiaosong/Desktop/astra/插件开发/.tools/github-cli/gh';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const INTERNAL_REFERRERS = new Set(['github.com', 'raw.githubusercontent.com']);

export function resolveGhBin(env = process.env) {
  if (env.GH_BIN) return env.GH_BIN;
  if (fs.existsSync(DEFAULT_LOCAL_GH)) return DEFAULT_LOCAL_GH;
  return 'gh';
}

export function validateRepoName(name) {
  if (typeof name !== 'string' || !REPO_RE.test(name)) {
    throw new Error(`Invalid repository name: ${String(name)}`);
  }
  return name;
}

export function normalizeReferrers(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid GitHub referrers payload: expected array');
  }
  return raw
    .filter(item => item && typeof item.referrer === 'string' && item.referrer.trim())
    .map(item => ({
      referrer: item.referrer.trim(),
      count: typeof item.count === 'number' && Number.isFinite(item.count) ? item.count : 0,
      uniques: typeof item.uniques === 'number' && Number.isFinite(item.uniques) ? item.uniques : 0
    }));
}

export function filterExternalReferrers(referrers) {
  return referrers.filter(item => !INTERNAL_REFERRERS.has(item.referrer.trim().toLowerCase()));
}

export function normalizeRepoTraffic(viewsPayload, referrersPayload) {
  if (!viewsPayload || typeof viewsPayload !== 'object' ||
      typeof viewsPayload.count !== 'number' || typeof viewsPayload.uniques !== 'number') {
    throw new Error('Invalid GitHub traffic/views payload');
  }
  const referrers_14d = normalizeReferrers(referrersPayload);
  const external_referrers_14d = filterExternalReferrers(referrers_14d);
  return {
    views_14d: viewsPayload.count,
    uniques_14d: viewsPayload.uniques,
    referrers_14d,
    external_referrers_14d
  };
}

function defaultGhApi(apiPath, ghBin) {
  const stdout = execFileSync(ghBin, ['api', apiPath], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(stdout);
}

export function syncTraffic({
  root = REPO_ROOT,
  ghBin = resolveGhBin(),
  api = (apiPath) => defaultGhApi(apiPath, ghBin),
  now = new Date().toISOString(),
  dryRun = false
} = {}) {
  const registryPath = path.join(root, 'data', 'registry.json');
  const trafficPath = path.join(root, 'data', 'traffic.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  if (!Array.isArray(registry.projects)) {
    throw new Error('Invalid data/registry.json: missing projects array');
  }
  const repos = {};
  const seen = new Set();
  for (const project of registry.projects) {
    const repo = validateRepoName(project.repo);
    if (seen.has(repo)) continue;
    seen.add(repo);
    const views = api(`repos/${repo}/traffic/views`);
    const referrers = api(`repos/${repo}/traffic/popular/referrers`);
    repos[repo] = normalizeRepoTraffic(views, referrers);
  }
  const payload = {
    schema: 1,
    synced_at: now,
    repos
  };
  if (!dryRun) {
    const tmpPath = `${trafficPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, trafficPath);
  }
  return payload;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dryRun = process.argv.includes('--dry-run');
  const result = syncTraffic({dryRun});
  const entries = Object.entries(result.repos);
  const totalViews = entries.reduce((sum, [, r]) => sum + r.views_14d, 0);
  const totalUniques = entries.reduce((sum, [, r]) => sum + r.uniques_14d, 0);
  const extDomains = new Set(entries.flatMap(([, r]) => r.external_referrers_14d.map(x => x.referrer.toLowerCase())));
  console.log(`Synced GitHub 14d traffic at ${result.synced_at} (${entries.length} repos${dryRun ? ', dry-run' : ''})`);
  for (const [repo, r] of entries) {
    const ext = r.external_referrers_14d.map(x => `${x.referrer}(${x.uniques}/${x.count})`).join(', ') || 'none';
    console.log(`  ${repo}: views=${r.views_14d}, uniques=${r.uniques_14d}, ext_referrers=${ext}`);
  }
  console.log(`Total: views_14d=${totalViews}, uniques_14d=${totalUniques}, external_domains=${extDomains.size}`);
}
