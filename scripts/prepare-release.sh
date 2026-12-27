#!/usr/bin/env bash

set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(cd -- "$SCRIPT_DIR/.." && pwd -P)

output=
while (($#)); do
  case "$1" in
    --output) output=${2:?}; shift 2 ;;
    --help|-h)
      printf 'Usage: scripts/prepare-release.sh --output /absolute/new/directory\n'
      exit 0
      ;;
    *) printf 'prepare-release: unknown argument: %s\n' "$1" >&2; exit 1 ;;
  esac
done

[[ ${output:-} = /* ]] || { printf 'prepare-release: output must be absolute\n' >&2; exit 1; }
[[ ! -e $output ]] || { printf 'prepare-release: output already exists\n' >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || { printf 'prepare-release: pnpm is required\n' >&2; exit 1; }

cd "$REPO_ROOT"
pnpm install --frozen-lockfile
pnpm verify
mkdir -p "$output/apps"
pnpm --filter @codex-web/server --config.inject-workspace-packages=true deploy --prod "$output/apps/server"
SERVER_ROOT="$output/apps/server" node --input-type=module <<'JS'
import { createRequire } from 'node:module';
import path from 'node:path';

const root = process.env.SERVER_ROOT;
if (!root) throw new Error('SERVER_ROOT is required');
const require = createRequire(path.join(root, 'package.json'));
for (const dependency of [
  '@codex-web/contracts',
  '@fastify/cookie',
  '@huggingface/transformers',
  'argon2',
  'fastify',
  'web-push',
  'zod',
]) {
  require(dependency);
}
JS
mkdir -p "$output/models"
/usr/local/bin/node "$output/apps/server/dist/provision-transcription-model.js" \
  --cache "$output/models"
mkdir -p "$output/apps/web"
cp -a apps/web/dist "$output/apps/web/dist"
mkdir -p "$output/infra/systemd" "$output/scripts"
for unit in \
  codex-web-ui-resource-broker.socket \
  codex-web-ui-resource-broker@.service \
  codex-web-ui-project-path-broker.socket \
  codex-web-ui-project-path-broker@.service \
  codex-web-ui-codex-update-broker.socket \
  codex-web-ui-codex-update-broker@.service \
  codex-web-ui-codex-update.service \
  codex-web-ui-codex-discovery.service \
  codex-web-ui-workload.slice; do
  cp -a "infra/systemd/$unit" "$output/infra/systemd/$unit"
done
cp -a scripts/profile-preamble.py "$output/scripts/profile-preamble.py"
cp -a scripts/resource-broker.py "$output/scripts/resource-broker.py"
cp -a scripts/project-path-broker.py "$output/scripts/project-path-broker.py"
cp -a scripts/codex-update-broker.py "$output/scripts/codex-update-broker.py"
cp -a scripts/codex-update-worker.sh "$output/scripts/codex-update-worker.sh"
cp -a scripts/stage-codex-update.sh "$output/scripts/stage-codex-update.sh"

[[ -f $output/apps/server/dist/index.js ]]
[[ -f $output/models/codex-web-ui-transcription-manifest.json ]]
[[ -f $output/apps/web/dist/index.html ]]
[[ -f $output/infra/systemd/codex-web-ui-workload.slice ]]
[[ -x $output/scripts/resource-broker.py ]]
[[ -x $output/scripts/project-path-broker.py ]]
[[ -x $output/scripts/codex-update-broker.py ]]
[[ -x $output/scripts/codex-update-worker.sh ]]
[[ -x $output/scripts/stage-codex-update.sh ]]
printf 'Prepared verified release: %s\n' "$output"
