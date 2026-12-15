#!/usr/bin/env python3
"""Collect public GitHub evidence via the authenticated official gh CLI.

No tokens are read, written or copied by this program. GitHub Actions supplies
GH_TOKEN to gh; local use reuses gh's ordinary login. Partial failures retain
last-good source timestamps, not a fabricated zero or a fresh success time.
"""
import datetime as dt
import json
import os
import pathlib
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
GH = os.environ.get('GH_BIN', 'gh')
LIMIT = 100
USER_AGENT = 'xudukongju-open-source-observatory/1.0 (+https://github.com/xudukongju/open-source-observatory)'
_REPO_RE = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
_NPM_PKG_RE = re.compile(r'^(?:@[a-z0-9-~][a-z0-9-._~]*/)?[a-z0-9-~][a-z0-9-._~]*$')
_OBSERVED_PROJECT_FIELDS = ('metrics', 'releases', 'issues', 'promotions', 'package_metrics', 'distribution_status', 'traffic')
_INTERNAL_REFERRERS = frozenset({'github.com', 'raw.githubusercontent.com'})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)


class _RateLimitError(RuntimeError):
    pass


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def _repo_name(name):
    if not isinstance(name, str) or not _REPO_RE.match(name):
        raise RuntimeError('无效的仓库名称')
    return name


def _npm_package_name(name):
    if not isinstance(name, str) or not name or len(name) > 214 or not _NPM_PKG_RE.match(name):
        raise RuntimeError('无效的 npm 包名')
    return name


def _http_json(url, allow_404=False, timeout=15):
    request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Accept': 'application/json'})
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        if allow_404 and exc.code == 404:
            return None
        if exc.code == 429:
            raise RuntimeError('npm API 限流（429/RateLimit）；保留最后成功值与原始时间') from None
        raise RuntimeError('来源读取失败；保留最后成功值与原始时间') from None
    except Exception:
        raise RuntimeError('来源读取失败；保留最后成功值与原始时间') from None


def _advance_cursor(page_info, seen):
    if not page_info.get('hasNextPage'):
        return None
    cursor = page_info.get('endCursor')
    if not cursor or cursor in seen:
        raise RuntimeError('GraphQL 分页游标无效或出现循环')
    seen.add(cursor)
    return cursor


def api(path, query=None, allow_partial_errors=False):
    args = [GH, 'api', path]
    if query is not None:
        args += ['-f', 'query=' + query]
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90, universal_newlines=True)
    if r.returncode:
        # Do not publish arbitrary CLI stderr, which may include environment details.
        stderr = r.stderr or ''
        if '429' in stderr or 'rate limit' in stderr.lower():
            raise _RateLimitError('GitHub API 限流（429/RateLimit）；保留最后成功值与原始时间')
        raise RuntimeError('GitHub API 请求失败；请检查采集工作流与来源访问状态')
    result = json.loads(r.stdout)
    if isinstance(result, dict) and result.get('errors') and not allow_partial_errors:
        raise RuntimeError('GitHub GraphQL 返回错误')
    return result


_DEFAULT_API = api


def _graphql_partial(query):
    if api is _DEFAULT_API:
        return api('graphql', query, allow_partial_errors=True)
    return api('graphql', query)


def pages(path):
    result = []
    sep = '&' if '?' in path else '?'
    for page in range(1, LIMIT + 1):
        chunk = api(path + sep + 'per_page=100&page=' + str(page))
        if not isinstance(chunk, list):
            raise RuntimeError('GitHub 分页响应格式无效')
        result.extend(chunk)
        if len(chunk) < 100:
            return result
    raise RuntimeError('数据超过分页上限；需扩大采集范围后再报告完整数据')


def source(previous, fn, checked):
    try:
        return {'ok': True, 'checked_at': checked, 'observed_at': checked, 'value': fn(), 'error': None}
    except Exception as exc:
        return {'ok': False, 'checked_at': checked,
                'observed_at': previous.get('observed_at'), 'value': previous.get('value'),
                'error': str(exc) if isinstance(exc, RuntimeError) else '来源采集失败；保留最后成功快照'}


def feedback_state(author, comments, account, closed=False, state_reason=None):
    if closed:
        return 'resolved' if state_reason == 'completed' else 'closed'
    external = [c for c in comments if c.get('author') and c['author'] != account]
    owner = [c for c in comments if c.get('author') == account]
    if author == account and not external:
        return 'watching'
    last_external = max([c['created_at'] for c in external] or [''])
    last_owner = max([c['created_at'] for c in owner] or [''])
    return 'replied' if last_owner and last_owner > last_external else 'needs_reply'


