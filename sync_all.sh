#!/usr/bin/env bash
# DDarmius 통합 동기화 스크립트 (QNAP rsync + GitHub push + 퍼블릭 웹서버 연결 확인)
set -euo pipefail

DIR="/home/dubun/ddarmius-webapp"
NAS_USER="${1:-bilief}"
NAS_HOST="${2:-192.168.0.23}"
COMMIT_MSG="${3:-Sync DDarmius from local machine}"

cd "$DIR"

echo "=== [1/3] QNAP NAS (${NAS_USER}@${NAS_HOST}) 동기화 ==="
if command -v rsync >/dev/null 2>&1 && ssh "${NAS_USER}@${NAS_HOST}" "command -v rsync >/dev/null 2>&1"; then
    rsync -avz --exclude '.git' --exclude '__pycache__' --exclude 'data' --exclude 'tunnel.log' \
        "$DIR/" "${NAS_USER}@${NAS_HOST}:/share/Container/ddarmius-webapp/"
else
    "$DIR/deploy_qnap.sh" "$NAS_USER" "$NAS_HOST"
fi

echo "=== [2/3] GitHub (origin/main) 커밋 및 푸시 ==="
git add .
if ! git diff --cached --quiet; then
    git commit -m "$COMMIT_MSG"
    git push origin main
else
    echo "변경된 Git 파일이 없어 푸시를 건너뜁니다. (최신 상태)"
fi

echo "=== [3/3] 로컬 및 퍼블릭 HTTPS 웹서버 연결 점검 ==="
"$DIR/start.sh"
