#!/usr/bin/env python3
"""Fixed-scope collector secret check/cleanup; credentials and binding names are never printed."""
import json
import os
import pathlib
import re
import shutil
import ssl
import subprocess
import sys
import urllib.parse
import urllib.request

API_ROOT = 'https://api.cloudflare.com/client/v4'
DEFAULT_WORKER = 'xiaosong-observatory-collector'


def resolve_wrangler():
    explicit = os.environ.get('WRANGLER_BIN')
    if explicit:
        return explicit
    sibling = pathlib.Path(__file__).resolve().parents[3] / '简历/job-workbench/node_modules/.bin/wrangler'
    if sibling.is_file():
        return str(sibling)
    return shutil.which('wrangler') or 'wrangler'


def api_call(url, token, context, method='GET'):
    req = urllib.request.Request(url, method=method, headers={'Authorization': 'Bearer ' + token})
    with urllib.request.urlopen(req, context=context, timeout=30) as response:
        result = json.load(response)
    if not result.get('success'):
        raise RuntimeError('api_failed')
    return result.get('result')


def resolve_account_id(token, context):
    account_id = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '').strip()
    if not account_id:
        accounts = api_call(API_ROOT + '/accounts?per_page=10', token, context) or []
        if len(accounts) != 1:
            raise RuntimeError('missing_or_ambiguous_account_id')
        account_id = accounts[0].get('id', '')
    if not re.fullmatch(r'[0-9a-f]{32}', account_id):
        raise RuntimeError('invalid_account_id')
    return account_id


def main():
    worker_name = os.environ.get('OBSERVATORY_WORKER_NAME', DEFAULT_WORKER).strip()
    if not re.fullmatch(r'[a-z0-9-]+', worker_name):
        raise RuntimeError('invalid_worker_name')
    r = subprocess.run(
        [resolve_wrangler(), 'auth', 'token', '--json'],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60,
    )
    if r.returncode:
        raise RuntimeError('official_auth_failed')
    auth = json.loads(r.stdout[r.stdout.index('{'):])
    token = auth['token']
    cafile = '/etc/ssl/cert.pem' if pathlib.Path('/etc/ssl/cert.pem').is_file() else None
    context = ssl.create_default_context(cafile=cafile)
    account_id = resolve_account_id(token, context)
    base = f'{API_ROOT}/accounts/{account_id}/workers/scripts/{worker_name}'
    bindings = api_call(base + '/secrets', token, context)
    bad = [b['name'] for b in bindings if b['name'].startswith(('github_pat_', 'ghp_'))]
    remove = '--remove-misnamed' in sys.argv
    if remove:
        for name in bad:
            api_call(base + '/secrets/' + urllib.parse.quote(name, safe=''), token, context, method='DELETE')
        bindings = api_call(base + '/secrets', token, context)
    print(json.dumps({
        'expected_secret_present': any(b['name'] == 'GITHUB_READ_TOKEN' for b in bindings),
        'misnamed_secret_count': sum(b['name'].startswith(('github_pat_', 'ghp_')) for b in bindings),
        'removed_count': len(bad) if remove else 0,
    }))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Collector management failed: ' + type(error).__name__)
        sys.exit(1)