def issues(repo, account):
    repo = _repo_name(repo)
    result = []
    for issue in pages('repos/' + repo + '/issues?state=all&sort=updated&direction=desc'):
        if 'pull_request' in issue:
            continue
        cs = pages('repos/' + repo + '/issues/' + str(issue['number']) + '/comments') if issue['comments'] else []
        comments = [{'author': (c.get('user') or {}).get('login'), 'created_at': c['created_at']} for c in cs]
        author = (issue.get('user') or {}).get('login')
        state_reason = issue.get('state_reason')
        result.append({'id': issue['html_url'], 'url': issue['html_url'], 'title': issue['title'], 'author': author,
            'created_at': issue['created_at'], 'updated_at': issue['updated_at'], 'kind': 'issue',
            'state': feedback_state(author, comments, account, issue['state'] == 'closed', state_reason),
            'comments': len(cs), 'external_comments': sum(bool(c.get('author')) and c['author'] != account for c in comments),
            'state_reason': state_reason})
    return result


def discussion(item, account):
    owner, repo = _repo_name(item['repo']).split('/')
    number = item.get('number')
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        raise RuntimeError('无效的讨论编号')
    # JSON literals provide GraphQL-safe quoting. All paginated replies are read.
    base = 'repository(owner:%s,name:%s){isPrivate discussion(number:%d)' % (json.dumps(owner), json.dumps(repo), number)
    comments, seen, cursor, meta = [], set(), None, None
    for _ in range(LIMIT):
        after = ',after:' + json.dumps(cursor) if cursor else ''
        q = 'query{' + base + '{title url createdAt updatedAt upvoteCount comments(first:100' + after + '){pageInfo{hasNextPage endCursor} nodes{id url bodyText createdAt author{login} replies(first:100){pageInfo{hasNextPage endCursor} nodes{url bodyText createdAt author{login}}}}}}}}'
        repository = (api('graphql', q).get('data') or {}).get('repository')
        if not repository or repository.get('isPrivate') is not False:
            raise RuntimeError('仅允许采集公开讨论')
        node = repository.get('discussion')
        if not node:
            raise RuntimeError('推广讨论不存在或不可读')
        meta = node
        for c in node['comments']['nodes']:
            replies = c['replies']['nodes'][:]
            reply_seen = set()
            next_reply = _advance_cursor(c['replies']['pageInfo'], reply_seen)
            for _ in range(LIMIT):
                if not next_reply:
                    break
                rq = 'query{node(id:%s){... on DiscussionComment{replies(first:100,after:%s){pageInfo{hasNextPage endCursor} nodes{url bodyText createdAt author{login}}}}}}' % (json.dumps(c['id']), json.dumps(next_reply))
                rr = api('graphql', rq)['data']['node']['replies']
                replies.extend(rr['nodes'])
                next_reply = _advance_cursor(rr['pageInfo'], reply_seen)
            if next_reply:
                raise RuntimeError('讨论回复超过分页上限')
            author = (c.get('author') or {}).get('login')
            normalized = [{'author': (r.get('author') or {}).get('login'), 'created_at': r['createdAt']} for r in replies]
            comments.append({'id': c['url'], 'url': c['url'], 'title': c['bodyText'][:180] or '（空评论）',
                'author': author, 'kind': 'discussion', 'created_at': c['createdAt'],
                'updated_at': max([c['createdAt']] + [r['createdAt'] for r in replies]),
                'comments': len(replies), 'external_comments': sum(bool(r.get('author')) and r['author'] != account for r in normalized),
                'state': feedback_state(author, normalized, account)})
        cursor = _advance_cursor(node['comments']['pageInfo'], seen)
        if not cursor:
            return {'url': meta['url'], 'title': meta['title'], 'channel': item['channel'],
                    'upvotes': meta['upvoteCount'], 'comments': comments,
                    'comment_count': sum(1 + c['comments'] for c in comments), 'updated_at': meta['updatedAt']}
    raise RuntimeError('讨论评论超过分页上限')


def metrics(repo):
    r = api('repos/' + _repo_name(repo))
    if r.get('private') is not False:
        raise RuntimeError('仅允许采集公开仓库')
    return {k: r[k] for k in ['stargazers_count', 'forks_count', 'subscribers_count', 'pushed_at', 'archived']}


