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
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
GH = os.environ.get('GH_BIN', 'gh')
LIMIT = 100
_REPO_RE = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def _repo_name(name):
    if not isinstance(name, str) or not _REPO_RE.match(name):
        raise RuntimeError('无效的仓库名称')
    return name


def _advance_cursor(page_info, seen):
    if not page_info.get('hasNextPage'):
        return None
    cursor = page_info.get('endCursor')
    if not cursor or cursor in seen:
        raise RuntimeError('GraphQL 分页游标无效或出现循环')
    seen.add(cursor)
    return cursor


def api(path, query=None):
    args = [GH, 'api', path]
    if query is not None:
        args += ['-f', 'query=' + query]
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90, universal_newlines=True)
    if r.returncode:
        # Do not publish arbitrary CLI stderr, which may include environment details.
        raise RuntimeError('GitHub API 请求失败；请检查采集工作流与来源访问状态')
    result = json.loads(r.stdout)
    if isinstance(result, dict) and result.get('errors'):
        raise RuntimeError('GitHub GraphQL 返回错误')
    return result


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


def releases(repo):
    return [{'tag': r['tag_name'], 'url': r['html_url'], 'published_at': r['published_at'],
             'prerelease': r['prerelease'], 'assets': [{'name': a['name'], 'downloads': a['download_count']} for a in r['assets']]}
            for r in pages('repos/' + _repo_name(repo) + '/releases') if not r['draft']]


def merge_history(*histories):
    rows = {(h['project'], h['at']): h for history in histories for h in history}
    return sorted(rows.values(), key=lambda h: h['at'])


def cloud_snapshot(url):
    if url != 'https://xiaosong-observatory-collector.xudukongju.workers.dev/snapshot':
        raise ValueError('Unexpected collector URL')
    request = urllib.request.Request(url, headers={
        'User-Agent': 'xudukongju-open-source-observatory/1.0 (+https://github.com/xudukongju/open-source-observatory)',
        'Accept': 'application/json'})
    with urllib.request.urlopen(request, timeout=20) as response:
        data = json.load(response)
    if (data.get('schema') != 1 or data.get('collector') != 'cloudflare-cron'
            or not all(isinstance(data.get(k), list) for k in ('projects', 'history', 'releases', 'followups'))):
        raise ValueError('Invalid cloud snapshot')
    dt.datetime.fromisoformat(data['generated_at'].replace('Z', '+00:00'))
    return data


def source_failures(data):
    return sum(not s['ok'] for p in data['projects'] for s in [p['metrics'], p['releases'], p['issues']] + p['promotions'])


def collect(root=ROOT, cloud_url=None):
    registry = json.loads((root / 'data/registry.json').read_text())
    ledger = json.loads((root / 'data/releases.json').read_text())
    path = root / 'data/snapshot.json'
    old = json.loads(path.read_text()) if path.exists() else {}
    if cloud_url:
        try:
            cloud = cloud_snapshot(cloud_url)
            cloud['history'] = merge_history(old.get('history', []), cloud['history'])
            age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(cloud['generated_at'].replace('Z', '+00:00'))
            configs = [{k: v for k, v in p.items() if k not in ('metrics', 'releases', 'issues', 'promotions')} for p in cloud['projects']]
            if (dt.timedelta(0) <= age <= dt.timedelta(minutes=45)
                    and configs == registry['projects'] and cloud['releases'] == ledger['entries']
                    and cloud['followups'] == registry.get('followups', [])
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
    projects = []
    for config in registry['projects']:
        p = dict(config)
        before = prev.get(p['id'], {})
        repo = _repo_name(p['repo'])
        public_repo = False

        def fetch_metrics(repo=repo):
            nonlocal public_repo
            value = metrics(repo)
            public_repo = True
            return value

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
        projects.append(p)
    history = old.get('history', [])
    for p in projects:
        if p['metrics']['ok']:
            history.append({'at': checked, 'project': p['id'], 'stars': p['metrics']['value']['stargazers_count'],
                            'forks': p['metrics']['value']['forks_count']})
    # Preserve 90 days of time-stamped observations; never infer a pre-launch zero.
    cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=90)).isoformat().replace('+00:00', 'Z')
    history = [h for h in history if h['at'] >= cutoff]
    result = {'schema': 1, 'generated_at': checked, 'account': registry['account'], 'timezone': registry['timezone'],
              'collection_interval_minutes': 15, 'projects': projects, 'releases': ledger['entries'],
              'followups': registry.get('followups', []), 'history': history}
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    errors = source_failures(result)
    print('Snapshot: %d project(s), %d source failure(s)' % (len(projects), errors))
    return errors


if __name__ == '__main__':
    failures = collect(cloud_url=os.environ.get('CLOUD_SNAPSHOT_URL'))
    # Snapshot is still committed by workflow (partial failure evidence matters).
    raise SystemExit(1 if failures else 0)
