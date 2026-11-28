#!/usr/bin/env bash
# DDarmius WebApp Starter (Termius v8.0.2 Universal Web Edition)
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "Starting DDarmius Server & Public Tunnel..."
systemctl --user daemon-reload
systemctl --user enable --now ddarmius-server
systemctl --user enable --now ddarmius-tunnel

sleep 2
LAN_IP=$(ip -4 addr show | grep -oP '(?<=inet\s)192\.168\.\d+\.\d+' | head -n 1)
TS_IP=$(ip -4 addr show tailscale0 2>/dev/null | grep -oP '(?<=inet\s)\d+\.\d+\.\d+\.\d+' | head -n 1)
CLOUDFLARE_URL=$(grep -oE "https://[a-zA-Z0-9-]+\.trycloudflare\.com" "$DIR/tunnel.log" 2>/dev/null | tail -n 1)

if [ -n "$CLOUDFLARE_URL" ]; then
    echo "$CLOUDFLARE_URL" > "$DIR/current_url.txt"
fi

echo "=================================================================="
echo "  [DDarmius WebApp Running - Termius v8.0.2 Universal SSH/SFTP]"
echo "  Local PC / Windows:      http://localhost:8090"
if [ -n "$LAN_IP" ]; then
echo "  Wi-Fi (iPad/iOS/Android): http://${LAN_IP}:8090"
fi
if [ -n "$TS_IP" ]; then
echo "  Tailscale Mesh:          http://${TS_IP}:8090"
fi
if [ -n "$CLOUDFLARE_URL" ]; then
echo "  Cloudflare HTTPS:        $CLOUDFLARE_URL"
fi
echo "=================================================================="