def _validate_batch_metrics(entry):
    if not isinstance(entry, dict):
        raise RuntimeError('批量指标响应缺少仓库数据')
    if (not isinstance(entry.get('isPrivate'), bool) or not isinstance(entry.get('isArchived'), bool)
            or not isinstance(entry.get('stargazerCount'), int) or isinstance(entry.get('stargazerCount'), bool)
            or not isinstance(entry.get('forkCount'), int) or isinstance(entry.get('forkCount'), bool)
            or not isinstance((entry.get('watchers') or {}).get('totalCount'), int)
            or isinstance((entry.get('watchers') or {}).get('totalCount'), bool)
            or not isinstance(entry.get('pushedAt'), str)):
        raise RuntimeError('批量指标响应格式无效')
    return {
        'private': entry['isPrivate'],
        'stargazers_count': entry['stargazerCount'],
        'forks_count': entry['forkCount'],
        'subscribers_count': entry['watchers']['totalCount'],
        'pushed_at': entry['pushedAt'],
        'archived': entry['isArchived'],
    }


def batch_repo_metrics(repos):
    """One GraphQL batch replaces one REST repos/<owner>/<name> call per project.

    Any transport or shape failure raises so callers fall back to per-repo REST.
    """
    unique = list(dict.fromkeys(_repo_name(r) for r in repos))
    parts = []
    for i, repo in enumerate(unique):
        owner, name = repo.split('/')
        parts.append('r%d:repository(owner:%s,name:%s){isPrivate isArchived pushedAt stargazerCount forkCount watchers{totalCount}}'
                     % (i, json.dumps(owner), json.dumps(name)))
    data = api('graphql', 'query{' + ' '.join(parts) + '}').get('data')
    if not isinstance(data, dict):
        raise RuntimeError('批量指标响应格式无效')
    return {repo: _validate_batch_metrics(data.get('r%d' % i)) for i, repo in enumerate(unique)}


def releases(repo):
    return [{'tag': r['tag_name'], 'url': r['html_url'], 'published_at': r['published_at'],
             'prerelease': r['prerelease'], 'assets': [{'name': a['name'], 'downloads': a['download_count']} for a in r['assets']]}
            for r in pages('repos/' + _repo_name(repo) + '/releases') if not r['draft']]


def npm_registry_latest(name):
    pkg = _npm_package_name(name)
    data = _http_json('https://registry.npmjs.org/' + urllib.parse.quote(pkg, safe='') + '/latest', allow_404=True)
    if data is None:
        return {'published': False, 'latest_version': None}
    version = data.get('version') if isinstance(data, dict) else None
    return {'published': True, 'latest_version': version if isinstance(version, str) else None}


def _normalize_npm_point(row):
    if row is None:
        return None
    if not isinstance(row, dict) or not isinstance(row.get('downloads'), (int, float)) or isinstance(row.get('downloads'), bool):
        raise RuntimeError('npm 下载数据格式无效')
    return {'downloads': int(row['downloads']), 'start': row.get('start'), 'end': row.get('end')}


def npm_downloads_point(period, names):
    if period not in ('last-week', 'last-month'):
        raise RuntimeError('无效的 npm 统计周期')
    unique = list(dict.fromkeys(_npm_package_name(n) for n in names))
    results = {}
    if not unique:
        return results
    scoped = [n for n in unique if '/' in n]
    unscoped = [n for n in unique if '/' not in n]
    if len(unscoped) >= 2:
        try:
            path = ','.join(urllib.parse.quote(n, safe='') for n in unscoped)
            data = _http_json('https://api.npmjs.org/downloads/point/%s/%s' % (period, path))
            if not isinstance(data, dict):
                raise RuntimeError('npm 批量下载格式无效')
            for pkg in unscoped:
                try:
                    results[pkg] = {'ok': True, 'value': _normalize_npm_point(data.get(pkg))}
                except Exception as exc:
                    results[pkg] = {'ok': False, 'error': exc}
        except Exception as exc:
            for pkg in unscoped:
                results[pkg] = {'ok': False, 'error': exc}
    singles = (unscoped if len(unscoped) == 1 else []) + scoped
    for pkg in singles:
        try:
            row = _http_json('https://api.npmjs.org/downloads/point/%s/%s' % (period, urllib.parse.quote(pkg, safe='')), allow_404=True)
            results[pkg] = {'ok': True, 'value': _normalize_npm_point(row)}
        except Exception as exc:
            results[pkg] = {'ok': False, 'error': exc}
    return results


