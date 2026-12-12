"""Pier adapter for approved fixed-model official benchmark trials."""
import asyncio
import json
import os
from pathlib import Path
import re
import tempfile
import time
from urllib.parse import urlsplit
import uuid

from pier.agents.base import BaseAgent
from pier.agents.network import allowlist_from_urls


class NeutrinoAgent(BaseAgent):
    def __init__(self, *args, agent_mode='standard', token_cap=2_000_000, output_ceiling=32_768,
                 review_reserve_tokens=0, dry_run=False, probe=False, bundle_dir=None, source_home=None,
                 git_delivery_base=None, production_planner=False, standard_effort='max', **kwargs):
        super().__init__(*args, **kwargs)
        if agent_mode not in ('standard', 'fast_dag', 'dsh_minimal'):
            raise ValueError('Unsupported benchmark mode')
        if isinstance(token_cap, str) and token_cap.isdecimal():
            token_cap = int(token_cap)
        if type(token_cap) is not int or not 0 < token_cap < 2 ** 53:
            raise ValueError('Trial token cap must be a positive safe integer')
        if type(output_ceiling) is not int or not 0 < output_ceiling < 2 ** 53:
            raise ValueError('Trial output ceiling must be a positive safe integer')
        if type(review_reserve_tokens) is not int or not 0 <= review_reserve_tokens < token_cap:
            raise ValueError('Review reserve must fit inside the trial token cap')
        self.agent_mode = agent_mode
        if type(production_planner) is not bool or (production_planner and agent_mode != 'standard'):
            raise ValueError('Only Standard supports the production planner policy')
        if standard_effort not in ('max', 'high') or (standard_effort == 'high' and not production_planner):
            raise ValueError('High is available only with the Standard production planner policy')
        self.production_planner = production_planner
        self.model_effort = standard_effort
        self.token_cap = token_cap
        self.output_ceiling = output_ceiling
        self.dry_run = bool(dry_run)
        self.probe = bool(probe)
        if git_delivery_base is not None and (not isinstance(git_delivery_base, str) or not re.fullmatch('[0-9a-f]{40}', git_delivery_base)):
            raise ValueError('Invalid Git delivery base')
        self.git_delivery_base = git_delivery_base
        if self.dry_run and self.probe:
            raise ValueError('Dry-run cannot include a provider probe')
        self.bundle_dir = Path(bundle_dir or os.environ['NEUTRINO_OFFICIAL_BUNDLE_DIR'])
        source = Path(source_home or '/mnt/c/Users/GuoqiFish') / '.neutrino'
        config = json.loads((source / 'config.json').read_text())
        catalogue = json.loads((source / 'model.json').read_text())
        provider = next(p for p in catalogue['providers'] if p['name'] == config['selected_provider'])
        model = next(m for m in provider['models'] if m['name'] == config['selected_model'])
        if (provider['name'], model['name'], config['selected_intensity']) != ('DeepSeek', 'deepseek-flash', 'Max'):
            raise ValueError('Fixed model/Max configuration changed')
        self.source_model = model
        self.runtime_input = {'provider': provider['name'], 'model': model, 'intensity': standard_effort.capitalize(),
                              'context_window': 1_000_000,
                              'model_context_windows': config.get('model_context_windows', {}),
                              'agent_mode': self.agent_mode, 'token_cap': self.token_cap,
                              'output_ceiling': self.output_ceiling, 'review_reserve_tokens': review_reserve_tokens,
                              'production_planner': self.production_planner}

    @staticmethod
    def name():
        return 'neutrino-harness-comparison'

    def version(self):
        return '0.7.0-explicit-api-max'

    def network_allowlist(self):
        return allowlist_from_urls([self.source_model['url']])

    async def checked(self, environment, command, **kwargs):
        result = await environment.exec(command, **kwargs)
        if result.return_code:
            raise RuntimeError(f'Infrastructure command failed ({result.return_code}): {result.stdout} {result.stderr}')
        return result

    async def upload_json(self, environment, value, destination):
        with tempfile.TemporaryDirectory(prefix='official-private-input-') as folder:
            source = Path(folder) / 'input.json'; source.write_text(json.dumps(value)); source.chmod(0o600)
            await environment.upload_file(source, destination)

    async def prepare_git_delivery(self, environment):
        base = self.git_delivery_base
        result = await self.checked(environment, f'''set -eu
test "$(git rev-parse --verify HEAD)" = {base}
if ! git show-ref --verify --quiet refs/heads/main; then
    git branch main {base}
fi
test "$(git rev-parse --verify refs/heads/main)" = {base}
git switch --quiet main
if ! git var GIT_AUTHOR_IDENT >/dev/null 2>&1 || ! git var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
    git config --local user.name 'Benchmark Agent'
    git config --local user.email 'benchmark-agent@users.noreply.local'
fi
git var GIT_AUTHOR_IDENT >/dev/null
git var GIT_COMMITTER_IDENT >/dev/null
exclude=$(git rev-parse --git-path info/exclude)
if ! grep -Fxq -- '.neutrino-check-*/' "$exclude" 2>/dev/null; then
    printf '\\n.neutrino-check-*/\\n' >> "$exclude"
fi
git for-each-ref --format='%(refname:lstrip=2)' refs/heads''', cwd='/app')
        self.starting_branches = result.stdout.splitlines()

    async def record_git_delivery(self, environment):
        base = self.git_delivery_base
        result = await self.checked(environment, f'''set -euo pipefail
export LC_ALL=C
head=$(git rev-parse --verify HEAD)
main=$(git rev-parse --verify refs/heads/main 2>/dev/null || :)
branch=$(git symbolic-ref --quiet --short HEAD || :)
origin=''
checkout_from_main=no
if test -n "$branch"; then
    origin=$(git reflog show --format='%H%x09%gs' "refs/heads/$branch" | tail -n 1)
    if git reflog show --format='%H%x09%gs' HEAD | grep -Fx -- "$(printf '%s\\tcheckout: moving from main to %s' {base} "$branch")" >/dev/null; then
        checkout_from_main=yes
    fi
fi
descends_from_base=no
if git merge-base --is-ancestor {base} "$head"; then descends_from_base=yes; fi
patch_hash=$(git diff --binary {base} "$head" | sha256sum)
printf '%s\\n' "$head" "$main" "$branch" "$origin" "$checkout_from_main" "$descends_from_base" "${{patch_hash%% *}}"
git status --porcelain=v1 --untracked-files=normal''', cwd='/app')
        head, main, branch, origin, checkout, descends, patch_hash, *changes = result.stdout.splitlines()
        origin_commit, _, origin_action = origin.partition('\t')
        evidence = {'base': base, 'head': head, 'main': main, 'branch': branch,
                    'origin_commit': origin_commit, 'origin_action': origin_action,
                    'checkout_from_main': checkout == 'yes', 'descends_from_base': descends == 'yes',
                    'patch_sha256': patch_hash, 'worktree_changes': changes,
                    'starting_branches': self.starting_branches}
        if not self.dry_run and any(not change.startswith('?? ') for change in changes):
            evidence['uncommitted_worktree'] = await self.record_uncommitted_worktree(environment, head)
        (self.logs_dir / 'git-delivery.json').write_text(json.dumps(evidence, indent=2) + '\n')

    async def record_uncommitted_worktree(self, environment, head):
        # The verifier still collects only model.patch from the actual committed HEAD.
        # This read-only Git snapshot explains dirty partial runs after the container is gone.
        record = {'relative_to': head, 'status': 'unavailable'}
        try:
            result = await self.checked(environment, '''set -euo pipefail
snapshot=$(mktemp /logs/agent/.uncommitted-worktree.XXXXXX)
trap 'rm -f -- "$snapshot"' EXIT
git diff --no-ext-diff --no-textconv --binary HEAD -- > "$snapshot"
test -s "$snapshot" || exit 0
bytes=$(wc -c < "$snapshot")
checksum=$(sha256sum -- "$snapshot")
mv -T -- "$snapshot" /logs/agent/uncommitted-worktree.patch
printf '%s %s\\n' "$bytes" "${checksum%% *}"''', cwd='/app')
            size, checksum = result.stdout.split()
            record.update(status='captured', patch_bytes=int(size), patch_sha256=checksum)
        except Exception:
            # A diagnostic capture failure must not change the trial's official result.
            pass
        return record

    async def setup(self, environment):
        await self.checked(environment, 'mkdir -p /opt/neutrino /logs/agent', user='root')
        for source, destination in [('runtime.tar.gz', '/opt/neutrino/runtime.tar.gz'),
                                    ('node-runtime.tar.gz', '/opt/neutrino/node.tar.gz')]:
            await environment.upload_file(self.bundle_dir / source, destination)
        await self.checked(environment, 'tar xzf /opt/neutrino/runtime.tar.gz -C /opt/neutrino && tar xzf /opt/neutrino/node.tar.gz -C /opt/neutrino',
                           user='root', timeout_sec=120)
        if self.agent_mode == 'dsh_minimal':
            for source, destination in [('python-runtime.tar.gz', '/opt/neutrino/python.tar.gz'),
                                        ('dsh-dist.tar.gz', '/opt/neutrino/dsh-dist.tar.gz')]:
                await environment.upload_file(self.bundle_dir / source, destination)
            await self.checked(environment, 'mkdir -p /opt/dsh-dist && tar xzf /opt/neutrino/python.tar.gz -C /opt/neutrino && tar xzf /opt/neutrino/dsh-dist.tar.gz -C /opt/dsh-dist',
                               user='root', timeout_sec=180)
        if self.git_delivery_base:
            await self.prepare_git_delivery(environment)

    async def run(self, instruction, environment, context):
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        timeout = int(os.environ.get('NEUTRINO_OFFICIAL_TIMEOUT_MS', '28800000'))
        node = '/opt/neutrino/node-v18.19.1-linux-x64/bin/node'
        local_key = 'trial-local-' + uuid.uuid4().hex
        gateway_secret = {'upstream': self.source_model['url'], 'apiKey': self.source_model['api_key'],
                          'clientKey': local_key, 'model': self.source_model['name'], 'tokenCap': self.token_cap,
                          'productionPlanner': self.production_planner, 'modelEffort': self.model_effort,
                          'maxOutputTokens': self.output_ceiling,
                          'ledgerFile': '/logs/agent/provider-usage.json', 'readyFile': '/logs/agent/gateway-ready.json'}
        if self.dry_run:
            gateway_secret.update(apiKey=local_key, requestCap=0)
        await self.upload_json(environment, gateway_secret, '/opt/neutrino/gateway-secret.json')
        await self.checked(environment,
            f'{node} /opt/neutrino/scripts/benchmark-token-gateway.mjs --secret /opt/neutrino/gateway-secret.json > /logs/agent/gateway.log 2>&1 < /dev/null &',
            env=environment.agent_process_env({}), user='root')
        ready = None
        for _ in range(100):
            result = await environment.exec('cat /logs/agent/gateway-ready.json', user='root')
            if result.return_code == 0:
                ready = json.loads(result.stdout); break
            await asyncio.sleep(0.1)
        if not ready:
            raise RuntimeError('Billing gateway did not start; no model dispatch authorized')
        # The sidecar has read its key into memory; task tools never need the upstream credential file.
        await self.checked(environment, 'rm -f /opt/neutrino/gateway-secret.json', user='root')
        upstream_url = urlsplit(self.source_model['url'])
        json_output = self.source_model.get('supports_json_output',
            upstream_url.scheme == 'https' and upstream_url.hostname == 'api.deepseek.com')
        inputs = {**self.runtime_input, 'timeout_ms': timeout, 'gateway_url': ready['url'],
                  'model': {**self.source_model, 'url': ready['url'] + '/v1', 'api_key': local_key,
                            'supports_json_output': json_output}}
        await self.upload_json(environment, inputs, '/opt/neutrino/runtime-input.json')
        with tempfile.TemporaryDirectory(prefix='official-prompt-') as folder:
            prompt = Path(folder) / 'instruction.txt'
            prompt.write_text('Reply exactly OK to confirm the configured model is reachable.' if self.probe else instruction)
            await environment.upload_file(prompt, '/opt/neutrino/instruction.txt')
        command = ('/opt/neutrino/python/bin/python3 /opt/neutrino/scripts/benchmark-dsh-run.py'
                   if self.agent_mode == 'dsh_minimal' else f'{node} /opt/neutrino/scripts/benchmark-official-run.mjs')
        if self.dry_run:
            command += ' --dry-run'
        started = time.perf_counter()
        environment_vars = {name: '' for name in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']}
        environment_vars.update({'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'})
        try:
            if self.probe:
                await self.checked(environment, f'{node} /opt/neutrino/scripts/benchmark-api-probe.mjs', env=environment_vars, timeout_sec=200)
            result = await environment.exec(command, env=environment_vars, timeout_sec=timeout // 1000)
            (self.logs_dir / 'runner-stdout.txt').write_text(result.stdout or '')
            (self.logs_dir / 'runner-stderr.txt').write_text(result.stderr or '')
            if result.return_code:
                raise RuntimeError(f'Runner exited {result.return_code}; see runner-stderr.txt')
        finally:
            await environment.exec(f'{node} -e "process.kill({int(ready["pid"])}, \'SIGTERM\')"', user='root')
            for _ in range(600):
                result = await environment.exec('cat /logs/agent/provider-usage.json', user='root')
                if result.return_code == 0:
                    usage = json.loads(result.stdout)
                    if usage.get('finished_at') and usage['held_tokens'] == 0:
                        break
                await asyncio.sleep(0.5)
            else:
                raise RuntimeError('Provider usage has not drained; keep its full reservation')
            context.n_input_tokens = usage['input_tokens']
            context.n_output_tokens = usage['output_tokens']
            context.n_cache_tokens = usage['cached_input_tokens']
            context.n_agent_steps = len(usage['attempts'])
            context.metadata = {'agent_mode': self.agent_mode, 'trial_cap': self.token_cap,
                                'output_ceiling': self.output_ceiling,
                                'protected_tokens': usage['spent_protected'], 'usage_complete': usage['unknown_requests'] == 0,
                                'preflight': self.dry_run, 'probe': self.probe,
                                'agent_wall_ms_including_gateway_drain': (time.perf_counter() - started) * 1000}
            (self.logs_dir / 'comparison-metadata.json').write_text(json.dumps(context.metadata, indent=2) + '\n')
            await environment.exec('rm -f /opt/neutrino/gateway-secret.json /opt/neutrino/runtime-input.json', user='root')
            if self.dry_run and (usage['attempts'] or usage['rejected_before_dispatch']):
                raise RuntimeError('Dry-run attempted to dispatch a provider request')
            if self.git_delivery_base:
                await self.record_git_delivery(environment)
