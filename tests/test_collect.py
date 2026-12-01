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
        self.assertEqual(calls, ['repos/xudukongju/secret'])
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


if __name__ == '__main__':
    unittest.main()