def prefetch_npm(registry):
    names = list(dict.fromkeys(
        pkg['name']
        for p in registry.get('projects', [])
        for pkg in p.get('packages', [])
        if pkg.get('ecosystem') == 'npm'
    ))
    if not names:
        return {'reg': {}, 'w7': {}, 'm30': {}}
    w7 = npm_downloads_point('last-week', names)
    m30 = npm_downloads_point('last-month', names)
    reg = {}
    for name in names:
        try:
            reg[name] = {'ok': True, 'value': npm_registry_latest(name)}
        except Exception as exc:
            reg[name] = {'ok': False, 'error': exc}
    return {'reg': reg, 'w7': w7, 'm30': m30}


def fetch_distribution(item):
    repo = _repo_name(item['repo'])
    number = item.get('number')
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        raise RuntimeError('无效的分发编号')
    kind = item.get('kind')
    if kind == 'github_pr':
        pr = api('repos/' + repo + '/pulls/' + str(number))
        if ((pr.get('base') or {}).get('repo') or {}).get('private') is True:
            raise RuntimeError('仅允许采集公开仓库 PR')
        state = 'merged' if (pr.get('merged') or pr.get('merged_at')) else ('closed' if pr.get('state') == 'closed' else 'open')
        res = {
            'state': state,
            'title': pr.get('title'),
            'comments': pr['comments'] if isinstance(pr.get('comments'), int) else 0,
            'review_comments': pr['review_comments'] if isinstance(pr.get('review_comments'), int) else 0,
            'merged_at': pr.get('merged_at'),
            'updated_at': pr.get('updated_at'),
            'url': pr.get('html_url') or item.get('url'),
        }
        if item.get('note'):
            res['note'] = item['note']
        return res
    if kind == 'github_issue':
        iss = api('repos/' + repo + '/issues/' + str(number))
        res = {
            'state': 'closed' if iss.get('state') == 'closed' else 'open',
            'title': iss.get('title'),
            'comments': iss['comments'] if isinstance(iss.get('comments'), int) else 0,
            'updated_at': iss.get('updated_at'),
            'url': iss.get('html_url') or item.get('url'),
        }
        if item.get('note'):
            res['note'] = item['note']
        return res
    raise RuntimeError('不支持的分发采集类型')


def _is_graphql_rate_limit(err):
    if not isinstance(err, dict):
        return False
    if err.get('type') == 'RATE_LIMITED':
        return True
    msg = err.get('message')
    return isinstance(msg, str) and bool(re.search(r'rate.?limit', msg, re.IGNORECASE))


def _count_review_comments(pr):
    threads = pr.get('reviewThreads')
    if isinstance(threads, dict):
        nodes = threads.get('nodes')
        if isinstance(nodes, list):
            total = 0
            for thread in nodes:
                if not isinstance(thread, dict):
                    continue
                comments = thread.get('comments')
                count = comments.get('totalCount') if isinstance(comments, dict) else None
                if isinstance(count, int) and not isinstance(count, bool):
                    total += count
            return total
        total_count = threads.get('totalCount')
        if isinstance(total_count, int) and not isinstance(total_count, bool):
            return total_count
    return 0


def _normalize_batch_distribution(entry, item):
    if not isinstance(entry, dict):
        raise RuntimeError('批量分发响应缺少仓库数据')
    if entry.get('isPrivate') is not False:
        raise RuntimeError('Public repository required')
    kind = item.get('kind')
    if kind == 'github_pr':
        pr = entry.get('pullRequest')
        if not isinstance(pr, dict) or not isinstance(pr.get('state'), str) or not isinstance(pr.get('title'), str):
            raise RuntimeError('批量分发响应缺少 PR 数据')
        state = 'merged' if (pr.get('merged') or pr.get('mergedAt') or pr.get('state') == 'MERGED') else (
            'closed' if pr.get('state') == 'CLOSED' else 'open'
        )
        comments_obj = pr.get('comments')
        comments_count = comments_obj.get('totalCount') if isinstance(comments_obj, dict) else None
        res = {
            'state': state,
            'title': pr['title'],
            'comments': comments_count if isinstance(comments_count, int) and not isinstance(comments_count, bool) else 0,
            'review_comments': _count_review_comments(pr),
            'merged_at': pr.get('mergedAt'),
            'updated_at': pr.get('updatedAt'),
            'url': pr.get('url') or item.get('url'),
        }
        if item.get('note'):
            res['note'] = item['note']
        return res
    if kind == 'github_issue':
        iss = entry.get('issue')
        if not isinstance(iss, dict) or not isinstance(iss.get('state'), str) or not isinstance(iss.get('title'), str):
            raise RuntimeError('批量分发响应缺少 Issue 数据')
        comments_obj = iss.get('comments')
        comments_count = comments_obj.get('totalCount') if isinstance(comments_obj, dict) else None
        res = {
            'state': 'closed' if iss.get('state') == 'CLOSED' else 'open',
            'title': iss['title'],
            'comments': comments_count if isinstance(comments_count, int) and not isinstance(comments_count, bool) else 0,
            'updated_at': iss.get('updatedAt'),
            'url': iss.get('url') or item.get('url'),
        }
        if item.get('note'):
            res['note'] = item['note']
        return res
    raise RuntimeError('不支持的分发采集类型')


