#!/usr/bin/env bash
# DDarmius WebApp Stopper
systemctl --user stop ddarmius-tunnel ddarmius-server 2>/dev/null || true
echo "DDarmius Server & Tunnel stopped."
