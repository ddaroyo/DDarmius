#!/usr/bin/env bash
# DDarmius -> QNAP NAS (192.168.0.23) 원클릭 동기화(rsync/zip) 및 컨테이너 실행 스크립트
set -euo pipefail

NAS_USER="${1:-bilief}"
NAS_HOST="${2:-192.168.0.23}"
ZIP_PATH="/home/dubun/ddarmius-webapp-nas.zip"

echo "=== [1/3] 로컬 배포 패키지 최신화 ==="
cd /home/dubun
rm -f "$ZIP_PATH"
zip -rq "$ZIP_PATH" ddarmius-webapp -x "ddarmius-webapp/data/*" "ddarmius-webapp/.git/*" "ddarmius-webapp/__pycache__/*" "ddarmius-webapp/tunnel.log"

echo "=== [2/3] QNAP NAS (${NAS_USER}@${NAS_HOST}:/share/Container/ddarmius-webapp) 데이터 동기화 ==="
ssh "${NAS_USER}@${NAS_HOST}" "mkdir -p /share/Container/ddarmius-webapp/data"
if command -v rsync >/dev/null 2>&1 && ssh "${NAS_USER}@${NAS_HOST}" "command -v rsync >/dev/null 2>&1"; then
    rsync -avz --exclude '.git' --exclude '__pycache__' --exclude 'data' --exclude 'tunnel.log' /home/dubun/ddarmius-webapp/ "${NAS_USER}@${NAS_HOST}:/share/Container/ddarmius-webapp/"
else
    scp "$ZIP_PATH" "${NAS_USER}@${NAS_HOST}:/share/Container/ddarmius-webapp-nas.zip"
    ssh "${NAS_USER}@${NAS_HOST}" '
        cd /share/Container
        rm -rf ddarmius-webapp-tmp && mkdir -p ddarmius-webapp-tmp
        unzip -q -o ddarmius-webapp-nas.zip -d ddarmius-webapp-tmp
        cp -rf ddarmius-webapp-tmp/ddarmius-webapp/* ddarmius-webapp/
        rm -rf ddarmius-webapp-tmp
    '
fi

echo "=== [3/3] QNAP NAS Docker 컨테이너(포트 8090) 이미지 빌드 및 기동 ==="
ssh "${NAS_USER}@${NAS_HOST}" '
    set -e
    export PATH="/share/CACHEDEV1_DATA/.qpkg/container-station/bin:/usr/local/bin:$PATH"
    export DOCKER_CONFIG="/tmp/.docker_ddarmius"
    mkdir -p "$DOCKER_CONFIG" /share/Container/ddarmius-webapp/data
    cd /share/Container/ddarmius-webapp
    docker build -t ddarmius-webapp:latest .
    docker rm -f ddarmius-webapp >/dev/null 2>&1 || true
    docker run -d \
        --name ddarmius-webapp \
        --restart unless-stopped \
        -p 8090:8090 \
        -e PORT=8090 \
        -w /app \
        -v /share/Container/ddarmius-webapp:/app \
        ddarmius-webapp:latest
    echo "✅ QNAP NAS DDarmius 동기화 및 컨테이너 기동 완료!"
'

echo ""
echo "=========================================================="
echo "  QNAP NAS DDarmius 접속 주소:"
echo "  - 내부망 (iPadOS / iOS / Android / Windows): http://${NAS_HOST}:8090"
echo "  - Tailscale NAS 외부 접속:                   http://100.113.126.77:8090"
echo "=========================================================="