def fetch_batch_distributions(items):
    """One GraphQL batch replaces per-item REST PR/Issue calls for live distributions.

    Per-item 404/private/null errors stay isolated to that alias; whole-batch rate limits
    raise _RateLimitError so callers do not amplify requests via per-item REST fallback.
    """
    live = [
        item for item in (items or [])
        if isinstance(item, dict) and not item.get('freeze') and item.get('kind') in ('github_pr', 'github_issue')
    ]
    out = {}
    if not live:
        return out
    queried = []
    seen = set()
    for item in live:
        key = _distribution_key(item)
        if key in seen:
            continue
        seen.add(key)
        try:
            repo = _repo_name(item.get('repo'))
            number = item.get('number')
            if not isinstance(number, int) or isinstance(number, bool) or number < 1:
                raise RuntimeError('无效的分发编号')
            owner, name = repo.split('/')
            queried.append(('d%d' % len(queried), key, item, owner, name))
        except Exception as exc:
            out[key] = {'ok': False, 'error': exc}
    if not queried:
        return out
    parts = []
    for alias, _key, item, owner, name in queried:
        if item['kind'] == 'github_pr':
            sel = 'pullRequest(number:%d){state merged mergedAt title url updatedAt comments{totalCount} reviewThreads(first:100){nodes{comments{totalCount}}}}' % item['number']
        else:
            sel = 'issue(number:%d){state title url updatedAt comments{totalCount}}' % item['number']
        parts.append('%s:repository(owner:%s,name:%s){isPrivate %s}' % (alias, json.dumps(owner), json.dumps(name), sel))
    response = _graphql_partial('query{' + ' '.join(parts) + '}')
    errors = response.get('errors') if isinstance(response, dict) and isinstance(response.get('errors'), list) else []
    rate_limit_err = next((e for e in errors if _is_graphql_rate_limit(e)), None)
    data = response.get('data') if isinstance(response, dict) else None
    if not isinstance(data, dict):
        if rate_limit_err:
            raise _RateLimitError('GitHub API 限流（429/RateLimit）；保留最后成功值与原始时间')
        raise RuntimeError('批量分发响应格式无效')
    errored_aliases = {}
    for err in errors:
        path = err.get('path') if isinstance(err, dict) else None
        if isinstance(path, list) and path and isinstance(path[0], str) and path[0] not in errored_aliases:
            errored_aliases[path[0]] = err
    if not any((alias in data or alias in errored_aliases) for alias, *_ in queried):
        if rate_limit_err:
            raise _RateLimitError('GitHub API 限流（429/RateLimit）；保留最后成功值与原始时间')
        raise RuntimeError('批量分发响应格式无效')
    for alias, key, item, _owner, _name in queried:
        try:
            if alias in errored_aliases:
                if _is_graphql_rate_limit(errored_aliases[alias]):
                    raise _RateLimitError('GitHub API 限流（429/RateLimit）；保留最后成功值与原始时间')
                raise RuntimeError('来源读取失败；保留最后成功值与原始时间')
            out[key] = {'ok': True, 'value': _normalize_batch_distribution(data.get(alias), item)}
        except Exception as exc:
            out[key] = {'ok': False, 'error': exc}
    return out


def _distribution_key(item):
    if item.get('kind') in ('github_pr', 'github_issue'):
        return item['repo'] + '#' + str(item['number'])
    return str(item.get('kind')) + ':' + str(item.get('channel') or item.get('label') or 'unknown')


def merge_history(*histories):
    rows = {(h['project'], h['at']): h for history in histories for h in history}
    return sorted(rows.values(), key=lambda h: h['at'])


