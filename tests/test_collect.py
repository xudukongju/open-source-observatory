import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('collect', pathlib.Path(__file__).resolve().parents[1] / 'scripts/collect.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)


class CollectorTests(unittest.TestCase):
    def test_failed_source_preserves_timestamp_and_value(self):
        before = {'observed_at': 'yesterday', 'value': {'stars': 7}}
        def fail(): raise RuntimeError('offline')
        result = c.source(before, fail, 'today')
        self.assertFalse(result['ok'])
        self.assertEqual(result['observed_at'], 'yesterday')
        self.assertEqual(result['value'], before['value'])
        self.assertEqual(result['checked_at'], 'today')

    def test_first_failure_is_not_zero(self):
        def fail(): raise RuntimeError('offline')
        self.assertIsNone(c.source({}, fail, 'today')['value'])

    def test_feedback_semantics(self):
        self.assertEqual(c.feedback_state('visitor', [], 'owner'), 'needs_reply')
        self.assertEqual(c.feedback_state('owner', [], 'owner'), 'watching')
        self.assertEqual(c.feedback_state('visitor', [{'author': 'owner', 'created_at': '2026-01-02'}], 'owner'), 'replied')
        comments = [{'author': 'owner', 'created_at': '2026-01-02'}, {'author': 'visitor', 'created_at': '2026-01-03'}]
        self.assertEqual(c.feedback_state('visitor', comments, 'owner'), 'needs_reply')
        self.assertEqual(c.feedback_state('visitor', [], 'owner', True), 'closed')
        self.assertEqual(c.feedback_state('visitor', [], 'owner', True, 'not_planned'), 'closed')
        self.assertEqual(c.feedback_state('visitor', [], 'owner', True, 'completed'), 'resolved')

    def test_pagination(self):
        with patch.object(c, 'api', side_effect=lambda path: list(range(100)) if 'page=1' in path.split('&') else [999]):
            self.assertEqual(len(c.pages('repos/a/b/issues?state=all')), 101)

    def test_private_repo_is_rejected_and_not_enumerated(self):
        calls = []
        def fake_api(path, query=None):
            calls.append(path)
            return {'private': True, 'stargazers_count': 1, 'forks_count': 0, 'subscribers_count': 0, 'pushed_at': '2026-11-12T00:00:00Z', 'archived': False}
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'projects': [{'id': 'secret', 'repo': 'xudukongju/secret', 'discussions': []}],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            with patch.object(c, 'api', side_effect=fake_api):
                failures = c.collect(root)
            snapshot = json.loads((root / 'data/snapshot.json').read_text())
        self.assertEqual(calls, ['graphql', 'repos/xudukongju/secret'])
        self.assertEqual(failures, 3)
        self.assertFalse(snapshot['projects'][0]['metrics']['ok'])
        self.assertFalse(snapshot['projects'][0]['releases']['ok'])
        self.assertFalse(snapshot['projects'][0]['issues']['ok'])

    def test_private_discussion_is_rejected(self):
        payload = {'data': {'repository': {'isPrivate': True, 'discussion': None}}}
        with patch.object(c, 'api', return_value=payload):
            with self.assertRaisesRegex(RuntimeError, '公开讨论'):
                c.discussion({'repo': 'someone/private', 'number': 1, 'channel': 'test'}, 'xudukongju')

    def test_graphql_repeated_cursor_fails_instead_of_looping(self):
        payload = {'data': {'repository': {'isPrivate': False, 'discussion': {
            'title': 'D', 'url': 'https://github.com/a/b/discussions/1',
            'createdAt': '2026-11-11T00:00:00Z', 'updatedAt': '2026-11-11T00:00:00Z',
            'upvoteCount': 1,
            'comments': {'nodes': [], 'pageInfo': {'hasNextPage': True, 'endCursor': 'same'}}
        }}}}
        with patch.object(c, 'api', return_value=payload):
            with self.assertRaisesRegex(RuntimeError, '游标'):
                c.discussion({'repo': 'a/b', 'number': 1, 'channel': 'test'}, 'xudukongju')

    def test_issues_maps_completed_to_resolved(self):
        issue_payload = [{
            'html_url': 'https://github.com/a/b/issues/1',
            'title': 'Done',
            'user': {'login': 'visitor'},
            'created_at': '2026-11-11T00:00:00Z',
            'updated_at': '2026-11-12T00:00:00Z',
            'state': 'closed',
            'state_reason': 'completed',
            'comments': 0,
            'number': 1,
        }]
        with patch.object(c, 'api', return_value=issue_payload):
            items = c.issues('a/b', 'xudukongju')
        self.assertEqual(items[0]['state'], 'resolved')

    def test_npm_and_distributions_collection_with_404_and_freeze(self):
        http_calls = []

        def fake_http(url, allow_404=False, timeout=15):
            http_calls.append(url)
            if 'downloads/point/last-week/ctx-surgeon,policywhy' in url:
                return {'ctx-surgeon': {'downloads': 495, 'start': '2026-12-01', 'end': '2026-12-07'}, 'policywhy': None}
            if 'downloads/point/last-month/ctx-surgeon,policywhy' in url:
                return {'ctx-surgeon': {'downloads': 600, 'start': '2026-11-08', 'end': '2026-12-07'}, 'policywhy': None}
            if 'registry.npmjs.org/ctx-surgeon/latest' in url:
                return {'version': '0.2.0'}
            if 'registry.npmjs.org/policywhy/latest' in url:
                return None if allow_404 else {}
            raise AssertionError('unexpected url ' + url)

        def fake_api(path, query=None):
            if path == 'graphql' and query and 'stargazerCount' in query:
                return {'data': {
                    'r0': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-09T00:00:00Z', 'stargazerCount': 2, 'forkCount': 1, 'watchers': {'totalCount': 0}},
                    'r1': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-09T00:00:00Z', 'stargazerCount': 3, 'forkCount': 0, 'watchers': {'totalCount': 1}},
                }}
            if path in ('repos/xudukongju/ctx', 'repos/xudukongju/pw'):
                raise AssertionError('per-repo REST metrics must not fire when GraphQL batch succeeds')
            if path == 'repos/o/r/pulls/10':
                return {'state': 'closed', 'merged': True, 'merged_at': '2026-12-09T01:00:00Z', 'title': 'Add ctx', 'comments': 2, 'review_comments': 1, 'updated_at': '2026-12-09T01:00:00Z', 'html_url': 'https://github.com/o/r/pull/10', 'base': {'repo': {'private': False}}}
            if path == 'repos/o/r/issues/12':
                return {'state': 'open', 'title': 'Submit', 'comments': 0, 'updated_at': '2026-12-09T02:00:00Z', 'html_url': 'https://github.com/o/r/issues/12'}
            if 'frozen' in path:
                raise AssertionError('frozen PR must not call API')
            return []

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'projects': [
                    {
                        'id': 'ctx', 'repo': 'xudukongju/ctx', 'discussions': [],
                        'packages': [{'ecosystem': 'npm', 'name': 'ctx-surgeon'}],
                        'distributions': [
                            {'kind': 'github_pr', 'repo': 'o/r', 'number': 10, 'label': 'r#10', 'url': 'https://github.com/o/r/pull/10'},
                            {'kind': 'github_pr', 'repo': 'o/frozen', 'number': 99, 'label': 'frozen#99', 'url': 'https://github.com/o/frozen/pull/99', 'freeze': True, 'state': 'closed', 'comments': 3, 'updated_at': '2026-12-05T00:00:00Z'},
                            {'kind': 'github_issue', 'repo': 'o/r', 'number': 12, 'label': 'r#12', 'url': 'https://github.com/o/r/issues/12'},
                            {'kind': 'directory', 'channel': 'Glama', 'label': 'Glama', 'status': 'listed', 'url': 'https://glama.ai/x'}
                        ]
                    },
                    {
                        'id': 'pw', 'repo': 'xudukongju/pw', 'discussions': [],
                        'packages': [{'ecosystem': 'npm', 'name': 'policywhy'}],
                        'distributions': []
                    }
                ],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            with patch.object(c, '_http_json', side_effect=fake_http), patch.object(c, 'api', side_effect=fake_api):
                failures = c.collect(root)
            snap = json.loads((root / 'data/snapshot.json').read_text())
        self.assertEqual(failures, 0)
        self.assertEqual(snap['projects'][0]['package_metrics'][0]['value']['downloads_7d'], 495)
        self.assertEqual(snap['projects'][0]['package_metrics'][0]['value']['latest_version'], '0.2.0')
        self.assertFalse(snap['projects'][1]['package_metrics'][0]['value']['published'])
        self.assertTrue(snap['projects'][1]['package_metrics'][0]['ok'])
        dists = snap['projects'][0]['distribution_status']
        self.assertEqual(dists[0]['value']['state'], 'merged')
        self.assertTrue(dists[1]['frozen'])
        self.assertEqual(dists[2]['value']['state'], 'open')
        self.assertTrue(dists[3]['static'])
        ctx_hist = [h for h in snap['history'] if h['project'] == 'ctx'][0]
        self.assertEqual(ctx_hist['npm_7d'], 495)
        self.assertEqual(ctx_hist['npm_30d'], 600)
        self.assertEqual(len([u for u in http_calls if 'api.npmjs.org' in u]), 2)

    def test_batch_distributions_graphql_collects_pr_and_issue_states(self):
        dist_queries = []

        def fake_api(path, query=None):
            if path == 'graphql' and query and 'stargazerCount' in query:
                return {'data': {
                    'r0': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-10T00:00:00Z', 'stargazerCount': 1, 'forkCount': 0, 'watchers': {'totalCount': 1}},
                }}
            if path == 'graphql' and query and 'pullRequest' in query:
                dist_queries.append(query)
                self.assertNotIn('frozen', query)
                return {'data': {
                    'd0': {'isPrivate': False, 'pullRequest': {'state': 'OPEN', 'merged': False, 'mergedAt': None, 'title': 'Open PR', 'url': 'https://github.com/o/a/pull/1', 'updatedAt': '2026-12-10T01:00:00Z', 'comments': {'totalCount': 2}, 'reviewThreads': {'nodes': [{'comments': {'totalCount': 1}}, {'comments': {'totalCount': 2}}]}}},
                    'd1': {'isPrivate': False, 'pullRequest': {'state': 'MERGED', 'merged': True, 'mergedAt': '2026-12-10T02:00:00Z', 'title': 'Merged PR', 'url': 'https://github.com/o/b/pull/2', 'updatedAt': '2026-12-10T02:00:00Z', 'comments': {'totalCount': 1}, 'reviewThreads': {'nodes': []}}},
                    'd2': {'isPrivate': False, 'pullRequest': {'state': 'CLOSED', 'merged': False, 'mergedAt': None, 'title': 'Closed PR', 'url': 'https://github.com/o/c/pull/3', 'updatedAt': '2026-12-10T03:00:00Z', 'comments': {'totalCount': 0}, 'reviewThreads': {'nodes': []}}},
                    'd3': {'isPrivate': False, 'issue': {'state': 'OPEN', 'title': 'Open Issue', 'url': 'https://github.com/o/d/issues/4', 'updatedAt': '2026-12-10T04:00:00Z', 'comments': {'totalCount': 4}}},
                    'd4': {'isPrivate': False, 'issue': {'state': 'CLOSED', 'title': 'Closed Issue', 'url': 'https://github.com/o/e/issues/5', 'updatedAt': '2026-12-10T05:00:00Z', 'comments': {'totalCount': 1}}},
                }}
            if '/pulls/' in path or path.endswith(('/issues/4', '/issues/5')):
                raise AssertionError('per-item REST distribution call must not fire: ' + path)
            return []

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'projects': [{
                    'id': 'ctx', 'repo': 'xudukongju/ctx', 'discussions': [],
                    'distributions': [
                        {'kind': 'github_pr', 'repo': 'o/a', 'number': 1, 'label': 'a#1', 'url': 'https://github.com/o/a/pull/1', 'note': 'waiting'},
                        {'kind': 'github_pr', 'repo': 'o/b', 'number': 2, 'label': 'b#2', 'url': 'https://github.com/o/b/pull/2'},
                        {'kind': 'github_pr', 'repo': 'o/c', 'number': 3, 'label': 'c#3', 'url': 'https://github.com/o/c/pull/3'},
                        {'kind': 'github_issue', 'repo': 'o/d', 'number': 4, 'label': 'd#4', 'url': 'https://github.com/o/d/issues/4', 'note': 'claim'},
                        {'kind': 'github_issue', 'repo': 'o/e', 'number': 5, 'label': 'e#5', 'url': 'https://github.com/o/e/issues/5'},
                        {'kind': 'github_pr', 'repo': 'o/frozen', 'number': 6, 'label': 'frozen#6', 'url': 'https://github.com/o/frozen/pull/6', 'freeze': True, 'state': 'closed', 'comments': 2, 'updated_at': '2026-12-01T00:00:00Z'},
                    ]
                }],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            with patch.object(c, 'api', side_effect=fake_api):
                failures = c.collect(root)
            snap = json.loads((root / 'data/snapshot.json').read_text())
        self.assertEqual(failures, 0)
        self.assertEqual(len(dist_queries), 1)
        dists = snap['projects'][0]['distribution_status']
        self.assertEqual(dists[0]['value'], {'state': 'open', 'title': 'Open PR', 'comments': 2, 'review_comments': 3, 'merged_at': None, 'updated_at': '2026-12-10T01:00:00Z', 'url': 'https://github.com/o/a/pull/1', 'note': 'waiting'})
        self.assertEqual(dists[1]['value']['state'], 'merged')
        self.assertEqual(dists[1]['value']['merged_at'], '2026-12-10T02:00:00Z')
        self.assertEqual(dists[2]['value']['state'], 'closed')
        self.assertEqual(dists[3]['value'], {'state': 'open', 'title': 'Open Issue', 'comments': 4, 'updated_at': '2026-12-10T04:00:00Z', 'url': 'https://github.com/o/d/issues/4', 'note': 'claim'})
        self.assertEqual(dists[4]['value']['state'], 'closed')
        self.assertTrue(dists[5]['frozen'])

    def test_batch_distributions_private_and_partial_missing_isolated(self):
        items = [
            {'kind': 'github_pr', 'repo': 'o/ok', 'number': 1, 'label': 'ok#1', 'url': 'https://github.com/o/ok/pull/1'},
            {'kind': 'github_pr', 'repo': 'o/priv', 'number': 2, 'label': 'priv#2', 'url': 'https://github.com/o/priv/pull/2'},
            {'kind': 'github_pr', 'repo': 'o/gone', 'number': 3, 'label': 'gone#3', 'url': 'https://github.com/o/gone/pull/3'},
            {'kind': 'github_issue', 'repo': 'o/missing', 'number': 4, 'label': 'missing#4', 'url': 'https://github.com/o/missing/issues/4'},
        ]
        gql_payload = {
            'data': {
                'd0': {'isPrivate': False, 'pullRequest': {'state': 'OPEN', 'merged': False, 'mergedAt': None, 'title': 'Healthy', 'url': 'https://github.com/o/ok/pull/1', 'updatedAt': '2026-12-10T00:00:00Z', 'comments': {'totalCount': 1}, 'reviewThreads': {'nodes': []}}},
                'd1': {'isPrivate': True, 'pullRequest': {'state': 'OPEN', 'merged': False, 'mergedAt': None, 'title': 'Secret', 'url': 'https://github.com/o/priv/pull/2', 'updatedAt': '2026-12-10T00:00:00Z', 'comments': {'totalCount': 0}, 'reviewThreads': {'nodes': []}}},
                'd2': None,
                'd3': {'isPrivate': False, 'issue': None},
            },
            'errors': [{'type': 'NOT_FOUND', 'path': ['d2'], 'message': 'Could not resolve to a Repository'}],
        }

        class FakeProc:
            def __init__(self, payload):
                self.returncode = 0
                self.stdout = json.dumps(payload)
                self.stderr = ''

        def fake_run(args, **kwargs):
            path = args[2]
            if path == 'graphql':
                q = args[4]
                if 'stargazerCount' in q:
                    return FakeProc({'data': {'r0': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-10T00:00:00Z', 'stargazerCount': 1, 'forkCount': 0, 'watchers': {'totalCount': 0}}}})
                return FakeProc(gql_payload)
            if '/pulls/' in path or path.endswith('/issues/4'):
                raise AssertionError('REST fallback must not fire on partial GraphQL failure: ' + path)
            return FakeProc([])

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'projects': [{'id': 'ctx', 'repo': 'xudukongju/ctx', 'discussions': [], 'distributions': items}],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            (root / 'data/snapshot.json').write_text(json.dumps({
                'schema': 1, 'generated_at': '2026-12-08T00:00:00Z', 'history': [], 'releases': [], 'followups': [],
                'projects': [{
                    'id': 'ctx',
                    'distribution_status': [
                        {'key': 'o/priv#2', 'ok': True, 'observed_at': '2026-12-08T00:00:00Z', 'value': {'state': 'open', 'title': 'Old Priv', 'comments': 0, 'review_comments': 0, 'merged_at': None, 'updated_at': '2026-12-08T00:00:00Z', 'url': 'https://github.com/o/priv/pull/2'}},
                        {'key': 'o/gone#3', 'ok': True, 'observed_at': '2026-12-07T00:00:00Z', 'value': {'state': 'open', 'title': 'Old Gone', 'comments': 5, 'review_comments': 1, 'merged_at': None, 'updated_at': '2026-12-07T00:00:00Z', 'url': 'https://github.com/o/gone/pull/3'}},
                        {'key': 'o/missing#4', 'ok': True, 'observed_at': '2026-12-06T00:00:00Z', 'value': {'state': 'open', 'title': 'Old Issue', 'comments': 2, 'updated_at': '2026-12-06T00:00:00Z', 'url': 'https://github.com/o/missing/issues/4'}},
                    ]
                }]
            }))
            with patch.object(c.subprocess, 'run', side_effect=fake_run):
                direct = c.fetch_batch_distributions(items)
                self.assertTrue(direct['o/ok#1']['ok'])
                self.assertFalse(direct['o/priv#2']['ok'])
                self.assertIn('Public repository required', str(direct['o/priv#2']['error']))
                self.assertFalse(direct['o/gone#3']['ok'])
                self.assertFalse(direct['o/missing#4']['ok'])
                failures = c.collect(root)
            snap = json.loads((root / 'data/snapshot.json').read_text())
        self.assertEqual(failures, 3)
        dists = snap['projects'][0]['distribution_status']
        self.assertTrue(dists[0]['ok'])
        self.assertEqual(dists[0]['value']['title'], 'Healthy')
        self.assertFalse(dists[1]['ok'])
        self.assertEqual(dists[1]['observed_at'], '2026-12-08T00:00:00Z')
        self.assertEqual(dists[1]['value']['title'], 'Old Priv')
        self.assertFalse(dists[2]['ok'])
        self.assertEqual(dists[2]['observed_at'], '2026-12-07T00:00:00Z')
        self.assertEqual(dists[2]['value']['comments'], 5)
        self.assertFalse(dists[3]['ok'])
        self.assertEqual(dists[3]['observed_at'], '2026-12-06T00:00:00Z')
        self.assertEqual(dists[3]['value']['title'], 'Old Issue')

    def test_batch_distributions_rate_limit_skips_rest_and_zero_items_skips_graphql(self):
        with patch.object(c, 'api', side_effect=AssertionError('must not call api for 0 live items')):
            self.assertEqual(c.fetch_batch_distributions([{'kind': 'github_pr', 'repo': 'o/f', 'number': 1, 'freeze': True}]), {})

        rest_calls = []

        def fake_api(path, query=None):
            if path == 'graphql' and query and 'stargazerCount' in query:
                return {'data': {'r0': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-10T00:00:00Z', 'stargazerCount': 1, 'forkCount': 0, 'watchers': {'totalCount': 0}}}}
            if path == 'graphql':
                return {'data': None, 'errors': [{'type': 'RATE_LIMITED', 'message': 'API rate limit exceeded'}]}
            if '/pulls/' in path or path.endswith('/issues/2'):
                rest_calls.append(path)
            return []

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'projects': [{'id': 'ctx', 'repo': 'xudukongju/ctx', 'discussions': [], 'distributions': [
                    {'kind': 'github_pr', 'repo': 'o/a', 'number': 1, 'label': 'a#1', 'url': 'https://github.com/o/a/pull/1'},
                    {'kind': 'github_issue', 'repo': 'o/b', 'number': 2, 'label': 'b#2', 'url': 'https://github.com/o/b/issues/2'},
                ]}],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            with patch.object(c, 'api', side_effect=fake_api):
                failures = c.collect(root)
            snap = json.loads((root / 'data/snapshot.json').read_text())
        self.assertEqual(rest_calls, [])
        self.assertEqual(failures, 2)
        for dist in snap['projects'][0]['distribution_status']:
            self.assertFalse(dist['ok'])
            self.assertIn('限流', dist['error'])

    def test_traffic_and_strategy_merged_or_gracefully_null(self):
        def fake_api(path, query=None):
            if path == 'graphql' and query and 'stargazerCount' in query:
                return {'data': {
                    'r0': {'isPrivate': False, 'isArchived': False, 'pushedAt': '2026-12-16T00:00:00Z', 'stargazerCount': 0, 'forkCount': 0, 'watchers': {'totalCount': 0}},
                }}
            return []

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'data').mkdir()
            strategy = {'updated_at': '2026-12-16', 'headline': 'GHALens sprint', 'north_star': '50 stars'}
            (root / 'data/registry.json').write_text(json.dumps({
                'schema': 1, 'account': 'xudukongju', 'timezone': 'Asia/Shanghai',
                'strategy': strategy,
                'projects': [{'id': 'ctx', 'repo': 'xudukongju/ctx', 'discussions': []}],
                'followups': []
            }))
            (root / 'data/releases.json').write_text(json.dumps({'entries': []}))
            with patch.object(c, 'api', side_effect=fake_api):
                failures = c.collect(root)
            snap_no_traffic = json.loads((root / 'data/snapshot.json').read_text())
            self.assertEqual(failures, 0)
            self.assertIsNone(snap_no_traffic['traffic_synced_at'])
            self.assertIsNone(snap_no_traffic['projects'][0]['traffic'])
            self.assertEqual(snap_no_traffic['strategy'], strategy)

            (root / 'data/traffic.json').write_text(json.dumps({
                'schema': 1,
                'synced_at': '2026-12-16T01:00:00Z',
                'repos': {
                    'xudukongju/ctx': {
                        'views_14d': 5,
                        'uniques_14d': 3,
                        'referrers_14d': [{'referrer': 'github.com', 'count': 2, 'uniques': 1}, {'referrer': 'hn.algolia.com', 'count': 3, 'uniques': 2}],
                        'external_referrers_14d': [{'referrer': 'hn.algolia.com', 'count': 3, 'uniques': 2}],
                    }
                }
            }))
            with patch.object(c, 'api', side_effect=fake_api):
                failures2 = c.collect(root)
            snap_with_traffic = json.loads((root / 'data/snapshot.json').read_text())
            self.assertEqual(failures2, 0)
            self.assertEqual(snap_with_traffic['traffic_synced_at'], '2026-12-16T01:00:00Z')
            self.assertEqual(snap_with_traffic['projects'][0]['traffic']['uniques_14d'], 3)
            self.assertEqual(snap_with_traffic['projects'][0]['traffic']['external_referrers_14d'], [{'referrer': 'hn.algolia.com', 'count': 3, 'uniques': 2}])


if __name__ == '__main__':
    unittest.main()
