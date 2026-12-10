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


if __name__ == '__main__':
    unittest.main()