def cloud_snapshot(url):
    if url != 'https://xiaosong-observatory-collector.xudukongju.workers.dev/snapshot':
        raise ValueError('Unexpected collector URL')
    request = urllib.request.Request(url, headers={
        'User-Agent': USER_AGENT,
        'Accept': 'application/json'})
    with urllib.request.urlopen(request, timeout=20) as response:
        data = json.load(response)
    if (data.get('schema') != 1 or data.get('collector') != 'cloudflare-cron'
            or not all(isinstance(data.get(k), list) for k in ('projects', 'history', 'releases', 'followups'))):
        raise ValueError('Invalid cloud snapshot')
    dt.datetime.fromisoformat(data['generated_at'].replace('Z', '+00:00'))
    return data


def source_failures(data):
    return sum(
        not s['ok']
        for p in data['projects']
        for s in (
            [p['metrics'], p['releases'], p['issues']]
            + p.get('promotions', [])
            + p.get('package_metrics', [])
            + p.get('distribution_status', [])
        )
    )


def load_traffic(root=ROOT):
    traffic_path = root / 'data/traffic.json'
    if not traffic_path.exists():
        return None
    try:
        data = json.loads(traffic_path.read_text())
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _normalize_traffic_referrers(raw):
    if not isinstance(raw, list):
        return []
    result = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        referrer = item.get('referrer')
        if not isinstance(referrer, str) or not referrer.strip():
            continue
        count = item.get('count')
        uniques = item.get('uniques')
        result.append({
            'referrer': referrer.strip(),
            'count': int(count) if isinstance(count, (int, float)) and not isinstance(count, bool) else 0,
            'uniques': int(uniques) if isinstance(uniques, (int, float)) and not isinstance(uniques, bool) else 0,
        })
    return result


def resolve_repo_traffic(traffic_data, repo):
    if not isinstance(traffic_data, dict):
        return None
    repo_map = traffic_data.get('repos') if isinstance(traffic_data.get('repos'), dict) else traffic_data
    row = repo_map.get(repo)
    if not isinstance(row, dict):
        return None
    views = row.get('views_14d')
    uniques = row.get('uniques_14d')
    views_14d = int(views) if isinstance(views, (int, float)) and not isinstance(views, bool) else None
    uniques_14d = int(uniques) if isinstance(uniques, (int, float)) and not isinstance(uniques, bool) else None
    if views_14d is None and uniques_14d is None:
        return None
    referrers_14d = _normalize_traffic_referrers(row.get('referrers_14d'))
    if isinstance(row.get('external_referrers_14d'), list):
        external_referrers_14d = _normalize_traffic_referrers(row.get('external_referrers_14d'))
    else:
        external_referrers_14d = [r for r in referrers_14d if r['referrer'].lower() not in _INTERNAL_REFERRERS]
    return {
        'views_14d': views_14d,
        'uniques_14d': uniques_14d,
        'referrers_14d': referrers_14d,
        'external_referrers_14d': external_referrers_14d,
    }


