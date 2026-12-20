#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

[[ "$(git branch --show-current)" == main ]] || { echo 'Expected main branch' >&2; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo 'Tracked local changes; commit or stash them before deploying' >&2; exit 1; }
git pull --ff-only origin main

npm ci
npm run check
# 이 호스트의 mask.service 는 시스템 유닛(/etc/systemd/system + drop-in 에서
# User=mask). --user 가 아니라 시스템 레벨로 제어한다.
sudo systemctl restart mask.service
sudo systemctl is-active --quiet mask.service || { echo 'mask.service failed to start' >&2; exit 1; }

healthy=false
for ((attempt = 1; attempt <= 20; attempt++)); do
  if curl --fail --silent --show-error --max-time 2 http://127.0.0.1:8787/healthz >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 1
done
[[ "$healthy" == true ]] || { echo 'Mask health check failed' >&2; exit 1; }

node --env-file="$repo_dir/.env" scripts/smoke-mask-roundtrip.mjs
# 참고: smoke:openclaw-glm 은 배포 게이트에 넣지 않는다 — OpenClaw 의 z.ai 키
# (~/.openclaw/.env) 상태가 mask 배포 성패를 좌우하는 결합이 생기기 때문.
# 실제 연결 검증이 필요할 때 별도 실행: npm run smoke:openclaw-glm
printf 'Deployed mask %s\n' "$(git rev-parse --short HEAD)"