def collect(root=ROOT, cloud_url=None):
    registry = json.loads((root / 'data/registry.json').read_text())
    ledger = json.loads((root / 'data/releases.json').read_text())
    traffic_data = load_traffic(root)
    traffic_synced_at = traffic_data.get('synced_at') if isinstance(traffic_data, dict) and isinstance(traffic_data.get('synced_at'), str) else None
    strategy = registry.get('strategy') if isinstance(registry.get('strategy'), dict) else None
    path = root / 'data/snapshot.json'
    old = json.loads(path.read_text()) if path.exists() else {}
    if cloud_url:
        try:
            cloud = cloud_snapshot(cloud_url)
            cloud['history'] = merge_history(old.get('history', []), cloud['history'])
            age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(cloud['generated_at'].replace('Z', '+00:00'))
            configs = [{k: v for k, v in p.items() if k not in _OBSERVED_PROJECT_FIELDS} for p in cloud['projects']]
            if (dt.timedelta(0) <= age <= dt.timedelta(minutes=45)
                    and configs == registry['projects'] and cloud['releases'] == ledger['entries']
                    and cloud['followups'] == registry.get('followups', [])
                    and cloud.get('strategy') == strategy
                    and cloud.get('traffic_synced_at') == traffic_synced_at
                    and cloud['generated_at'] >= old.get('generated_at', '')):
                cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=90)).isoformat().replace('+00:00', 'Z')
                cloud['history'] = [h for h in cloud['history'] if h['at'] >= cutoff]
                path.write_text(json.dumps(cloud, ensure_ascii=False, indent=2) + '\n')
                print('Archived actual Cloudflare observation: ' + cloud['generated_at'])
                return source_failures(cloud)
            old['history'] = cloud['history']
        except Exception:
            print('Cloud snapshot unavailable; using GitHub collector fallback')
    checked = now()
    prev = {p['id']: p for p in old.get('projects', [])}
    npm_cache = prefetch_npm(registry)
    try:
        batch_cache = batch_repo_metrics([c.get('repo') for c in registry['projects']])
    except Exception:
        batch_cache = None
    live_distributions = [
        item
        for c in registry['projects']
        for item in c.get('distributions', [])
        if isinstance(item, dict) and not item.get('freeze') and item.get('kind') in ('github_pr', 'github_issue')
    ]
    dist_batch_cache = {}
    dist_batch_rate_limited = None
    if live_distributions:
        try:
            dist_batch_cache = fetch_batch_distributions(live_distributions)
        except _RateLimitError as exc:
            dist_batch_cache = None
            dist_batch_rate_limited = exc
        except Exception:
            dist_batch_cache = None
    projects = []
    for config in registry['projects']:
        p = dict(config)
        before = prev.get(p['id'], {})
        repo = _repo_name(p['repo'])
        public_repo = False

        def fetch_metrics(repo=repo):
            nonlocal public_repo
            value = batch_cache[repo] if batch_cache is not None else metrics(repo)
            if value.get('private') is not False:
                raise RuntimeError('仅允许采集公开仓库')
            public_repo = True
            return {k: value[k] for k in ['stargazers_count', 'forks_count', 'subscribers_count', 'pushed_at', 'archived']}

        def require_public(fn):
            if not public_repo:
                raise RuntimeError('未验证公开仓库可见性，拒绝枚举')
            return fn()

        p['metrics'] = source(before.get('metrics', {}), fetch_metrics, checked)
        p['releases'] = source(before.get('releases', {}), lambda repo=repo: require_public(lambda: releases(repo)), checked)
        p['issues'] = source(before.get('issues', {}), lambda repo=repo: require_public(lambda: issues(repo, registry['account'])), checked)
        p['promotions'] = []
        for d in config.get('discussions', []):
            key = d['repo'] + '#' + str(d['number'])
            prior = next((x for x in before.get('promotions', []) if x['key'] == key), {})
            p['promotions'].append(dict(source(prior, lambda d=d: discussion(d, registry['account']), checked), key=key))
        p['package_metrics'] = []
        for pkg in config.get('packages', []):
            eco = pkg.get('ecosystem')
            name = pkg.get('name')
            key = str(eco) + ':' + str(name)
            prior = next((x for x in before.get('package_metrics', []) if x.get('key') == key), {})

            def build_pkg(eco=eco, name=name):
                if eco != 'npm':
                    raise RuntimeError('不支持的包生态')
                reg_state = npm_cache['reg'].get(name)
                if not reg_state or not reg_state.get('ok'):
                    raise reg_state['error'] if reg_state and reg_state.get('error') else RuntimeError('npm registry 采集失败')
                url = 'https://www.npmjs.com/package/' + name
                if not reg_state['value']['published']:
                    return {
                        'ecosystem': 'npm', 'name': name, 'published': False, 'latest_version': None,
                        'downloads_7d': 0, 'downloads_30d': 0, 'period_7d': None, 'period_30d': None, 'url': url,
                    }
                d7 = npm_cache['w7'].get(name)
                d30 = npm_cache['m30'].get(name)
                if not d7 or not d7.get('ok'):
                    raise d7['error'] if d7 and d7.get('error') else RuntimeError('npm 7d 下载采集失败')
                if not d30 or not d30.get('ok'):
                    raise d30['error'] if d30 and d30.get('error') else RuntimeError('npm 30d 下载采集失败')
                v7, v30 = d7.get('value'), d30.get('value')
                return {
                    'ecosystem': 'npm', 'name': name, 'published': True,
                    'latest_version': reg_state['value']['latest_version'],
                    'downloads_7d': v7['downloads'] if v7 else 0,
                    'downloads_30d': v30['downloads'] if v30 else 0,
                    'period_7d': {'start': v7['start'], 'end': v7['end']} if v7 else None,
                    'period_30d': {'start': v30['start'], 'end': v30['end']} if v30 else None,
                    'url': url,
                }

            p['package_metrics'].append(dict(source(prior, build_pkg, checked), key=key, ecosystem=eco, name=name))
        p['distribution_status'] = []
        for item in config.get('distributions', []):
            key = _distribution_key(item)
            kind = item.get('kind')
            if kind in ('github_pr', 'github_issue'):
                if item.get('freeze'):
                    val = {
                        'state': item.get('state', 'closed'),
                        'title': item.get('title') or item.get('label') or key,
                        'comments': item['comments'] if isinstance(item.get('comments'), int) else 0,
                        'updated_at': item.get('updated_at'),
                        'url': item.get('url') or ('https://github.com/%s/%s/%s' % (item['repo'], 'pull' if kind == 'github_pr' else 'issues', item['number'])),
                    }
                    if kind == 'github_pr':
                        val['review_comments'] = item['review_comments'] if isinstance(item.get('review_comments'), int) else 0
                        val['merged_at'] = item.get('merged_at')
                    if item.get('note'):
                        val['note'] = item['note']
                    p['distribution_status'].append({
                        'key': key, 'kind': kind, 'label': item.get('label') or key,
                        'repo': item['repo'], 'number': item['number'],
                        'frozen': True, 'ok': True, 'checked_at': checked,
                        'observed_at': item.get('updated_at') or checked, 'error': None, 'value': val,
                    })
                else:
                    prior = next((x for x in before.get('distribution_status', []) if x.get('key') == key), {})

                    def resolve_dist(item=item, key=key):
                        if dist_batch_rate_limited is not None:
                            raise dist_batch_rate_limited
                        if dist_batch_cache is not None:
                            entry = dist_batch_cache.get(key)
                            if not entry:
                                raise RuntimeError('批量分发响应缺少条目')
                            if not entry.get('ok'):
                                raise entry['error']
                            val = {k: v for k, v in entry['value'].items() if k != 'note'}
                            val['url'] = val.get('url') or item.get('url')
                            if item.get('note'):
                                val['note'] = item['note']
                            return val
                        return fetch_distribution(item)

                    p['distribution_status'].append(dict(
                        source(prior, resolve_dist, checked),
                        key=key, kind=kind, label=item.get('label') or key,
                        repo=item['repo'], number=item['number'],
                    ))
            else:
                val = {'state': item.get('status', 'planned'), 'url': item.get('url')}
                if item.get('note'):
                    val['note'] = item['note']
                p['distribution_status'].append({
                    'key': key, 'kind': kind, 'channel': item.get('channel') or item.get('label'),
                    'label': item.get('label') or item.get('channel'),
                    'static': True, 'ok': True, 'checked_at': checked, 'observed_at': checked, 'error': None,
                    'value': val,
                })
        p['traffic'] = resolve_repo_traffic(traffic_data, repo)
        projects.append(p)
    history = old.get('history', [])
    for p in projects:
        if p['metrics']['ok']:
            row = {'at': checked, 'project': p['id'], 'stars': p['metrics']['value']['stargazers_count'],
                   'forks': p['metrics']['value']['forks_count']}
            npm_pkgs = [s for s in p.get('package_metrics', []) if s.get('ecosystem') == 'npm']
            if npm_pkgs and all(s.get('ok') and s.get('value') for s in npm_pkgs):
                row['npm_7d'] = sum(s['value'].get('downloads_7d') or 0 for s in npm_pkgs)
                row['npm_30d'] = sum(s['value'].get('downloads_30d') or 0 for s in npm_pkgs)
            history.append(row)
    # Preserve 90 days of time-stamped observations; never infer a pre-launch zero.
    cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=90)).isoformat().replace('+00:00', 'Z')
    history = [h for h in history if h['at'] >= cutoff]
    result = {'schema': 1, 'generated_at': checked, 'account': registry['account'], 'timezone': registry['timezone'],
              'collection_interval_minutes': 15, 'strategy': strategy, 'traffic_synced_at': traffic_synced_at,
              'projects': projects, 'releases': ledger['entries'],
              'followups': registry.get('followups', []), 'history': history}
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    errors = source_failures(result)
    print('Snapshot: %d project(s), %d source failure(s)' % (len(projects), errors))
    return errors


if __name__ == '__main__':
    failures = collect(cloud_url=os.environ.get('CLOUD_SNAPSHOT_URL'))
    # Snapshot is still committed by workflow (partial failure evidence matters).
    raise SystemExit(1 if failures else 0)
