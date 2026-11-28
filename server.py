#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DDarmius WebApp Server (Port 8090)
Redesigned from Termius v8.0.2 (com.server.auditor.ssh.client) XAPK architecture.
Cross-platform SSH / Telnet / Local Shell / SFTP / Port-Forwarding / Vault Web Gateway
optimized for iPadOS, iOS, Android, and Windows WebApps (PWA).

Zero external Python dependencies (100% Python 3 standard library + POSIX pty + OpenSSH).
"""

import base64
import collections
import errno
import fcntl
import hashlib
import html
import io
import json
import mimetypes
import os
import pty
import re
import select
import shlex
import shutil
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unicodedata
import urllib.parse
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8090"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
DATA_DIR = os.path.join(BASE_DIR, "data")
KEYS_DIR = os.path.join(DATA_DIR, "keys")
KNOWN_HOSTS_FILE = os.path.join(DATA_DIR, "known_hosts")
DB_PATH = os.path.join(DATA_DIR, "ddarmius.db")

os.makedirs(PUBLIC_DIR, exist_ok=True)
os.makedirs(KEYS_DIR, exist_ok=True)
os.chmod(KEYS_DIR, 0o700)
if not os.path.exists(KNOWN_HOSTS_FILE):
    with open(KNOWN_HOSTS_FILE, "a", encoding="utf-8"):
        pass

WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

mimetypes.add_type("font/ttf", ".ttf")
mimetypes.add_type("font/otf", ".otf")
mimetypes.add_type("application/manifest+json", ".webmanifest")


def nfc(val):
    if not val:
        return ""
    if not isinstance(val, str):
        val = str(val)
    return unicodedata.normalize("NFC", val).strip()


def now_ts():
    return int(time.time())


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def get_tailscale_peers():
    peers = []
    try:
        res = subprocess.run(
            ["tailscale", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if res.returncode == 0 and res.stdout:
            data = json.loads(res.stdout)
            self_node = data.get("Self") or {}
            if self_node.get("TailscaleIPs"):
                peers.append(
                    {
                        "hostname": (self_node.get("HostName") or "localhost").strip(),
                        "ip": self_node["TailscaleIPs"][0],
                        "os": self_node.get("OS") or "linux",
                        "online": True,
                        "is_self": True,
                    }
                )
            for _, p in (data.get("Peer") or {}).items():
                ips = p.get("TailscaleIPs") or []
                if not ips:
                    continue
                peers.append(
                    {
                        "hostname": (p.get("HostName") or ips[0]).strip(),
                        "ip": ips[0],
                        "os": p.get("OS") or "linux",
                        "online": bool(p.get("Online")),
                        "is_self": False,
                    }
                )
    except Exception:
        pass
    return peers


# ---------------------------------------------------------------------------
# SQLite Vault Database (Termius Vault Schema Equivalent)
# ---------------------------------------------------------------------------
DB_LOCK = threading.Lock()


def get_db():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with DB_LOCK:
        conn = get_db()
        cur = conn.cursor()
        cur.executescript(
            """
            CREATE TABLE IF NOT EXISTS hosts (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                hostname TEXT NOT NULL,
                port INTEGER DEFAULT 22,
                protocol TEXT DEFAULT 'ssh',
                username TEXT DEFAULT '',
                password TEXT DEFAULT '',
                key_id TEXT DEFAULT '',
                group_name TEXT DEFAULT 'Servers',
                tags TEXT DEFAULT '',
                os_icon TEXT DEFAULT 'linux',
                theme TEXT DEFAULT '',
                startup_snippet_id TEXT DEFAULT '',
                jump_host_id TEXT DEFAULT '',
                keepalive INTEGER DEFAULT 30,
                sort_order INTEGER DEFAULT 0,
                last_connected INTEGER DEFAULT 0,
                created_at INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS keys (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                key_type TEXT DEFAULT 'ed25519',
                public_key TEXT DEFAULT '',
                private_key_path TEXT DEFAULT '',
                passphrase TEXT DEFAULT '',
                fingerprint TEXT DEFAULT '',
                created_at INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS snippets (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                category TEXT DEFAULT 'General',
                script TEXT NOT NULL,
                auto_enter INTEGER DEFAULT 1,
                created_at INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS port_forwards (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                pf_type TEXT DEFAULT 'local',
                host_id TEXT NOT NULL,
                bind_address TEXT DEFAULT '127.0.0.1',
                bind_port INTEGER NOT NULL,
                dest_host TEXT DEFAULT '127.0.0.1',
                dest_port INTEGER DEFAULT 80,
                created_at INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS settings (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL
            );
            """
        )

        # Seed default system SSH key if ~/.ssh/id_ed25519 or ~/.ssh/id_rsa exists and keys table empty
        cur.execute("SELECT COUNT(*) AS cnt FROM keys")
        if cur.fetchone()["cnt"] == 0:
            home_ssh = os.path.expanduser("~/.ssh")
            for kname, ktype in [("id_ed25519", "ed25519"), ("id_rsa", "rsa")]:
                priv = os.path.join(home_ssh, kname)
                pub = priv + ".pub"
                if os.path.isfile(priv):
                    kid = "sys-" + kname.replace("_", "-")
                    dest_priv = os.path.join(KEYS_DIR, kid)
                    shutil.copy2(priv, dest_priv)
                    os.chmod(dest_priv, 0o600)
                    pub_txt = ""
                    if os.path.isfile(pub):
                        with open(pub, "r", encoding="utf-8", errors="replace") as pf:
                            pub_txt = pf.read().strip()
                    fp = compute_key_fingerprint(dest_priv)
                    cur.execute(
                        """INSERT INTO keys (id, label, key_type, public_key, private_key_path, passphrase, fingerprint, created_at)
                           VALUES (?, ?, ?, ?, ?, '', ?, ?)""",
                        (kid, f"System Default ({kname})", ktype, pub_txt, dest_priv, fp, now_ts()),
                    )

        # Seed default hosts (Local Terminal + QNAP NAS + Local SSH + Tailscale Linux/macOS/Windows)
        cur.execute("SELECT COUNT(*) AS cnt FROM hosts")
        if cur.fetchone()["cnt"] == 0:
            cur.execute("SELECT id FROM keys LIMIT 1")
            row_key = cur.fetchone()
            default_key_id = row_key["id"] if row_key else ""
            current_user = os.environ.get("USER") or "dubun"
            ts = now_ts()
            seed_hosts = [
                (
                    "local-shell",
                    "Local Terminal (Server Bash)",
                    "localhost",
                    0,
                    "local",
                    current_user,
                    "",
                    "",
                    "Local & Gateway",
                    "local,pty,bash",
                    "linux",
                    "Termius Dark",
                    ts,
                ),
                (
                    "host-local-ssh",
                    f"Cubi Linux Server ({get_lan_ip()})",
                    "127.0.0.1",
                    22,
                    "ssh",
                    current_user,
                    "",
                    default_key_id,
                    "Home Lab",
                    "ubuntu,gateway,ssh",
                    "ubuntu",
                    "Termius Dark",
                    ts,
                ),
                (
                    "host-qnap-nas",
                    "QNAP NAS (192.168.0.23)",
                    "192.168.0.23",
                    22,
                    "ssh",
                    "bilief",
                    "",
                    default_key_id,
                    "Home Lab",
                    "nas,qnap,docker",
                    "nas",
                    "Tokyo Night",
                    ts,
                ),
            ]
            # Also import Tailscale Linux/macOS peers automatically
            for peer in get_tailscale_peers():
                if peer.get("is_self"):
                    continue
                pos = (peer.get("os") or "").lower()
                if pos in ("ios", "android"):
                    continue
                hid = "ts-" + re.sub(r"[^a-zA-Z0-9_-]", "-", peer["hostname"].lower())
                os_icon = "apple" if "mac" in pos else ("windows" if "win" in pos else "linux")
                uname = "bilief" if "qnap" in peer["hostname"].lower() else current_user
                seed_hosts.append(
                    (
                        hid,
                        f"{peer['hostname']} (Tailscale)",
                        peer["ip"],
                        22,
                        "ssh",
                        uname,
                        "",
                        default_key_id,
                        "Tailscale Mesh",
                        f"tailscale,{pos}",
                        os_icon,
                        "Catppuccin Mocha",
                        ts,
                    )
                )

            for h in seed_hosts:
                cur.execute(
                    """INSERT OR IGNORE INTO hosts
                       (id, label, hostname, port, protocol, username, password, key_id, group_name, tags, os_icon, theme, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    h,
                )

        # Seed useful Termius Snippets
        cur.execute("SELECT COUNT(*) AS cnt FROM snippets")
        if cur.fetchone()["cnt"] == 0:
            ts = now_ts()
            default_snippets = [
                ("snip-sysinfo", "System Overview", "Monitoring", "uname -a && uptime && free -h && df -hT /", 1, ts),
                ("snip-docker-ps", "Docker Containers Status", "Docker", "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'", 1, ts),
                ("snip-ports", "Listening TCP/UDP Ports", "Networking", "ss -tulpn || netstat -tulpn", 1, ts),
                ("snip-top-mem", "Top 15 Memory Processes", "Monitoring", "ps aux --sort=-%mem | head -n 16", 1, ts),
                ("snip-tailscale", "Tailscale Mesh Status", "Networking", "tailscale status", 1, ts),
                ("snip-disk-usage", "Folder Size Breakdown", "Storage", "du -xhd1 . 2>/dev/null | sort -hr | head -n 20", 1, ts),
                ("snip-journal-err", "Recent System Errors", "Logs", "journalctl -p 3 -xb --no-pager | tail -n 40", 1, ts),
                ("snip-tmux-attach", "Tmux Attach or New", "Session", "tmux new-session -A -s main", 1, ts),
            ]
            cur.executemany(
                """INSERT INTO snippets (id, label, category, script, auto_enter, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                default_snippets,
            )

        conn.commit()
        conn.close()


def compute_key_fingerprint(key_path):
    try:
        res = subprocess.run(
            ["ssh-keygen", "-lf", key_path],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if res.returncode == 0 and res.stdout.strip():
            parts = res.stdout.strip().split()
            if len(parts) >= 2:
                return parts[1]
            return res.stdout.strip()
    except Exception:
        pass
    return ""


# ---------------------------------------------------------------------------
# SSH Askpass Helper (Zero-dependency Password / Passphrase feeder for OpenSSH)
# ---------------------------------------------------------------------------
def create_askpass_helper(secret_text):
    """Creates a temporary executable script + secret env file for SSH_ASKPASS."""
    fd_sec, sec_path = tempfile.mkstemp(prefix="ddarmius_sec_", dir=KEYS_DIR)
    os.chmod(sec_path, 0o600)
    with os.fdopen(fd_sec, "w", encoding="utf-8") as f:
        f.write(secret_text or "")

    fd_sh, sh_path = tempfile.mkstemp(prefix="ddarmius_ask_", suffix=".sh", dir=KEYS_DIR)
    os.chmod(sh_path, 0o700)
    script = f"""#!/bin/sh
cat {shlex.quote(sec_path)}
"""
    with os.fdopen(fd_sh, "w", encoding="utf-8") as f:
        f.write(script)
    return sh_path, sec_path


def cleanup_temp_files(paths):
    for p in paths:
        if p and os.path.exists(p):
            try:
                os.remove(p)
            except Exception:
                pass


def get_host_and_key(host_id):
    with DB_LOCK:
        conn = get_db()
        cur = conn.cursor()
        cur.execute("SELECT * FROM hosts WHERE id = ?", (host_id,))
        h = cur.fetchone()
        if not h:
            conn.close()
            return None, None, None
        host = dict(h)
        key = None
        if host.get("key_id"):
            cur.execute("SELECT * FROM keys WHERE id = ?", (host["key_id"],))
            k = cur.fetchone()
            if k:
                key = dict(k)
        jump_host = None
        if host.get("jump_host_id"):
            cur.execute("SELECT * FROM hosts WHERE id = ?", (host["jump_host_id"],))
            jh = cur.fetchone()
            if jh:
                jump_host = dict(jh)
        conn.close()
        return host, key, jump_host


def build_ssh_base_args(host, key, jump_host=None, for_scp_sftp=False):
    """Builds OpenSSH CLI arguments and environment for SSH/SFTP/PortForward."""
    args = []
    temp_files = []
    env = os.environ.copy()
    env["TERM"] = env.get("TERM", "xterm-256color")
    env["LANG"] = env.get("LANG", "en_US.UTF-8")

    port = int(host.get("port") or 22)
    keepalive = int(host.get("keepalive") or 30)

    common_opts = [
        "-o", f"UserKnownHostsFile={KNOWN_HOSTS_FILE}",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", f"ServerAliveInterval={keepalive}",
        "-o", "ServerAliveCountMax=3",
        "-o", "ConnectTimeout=12",
    ]

    secret = ""
    if key and key.get("private_key_path") and os.path.isfile(key["private_key_path"]):
        common_opts.extend(["-i", key["private_key_path"]])
        if not host.get("password"):
            common_opts.extend(["-o", "BatchMode=no"])
        if key.get("passphrase"):
            secret = key["passphrase"]
    if host.get("password"):
        secret = host["password"]

    if secret:
        sh_path, sec_path = create_askpass_helper(secret)
        temp_files.extend([sh_path, sec_path])
        env["SSH_ASKPASS"] = sh_path
        env["SSH_ASKPASS_REQUIRE"] = "force"
        env["DISPLAY"] = ":0"
    else:
        # Avoid hanging forever on password prompt in non-interactive calls (SFTP/PF)
        if for_scp_sftp:
            common_opts.extend(["-o", "BatchMode=yes"])

    if jump_host and jump_host.get("hostname"):
        juser = f"{jump_host['username']}@" if jump_host.get("username") else ""
        jport = f":{jump_host.get('port') or 22}"
        common_opts.extend(["-J", f"{juser}{jump_host['hostname']}{jport}"])

    if for_scp_sftp:
        args.extend(["-P", str(port)] if for_scp_sftp == "scp" else ["-P", str(port)])
    else:
        args.extend(["-p", str(port)])

    args.extend(common_opts)
    target = host["hostname"].strip()
    if host.get("username"):
        target = f"{host['username'].strip()}@{target}"

    return args, target, env, temp_files


# ---------------------------------------------------------------------------
# Persistent PTY Session Manager (Termius SessionStorageService / Mosh-like Persistence)
# Enables switching between iPhone, iPad, Android, Windows or surviving Wi-Fi/LTE handoff!
# ---------------------------------------------------------------------------
class TerminalSession:
    def __init__(self, session_id, title, host_info, cols=100, rows=30):
        self.id = session_id
        self.title = title
        self.host_info = host_info
        self.cols = max(20, min(500, int(cols or 100)))
        self.rows = max(5, min(200, int(rows or 30)))
        self.created_at = now_ts()
        self.last_active = now_ts()
        self.master_fd = None
        self.pid = None
        self.alive = True
        self.exit_code = None
        self.temp_files = []
        self.scrollback = bytearray()
        self.max_scrollback = 262144  # 256 KB ring buffer for seamless reconnect across devices
        self.clients = set()
        self.lock = threading.Lock()
        self.reader_thread = None

    def start(self, cmd_argv, env, temp_files=None):
        self.temp_files = temp_files or []
        pid, master_fd = pty.fork()
        if pid == 0:
            # Child process in new session
            try:
                winsz = struct.pack("HHHH", self.rows, self.cols, 0, 0)
                fcntl.ioctl(sys.stdout.fileno(), termios.TIOCSWINSZ, winsz)
            except Exception:
                pass
            try:
                os.chdir(os.path.expanduser("~"))
            except Exception:
                pass
            try:
                os.execvpe(cmd_argv[0], cmd_argv, env)
            except Exception as exc:
                os.write(1, f"\r\n[DDarmius Error] Failed to launch {cmd_argv[0]}: {exc}\r\n".encode("utf-8"))
                os._exit(1)
        else:
            self.pid = pid
            self.master_fd = master_fd
            self.resize(self.cols, self.rows)
            fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
            fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
            self.reader_thread = threading.Thread(target=self._read_loop, daemon=True)
            self.reader_thread.start()

    def _read_loop(self):
        try:
            while self.alive:
                rlist, _, _ = select.select([self.master_fd], [], [], 1.0)
                if not rlist:
                    # Check if child exited
                    if self.pid:
                        wpid, status = os.waitpid(self.pid, os.WNOHANG)
                        if wpid == self.pid:
                            self.exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1
                            self.alive = False
                            break
                    continue
                try:
                    chunk = os.read(self.master_fd, 16384)
                except OSError as e:
                    if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        continue
                    break
                if not chunk:
                    break
                self.last_active = now_ts()
                with self.lock:
                    self.scrollback.extend(chunk)
                    if len(self.scrollback) > self.max_scrollback:
                        del self.scrollback[: len(self.scrollback) - self.max_scrollback]
                    dead = []
                    for ws in self.clients:
                        if not ws.send_binary(chunk):
                            dead.append(ws)
                    for d in dead:
                        self.clients.discard(d)
        finally:
            self.alive = False
            if self.pid:
                try:
                    wpid, status = os.waitpid(self.pid, os.WNOHANG)
                    if wpid == self.pid and self.exit_code is None:
                        self.exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 0
                except Exception:
                    pass
            try:
                if self.master_fd is not None:
                    os.close(self.master_fd)
                    self.master_fd = None
            except Exception:
                pass
            # Delay secret cleanup slightly then remove
            cleanup_temp_files(self.temp_files)
            msg = json.dumps({"type": "exit", "code": self.exit_code if self.exit_code is not None else 0})
            with self.lock:
                for ws in list(self.clients):
                    ws.send_text(msg)

    def write_input(self, data_bytes):
        if not self.alive or self.master_fd is None:
            return False
        self.last_active = now_ts()
        try:
            view = memoryview(data_bytes)
            total = 0
            while total < len(data_bytes):
                _, wlist, _ = select.select([], [self.master_fd], [], 1.0)
                if not wlist:
                    break
                n = os.write(self.master_fd, view[total:])
                total += n
            return True
        except Exception:
            return False

    def resize(self, cols, rows):
        self.cols = max(20, min(500, int(cols or self.cols)))
        self.rows = max(5, min(200, int(rows or self.rows)))
        if self.master_fd is not None and self.alive:
            try:
                winsz = struct.pack("HHHH", self.rows, self.cols, 0, 0)
                fcntl.ioctl(self.master_fd, termios.TIOCSWINSZ, winsz)
                if self.pid:
                    os.kill(self.pid, signal.SIGWINCH)
            except Exception:
                pass

    def attach(self, ws_conn):
        with self.lock:
            history = bytes(self.scrollback)
            self.clients.add(ws_conn)
        if history:
            ws_conn.send_binary(history)
        if not self.alive:
            ws_conn.send_text(json.dumps({"type": "exit", "code": self.exit_code or 0}))

    def detach(self, ws_conn):
        with self.lock:
            self.clients.discard(ws_conn)

    def terminate(self):
        self.alive = False
        if self.pid:
            try:
                os.killpg(os.getpgid(self.pid), signal.SIGTERM)
            except Exception:
                try:
                    os.kill(self.pid, signal.SIGTERM)
                except Exception:
                    pass
        cleanup_temp_files(self.temp_files)

    def to_dict(self):
        with self.lock:
            attached_count = len(self.clients)
        return {
            "id": self.id,
            "title": self.title,
            "host": self.host_info,
            "cols": self.cols,
            "rows": self.rows,
            "alive": self.alive,
            "clients": attached_count,
            "created_at": self.created_at,
            "last_active": self.last_active,
        }


SESSIONS = {}
SESSIONS_LOCK = threading.Lock()


def create_terminal_session(params):
    """Creates either a saved-host session or a Quick-Connect ad-hoc session."""
    host_id = params.get("host_id") or ""
    cols = int(params.get("cols") or 100)
    rows = int(params.get("rows") or 30)

    host = None
    key = None
    jump_host = None

    if host_id:
        host, key, jump_host = get_host_and_key(host_id)
        if not host:
            raise ValueError(f"Host not found: {host_id}")
        with DB_LOCK:
            conn = get_db()
            conn.execute("UPDATE hosts SET last_connected = ? WHERE id = ?", (now_ts(), host_id))
            conn.commit()
            conn.close()
    else:
        # Ad-hoc Quick Connect (ssh user@host -p 22 or local)
        protocol = (params.get("protocol") or "ssh").lower()
        hostname = (params.get("hostname") or "localhost").strip()
        port = int(params.get("port") or (23 if protocol == "telnet" else 22))
        username = (params.get("username") or "").strip()
        password = params.get("password") or ""
        key_id = params.get("key_id") or ""
        if key_id:
            with DB_LOCK:
                conn = get_db()
                k = conn.execute("SELECT * FROM keys WHERE id = ?", (key_id,)).fetchone()
                conn.close()
                if k:
                    key = dict(k)
        host = {
            "id": "",
            "label": params.get("label") or (f"{username}@{hostname}" if username else hostname),
            "hostname": hostname,
            "port": port,
            "protocol": protocol,
            "username": username,
            "password": password,
            "key_id": key_id,
            "theme": params.get("theme") or "",
            "os_icon": params.get("os_icon") or "linux",
            "keepalive": 30,
        }

    protocol = (host.get("protocol") or "ssh").lower()
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env["LANG"] = env.get("LANG", "en_US.UTF-8")
    temp_files = []

    if protocol == "local":
        shell_bin = os.environ.get("SHELL") or "/bin/bash"
        if not os.path.exists(shell_bin):
            shell_bin = "/bin/sh"
        cmd_argv = [shell_bin, "-l"]
    elif protocol == "telnet":
        telnet_bin = shutil.which("telnet") or shutil.which("nc")
        if not telnet_bin:
            raise RuntimeError("telnet/nc client not installed on gateway")
        if telnet_bin.endswith("nc"):
            cmd_argv = [telnet_bin, host["hostname"], str(host.get("port") or 23)]
        else:
            cmd_argv = [telnet_bin, host["hostname"], str(host.get("port") or 23)]
    elif protocol == "mosh":
        mosh_bin = shutil.which("mosh")
        if not mosh_bin:
            # Graceful fallback to SSH with aggressive ServerAlive
            protocol = "ssh"
        else:
            target = f"{host['username']}@{host['hostname']}" if host.get("username") else host["hostname"]
            cmd_argv = [mosh_bin, target]
    if protocol == "ssh":
        ssh_args, target, ssh_env, temp_files = build_ssh_base_args(host, key, jump_host, for_scp_sftp=False)
        # Allow interactive password typing directly inside xterm.js if no password/key stored!
        if not host.get("password") and not (key and key.get("passphrase")):
            ssh_env.pop("SSH_ASKPASS", None)
            ssh_env.pop("SSH_ASKPASS_REQUIRE", None)
        env = ssh_env
        cmd_argv = ["ssh", "-tt"] + ssh_args + [target]

    sid = uuid.uuid4().hex[:12]
    host_summary = {
        "id": host.get("id") or "",
        "label": host.get("label") or host.get("hostname"),
        "hostname": host.get("hostname"),
        "port": host.get("port"),
        "protocol": protocol,
        "username": host.get("username") or "",
        "theme": host.get("theme") or "",
        "os_icon": host.get("os_icon") or "linux",
    }
    sess = TerminalSession(sid, host_summary["label"], host_summary, cols=cols, rows=rows)
    sess.start(cmd_argv, env, temp_files=temp_files)

    # Run startup snippet automatically if configured on host
    startup_snip_id = host.get("startup_snippet_id")
    if startup_snip_id:
        with DB_LOCK:
            conn = get_db()
            sn = conn.execute("SELECT script, auto_enter FROM snippets WHERE id = ?", (startup_snip_id,)).fetchone()
            conn.close()
        if sn and sn["script"]:
            def _delayed_snippet():
                time.sleep(1.2)
                payload = sn["script"] + ("\n" if sn["auto_enter"] else "")
                sess.write_input(payload.encode("utf-8"))
            threading.Thread(target=_delayed_snippet, daemon=True).start()

    with SESSIONS_LOCK:
        SESSIONS[sid] = sess
    return sess


# ---------------------------------------------------------------------------
# SFTP / Remote & Local File System Operations (Termius Dual-Pane SFTP Engine)
# Uses single SSH exec command with Python/POSIX shell on remote, or direct os.* for local!
# ---------------------------------------------------------------------------
def run_ssh_command(host_id, remote_cmd, stdin_bytes=None, timeout=30):
    host, key, jump_host = get_host_and_key(host_id)
    if not host:
        raise ValueError("Host not found")

    if (host.get("protocol") or "ssh").lower() == "local":
        proc = subprocess.run(
            ["/bin/sh", "-c", remote_cmd],
            input=stdin_bytes,
            capture_output=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout, proc.stderr

    # Note: for `ssh`, port flag is `-p`, not `-P`
    ssh_args, target, env, temp_files = build_ssh_base_args(host, key, jump_host, for_scp_sftp=False)
    if not host.get("password") and not (key and key.get("passphrase")):
        ssh_args = ["-o", "BatchMode=yes"] + ssh_args
    try:
        proc = subprocess.run(
            ["ssh", "-T"] + ssh_args + [target, remote_cmd],
            input=stdin_bytes,
            capture_output=True,
            timeout=timeout,
            env=env,
        )
        return proc.returncode, proc.stdout, proc.stderr
    finally:
        cleanup_temp_files(temp_files)


def sftp_list_dir(host_id, path_str):
    host, _, _ = get_host_and_key(host_id)
    if not host:
        raise ValueError("Host not found")

    if (host.get("protocol") or "ssh").lower() == "local":
        target_dir = os.path.expanduser(path_str or "~")
        target_dir = os.path.abspath(target_dir)
        entries = []
        with os.scandir(target_dir) as it:
            for entry in it:
                try:
                    st = entry.stat(follow_symlinks=False)
                    is_dir = stat.S_ISDIR(st.st_mode)
                    is_link = stat.S_ISLNK(st.st_mode)
                    if is_link:
                        try:
                            is_dir = os.path.isdir(entry.path)
                        except Exception:
                            pass
                    entries.append(
                        {
                            "name": nfc(entry.name),
                            "path": os.path.join(target_dir, entry.name),
                            "is_dir": is_dir,
                            "is_link": is_link,
                            "size": int(st.st_size),
                            "mtime": int(st.st_mtime),
                            "mode": stat.filemode(st.st_mode),
                        }
                    )
                except Exception:
                    continue
        entries.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return {"cwd": target_dir, "entries": entries}

    # Remote SSH directory listing via compact python3 / POSIX stat fallback
    req_path = path_str or "~"
    py_listing = (
        "python3 -c '"
        "import json,os,stat,sys;"
        "p=os.path.abspath(os.path.expanduser(sys.argv[1]));"
        "out=[];\n"
        "for e in os.scandir(p):\n"
        " try:\n"
        "  st=e.stat(follow_symlinks=False);il=stat.S_ISLNK(st.st_mode);"
        "id=os.path.isdir(e.path) if il else stat.S_ISDIR(st.st_mode);"
        "out.append({\"name\":e.name,\"path\":os.path.join(p,e.name),\"is_dir\":id,\"is_link\":il,"
        "\"size\":int(st.st_size),\"mtime\":int(st.st_mtime),\"mode\":stat.filemode(st.st_mode)})\n"
        " except Exception: pass\n"
        "out.sort(key=lambda x:(not x[\"is_dir\"],x[\"name\"].lower()));"
        "print(json.dumps({\"cwd\":p,\"entries\":out}))"
        f"' {shlex.quote(req_path)}"
    )
    # Fallback POSIX shell for busybox/QNAP/embedded routers without python3
    sh_fallback = (
        f"cd {shlex.quote(req_path)} 2>/dev/null || cd ~; pwd; ls -la --time-style=+%s 2>/dev/null || ls -la"
    )
    rc, out, err = run_ssh_command(host_id, f"({py_listing}) 2>/dev/null || ({sh_fallback})", timeout=20)
    if rc != 0 and not out:
        raise RuntimeError(err.decode("utf-8", errors="replace").strip() or "SFTP connection failed")

    txt = out.decode("utf-8", errors="replace").strip()
    if txt.startswith("{"):
        data = json.loads(txt)
        for item in data.get("entries", []):
            item["name"] = nfc(item.get("name", ""))
        return data

    # Parse ls -la fallback
    lines = txt.splitlines()
    cwd = lines[0].strip() if lines else "/"
    entries = []
    for ln in lines[1:]:
        if not ln or ln.startswith("total "):
            continue
        parts = ln.split(None, 6)
        if len(parts) < 7:
            continue
        mode_s = parts[0]
        size_n = int(parts[4]) if parts[4].isdigit() else 0
        mtime_n = int(parts[5]) if parts[5].isdigit() else 0
        rest = parts[6] if parts[5].isdigit() else " ".join(parts[5:])
        if not parts[5].isdigit():
            # BusyBox / BSD ls -la format: perms links user group size Mon DD HH:MM name
            bparts = ln.split(None, 8)
            if len(bparts) < 9:
                continue
            size_n = int(bparts[4]) if bparts[4].isdigit() else 0
            rest = bparts[8]
        name = rest.split(" -> ")[0].strip()
        if name in (".", ".."):
            continue
        is_dir = mode_s.startswith("d")
        is_link = mode_s.startswith("l")
        full_p = (cwd.rstrip("/") + "/" + name) if cwd != "/" else ("/" + name)
        entries.append(
            {
                "name": nfc(name),
                "path": full_p,
                "is_dir": is_dir,
                "is_link": is_link,
                "size": size_n,
                "mtime": mtime_n,
                "mode": mode_s,
            }
        )
    entries.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
    return {"cwd": cwd, "entries": entries}


# ---------------------------------------------------------------------------
# Port Forwarding Manager (Local -L / Remote -R / Dynamic SOCKS5 -D)
# ---------------------------------------------------------------------------
ACTIVE_FORWARDS = {}
FORWARDS_LOCK = threading.Lock()


class PortForwardProcess:
    def __init__(self, rule, proc, temp_files):
        self.rule = rule
        self.proc = proc
        self.temp_files = temp_files
        self.started_at = now_ts()

    def is_running(self):
        return self.proc.poll() is None

    def stop(self):
        if self.is_running():
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        cleanup_temp_files(self.temp_files)


def start_port_forward(rule_id):
    with DB_LOCK:
        conn = get_db()
        row = conn.execute("SELECT * FROM port_forwards WHERE id = ?", (rule_id,)).fetchone()
        conn.close()
    if not row:
        raise ValueError("Port forwarding rule not found")
    rule = dict(row)

    with FORWARDS_LOCK:
        existing = ACTIVE_FORWARDS.get(rule_id)
        if existing and existing.is_running():
            return True
        if existing:
            existing.stop()

    host, key, jump_host = get_host_and_key(rule["host_id"])
    if not host or (host.get("protocol") or "ssh").lower() != "ssh":
        raise ValueError("Port forwarding requires an SSH host")

    ssh_args, target, env, temp_files = build_ssh_base_args(host, key, jump_host, for_scp_sftp=False)
    pf_type = rule.get("pf_type") or "local"
    bind_addr = rule.get("bind_address") or "127.0.0.1"
    bind_port = int(rule["bind_port"])
    dest_host = rule.get("dest_host") or "127.0.0.1"
    dest_port = int(rule.get("dest_port") or 80)

    if pf_type == "dynamic":
        pf_flag = ["-D", f"{bind_addr}:{bind_port}"]
    elif pf_type == "remote":
        pf_flag = ["-R", f"{bind_addr}:{bind_port}:{dest_host}:{dest_port}"]
    else:
        pf_flag = ["-L", f"{bind_addr}:{bind_port}:{dest_host}:{dest_port}"]

    cmd = ["ssh", "-N", "-o", "ExitOnForwardFailure=yes"] + pf_flag + ssh_args + [target]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    time.sleep(0.9)
    if proc.poll() is not None:
        err = (proc.stderr.read() if proc.stderr else b"").decode("utf-8", errors="replace").strip()
        cleanup_temp_files(temp_files)
        raise RuntimeError(err or "Port forward exited immediately")

    with FORWARDS_LOCK:
        ACTIVE_FORWARDS[rule_id] = PortForwardProcess(rule, proc, temp_files)
    return True


def stop_port_forward(rule_id):
    with FORWARDS_LOCK:
        pf = ACTIVE_FORWARDS.pop(rule_id, None)
    if pf:
        pf.stop()
    return True


# ---------------------------------------------------------------------------
# Pure Python RFC 6455 WebSocket Implementation (Zero External Dependencies)
# Supports Binary Frames (raw PTY bytes) & Text Frames (JSON control/resize/ping)
# ---------------------------------------------------------------------------
class WebSocketConnection:
    def __init__(self, rfile, wfile, sock):
        self.rfile = rfile
        self.wfile = wfile
        self.sock = sock
        self.write_lock = threading.Lock()
        self.closed = False

    def _read_exact(self, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = self.rfile.read(n - len(buf))
            if not chunk:
                raise EOFError("WebSocket EOF")
            buf.extend(chunk)
        return bytes(buf)

    def recv_frame(self):
        hdr = self._read_exact(2)
        b1, b2 = hdr[0], hdr[1]
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._read_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._read_exact(8))[0]
        if length > 16 * 1024 * 1024:
            raise ValueError("Frame too large")
        mask_key = self._read_exact(4) if masked else None
        payload = bytearray(self._read_exact(length)) if length > 0 else bytearray()
        if masked and mask_key:
            for i in range(length):
                payload[i] ^= mask_key[i & 3]
        return opcode, bytes(payload)

    def _send_frame(self, opcode, payload_bytes):
        if self.closed:
            return False
        length = len(payload_bytes)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        try:
            with self.write_lock:
                self.wfile.write(header)
                if length > 0:
                    self.wfile.write(payload_bytes)
                self.wfile.flush()
            return True
        except Exception:
            self.closed = True
            return False

    def send_text(self, text):
        return self._send_frame(0x1, text.encode("utf-8"))

    def send_binary(self, data_bytes):
        return self._send_frame(0x2, data_bytes)

    def send_pong(self, payload=b""):
        return self._send_frame(0xA, payload)

    def close(self):
        if not self.closed:
            self._send_frame(0x8, b"")
            self.closed = True


# ---------------------------------------------------------------------------
# HTTP + WebSocket Request Handler
# ---------------------------------------------------------------------------
class DDarmiusHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Quiet clean logging
        pass

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        clen = int(self.headers.get("Content-Length") or 0)
        if clen <= 0:
            return {}
        raw = self.rfile.read(clen)
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Filename")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        # WebSocket Terminal Stream Upgrade
        if path == "/ws/terminal":
            if (self.headers.get("Upgrade") or "").lower() == "websocket":
                return self._handle_ws_terminal(qs)
            return self._send_json({"error": "Expected WebSocket Upgrade"}, 400)

        # REST API Routes
        if path == "/api/bootstrap":
            return self._api_bootstrap()
        if path == "/api/sessions":
            with SESSIONS_LOCK:
                items = [s.to_dict() for s in SESSIONS.values()]
            items.sort(key=lambda x: x["created_at"])
            return self._send_json({"sessions": items})
        if path == "/api/sftp/list":
            host_id = (qs.get("host_id") or [""])[0]
            rpath = (qs.get("path") or ["~"])[0]
            try:
                data = sftp_list_dir(host_id, rpath)
                return self._send_json(data)
            except Exception as exc:
                return self._send_json({"error": str(exc)}, 400)
        if path == "/api/sftp/download":
            return self._api_sftp_download(qs)
        if path == "/api/sftp/read":
            return self._api_sftp_read(qs)
        if path == "/api/known-hosts":
            return self._api_known_hosts()
        if path == "/api/vault/export":
            return self._api_vault_export()

        # Serve static files from PUBLIC_DIR
        return self._serve_static(path)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            if path == "/api/sftp/upload":
                return self._api_sftp_upload(qs)

            body = self._read_json()

            if path == "/api/hosts":
                return self._api_save_host(body)
            if path == "/api/hosts/delete":
                return self._api_delete_host(body)
            if path == "/api/sessions":
                sess = create_terminal_session(body)
                return self._send_json({"session": sess.to_dict()})
            if path == "/api/sessions/kill":
                sid = body.get("id") or ""
                with SESSIONS_LOCK:
                    sess = SESSIONS.pop(sid, None)
                if sess:
                    sess.terminate()
                return self._send_json({"ok": True})
            if path == "/api/sessions/broadcast":
                return self._api_broadcast(body)
            if path == "/api/keys/generate":
                return self._api_generate_key(body)
            if path == "/api/keys/import":
                return self._api_import_key(body)
            if path == "/api/keys/delete":
                return self._api_delete_key(body)
            if path == "/api/keys/copy-id":
                return self._api_ssh_copy_id(body)
            if path == "/api/snippets":
                return self._api_save_snippet(body)
            if path == "/api/snippets/delete":
                return self._api_delete_snippet(body)
            if path == "/api/port-forwards":
                return self._api_save_pf(body)
            if path == "/api/port-forwards/toggle":
                return self._api_toggle_pf(body)
            if path == "/api/port-forwards/delete":
                return self._api_delete_pf(body)
            if path == "/api/sftp/mkdir":
                return self._api_sftp_mkdir(body)
            if path == "/api/sftp/delete":
                return self._api_sftp_delete(body)
            if path == "/api/sftp/rename":
                return self._api_sftp_rename(body)
            if path == "/api/sftp/write":
                return self._api_sftp_write(body)
            if path == "/api/known-hosts/delete":
                return self._api_known_hosts_delete(body)
            if path == "/api/vault/import":
                return self._api_vault_import(body)

            return self._send_json({"error": "Not found"}, 404)
        except Exception as exc:
            return self._send_json({"error": str(exc)}, 400)

    # -----------------------------------------------------------------------
    # API Implementations
    # -----------------------------------------------------------------------
    def _api_bootstrap(self):
        with DB_LOCK:
            conn = get_db()
            hosts = []
            for r in conn.execute("SELECT * FROM hosts ORDER BY last_connected DESC, label ASC").fetchall():
                d = dict(r)
                d["has_password"] = bool(d.pop("password", ""))
                hosts.append(d)
            keys = []
            for r in conn.execute("SELECT id, label, key_type, public_key, fingerprint, created_at FROM keys ORDER BY created_at DESC").fetchall():
                keys.append(dict(r))
            snippets = [dict(r) for r in conn.execute("SELECT * FROM snippets ORDER BY category ASC, label ASC").fetchall()]
            pfs = [dict(r) for r in conn.execute("SELECT * FROM port_forwards ORDER BY created_at DESC").fetchall()]
            conn.close()

        with FORWARDS_LOCK:
            for pf in pfs:
                act = ACTIVE_FORWARDS.get(pf["id"])
                pf["active"] = bool(act and act.is_running())

        with SESSIONS_LOCK:
            sessions = [s.to_dict() for s in SESSIONS.values()]
        sessions.sort(key=lambda x: x["created_at"])

        return self._send_json(
            {
                "app": "DDarmius",
                "version": "8.0.2-web",
                "gateway": {
                    "hostname": socket.gethostname(),
                    "lan_ip": get_lan_ip(),
                    "port": PORT,
                    "user": os.environ.get("USER") or "dubun",
                },
                "hosts": hosts,
                "keys": keys,
                "snippets": snippets,
                "port_forwards": pfs,
                "sessions": sessions,
                "tailscale_peers": get_tailscale_peers(),
            }
        )

    def _api_save_host(self, body):
        hid = (body.get("id") or "").strip() or ("host-" + uuid.uuid4().hex[:8])
        label = nfc(body.get("label") or body.get("hostname") or "New Host")
        hostname = (body.get("hostname") or "localhost").strip()
        protocol = (body.get("protocol") or "ssh").lower()
        port = int(body.get("port") or (0 if protocol == "local" else (23 if protocol == "telnet" else 22)))
        username = (body.get("username") or "").strip()
        password = body.get("password")
        key_id = (body.get("key_id") or "").strip()
        group_name = nfc(body.get("group_name") or "Servers")
        tags = nfc(body.get("tags") or "")
        os_icon = (body.get("os_icon") or "linux").strip()
        theme = (body.get("theme") or "").strip()
        startup_snippet_id = (body.get("startup_snippet_id") or "").strip()
        jump_host_id = (body.get("jump_host_id") or "").strip()
        keepalive = int(body.get("keepalive") or 30)

        with DB_LOCK:
            conn = get_db()
            existing = conn.execute("SELECT password, created_at, last_connected FROM hosts WHERE id = ?", (hid,)).fetchone()
            if existing:
                final_pw = existing["password"] if password is None or password == "__KEEP__" else password
                created_at = existing["created_at"]
                last_conn = existing["last_connected"]
            else:
                final_pw = password or ""
                created_at = now_ts()
                last_conn = 0

            conn.execute(
                """INSERT OR REPLACE INTO hosts
                   (id, label, hostname, port, protocol, username, password, key_id, group_name, tags,
                    os_icon, theme, startup_snippet_id, jump_host_id, keepalive, last_connected, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    hid, label, hostname, port, protocol, username, final_pw, key_id,
                    group_name, tags, os_icon, theme, startup_snippet_id, jump_host_id,
                    keepalive, last_conn, created_at,
                ),
            )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True, "id": hid})

    def _api_delete_host(self, body):
        hid = body.get("id") or ""
        with DB_LOCK:
            conn = get_db()
            conn.execute("DELETE FROM hosts WHERE id = ?", (hid,))
            conn.commit()
            conn.close()
        return self._send_json({"ok": True})

    def _api_broadcast(self, body):
        session_ids = body.get("session_ids") or []
        data_str = body.get("data") or ""
        raw = data_str.encode("utf-8")
        sent = 0
        with SESSIONS_LOCK:
            targets = [SESSIONS[sid] for sid in session_ids if sid in SESSIONS] if session_ids else list(SESSIONS.values())
        for s in targets:
            if s.alive and s.write_input(raw):
                sent += 1
        return self._send_json({"ok": True, "sent": sent})

    def _api_generate_key(self, body):
        label = nfc(body.get("label") or "DDarmius SSH Key")
        key_type = (body.get("key_type") or "ed25519").lower()
        if key_type not in ("ed25519", "rsa", "ecdsa"):
            key_type = "ed25519"
        passphrase = body.get("passphrase") or ""
        kid = "key-" + uuid.uuid4().hex[:8]
        priv_path = os.path.join(KEYS_DIR, kid)
        pub_path = priv_path + ".pub"

        cmd = ["ssh-keygen", "-t", key_type, "-f", priv_path, "-N", passphrase, "-C", label]
        if key_type == "rsa":
            cmd.extend(["-b", "4096"])
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or "ssh-keygen failed")

        os.chmod(priv_path, 0o600)
        with open(pub_path, "r", encoding="utf-8") as f:
            pub_txt = f.read().strip()
        fp = compute_key_fingerprint(priv_path)

        with DB_LOCK:
            conn = get_db()
            conn.execute(
                """INSERT INTO keys (id, label, key_type, public_key, private_key_path, passphrase, fingerprint, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (kid, label, key_type, pub_txt, priv_path, passphrase, fp, now_ts()),
            )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True, "id": kid, "public_key": pub_txt, "fingerprint": fp})

    def _api_import_key(self, body):
        label = nfc(body.get("label") or "Imported SSH Key")
        priv_pem = (body.get("private_key") or "").strip()
        passphrase = body.get("passphrase") or ""
        if not priv_pem:
            raise ValueError("Private key content is required")
        if not priv_pem.endswith("\n"):
            priv_pem += "\n"

        kid = "key-" + uuid.uuid4().hex[:8]
        priv_path = os.path.join(KEYS_DIR, kid)
        with open(priv_path, "w", encoding="utf-8") as f:
            f.write(priv_pem)
        os.chmod(priv_path, 0o600)

        # Derive public key via ssh-keygen -y
        cmd = ["ssh-keygen", "-y", "-P", passphrase, "-f", priv_path]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        pub_txt = res.stdout.strip() if res.returncode == 0 else ""
        fp = compute_key_fingerprint(priv_path)
        ktype = pub_txt.split()[0].replace("ssh-", "") if pub_txt else "imported"

        with DB_LOCK:
            conn = get_db()
            conn.execute(
                """INSERT INTO keys (id, label, key_type, public_key, private_key_path, passphrase, fingerprint, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (kid, label, ktype, pub_txt, priv_path, passphrase, fp, now_ts()),
            )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True, "id": kid, "public_key": pub_txt, "fingerprint": fp})

    def _api_delete_key(self, body):
        kid = body.get("id") or ""
        with DB_LOCK:
            conn = get_db()
            row = conn.execute("SELECT private_key_path FROM keys WHERE id = ?", (kid,)).fetchone()
            conn.execute("DELETE FROM keys WHERE id = ?", (kid,))
            conn.execute("UPDATE hosts SET key_id = '' WHERE key_id = ?", (kid,))
            conn.commit()
            conn.close()
        if row and row["private_key_path"]:
            cleanup_temp_files([row["private_key_path"], row["private_key_path"] + ".pub"])
        return self._send_json({"ok": True})

    def _api_ssh_copy_id(self, body):
        """Installs selected public key onto a target SSH host's ~/.ssh/authorized_keys."""
        key_id = body.get("key_id") or ""
        host_id = body.get("host_id") or ""
        with DB_LOCK:
            conn = get_db()
            k = conn.execute("SELECT public_key FROM keys WHERE id = ?", (key_id,)).fetchone()
            conn.close()
        if not k or not k["public_key"]:
            raise ValueError("Public key not found")
        pub = k["public_key"].strip()
        cmd = (
            "mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
            f"grep -qxF {shlex.quote(pub)} ~/.ssh/authorized_keys 2>/dev/null || "
            f"echo {shlex.quote(pub)} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
        )
        rc, _, err = run_ssh_command(host_id, cmd, timeout=20)
        if rc != 0:
            raise RuntimeError(err.decode("utf-8", errors="replace").strip() or "Failed to install SSH key")
        return self._send_json({"ok": True})

    def _api_save_snippet(self, body):
        sid = (body.get("id") or "").strip() or ("snip-" + uuid.uuid4().hex[:8])
        label = nfc(body.get("label") or "Snippet")
        category = nfc(body.get("category") or "General")
        script = body.get("script") or ""
        auto_enter = 1 if body.get("auto_enter", True) else 0
        with DB_LOCK:
            conn = get_db()
            conn.execute(
                """INSERT OR REPLACE INTO snippets (id, label, category, script, auto_enter, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (sid, label, category, script, auto_enter, now_ts()),
            )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True, "id": sid})

    def _api_delete_snippet(self, body):
        sid = body.get("id") or ""
        with DB_LOCK:
            conn = get_db()
            conn.execute("DELETE FROM snippets WHERE id = ?", (sid,))
            conn.commit()
            conn.close()
        return self._send_json({"ok": True})

    def _api_save_pf(self, body):
        pf_id = (body.get("id") or "").strip() or ("pf-" + uuid.uuid4().hex[:8])
        label = nfc(body.get("label") or "Port Forward")
        pf_type = (body.get("pf_type") or "local").lower()
        host_id = body.get("host_id") or ""
        bind_address = (body.get("bind_address") or "127.0.0.1").strip()
        bind_port = int(body.get("bind_port") or 8080)
        dest_host = (body.get("dest_host") or "127.0.0.1").strip()
        dest_port = int(body.get("dest_port") or 80)

        with DB_LOCK:
            conn = get_db()
            conn.execute(
                """INSERT OR REPLACE INTO port_forwards
                   (id, label, pf_type, host_id, bind_address, bind_port, dest_host, dest_port, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (pf_id, label, pf_type, host_id, bind_address, bind_port, dest_host, dest_port, now_ts()),
            )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True, "id": pf_id})

    def _api_toggle_pf(self, body):
        pf_id = body.get("id") or ""
        enable = bool(body.get("enable", True))
        if enable:
            start_port_forward(pf_id)
        else:
            stop_port_forward(pf_id)
        return self._send_json({"ok": True, "active": enable})

    def _api_delete_pf(self, body):
        pf_id = body.get("id") or ""
        stop_port_forward(pf_id)
        with DB_LOCK:
            conn = get_db()
            conn.execute("DELETE FROM port_forwards WHERE id = ?", (pf_id,))
            conn.commit()
            conn.close()
        return self._send_json({"ok": True})

    # -----------------------------------------------------------------------
    # SFTP File Download / Upload / Edit / Mkdir / Rename / Delete
    # Optimized for iOS/iPadOS Files App (RFC 5987 UTF-8 Content-Disposition)
    # -----------------------------------------------------------------------
    def _api_sftp_download(self, qs):
        host_id = (qs.get("host_id") or [""])[0]
        rpath = (qs.get("path") or [""])[0]
        as_zip = (qs.get("zip") or ["0"])[0] == "1"
        if not host_id or not rpath:
            return self._send_json({"error": "Missing host_id or path"}, 400)

        host, _, _ = get_host_and_key(host_id)
        if not host:
            return self._send_json({"error": "Host not found"}, 404)

        base_name = nfc(os.path.basename(rpath.rstrip("/")) or "download")

        if (host.get("protocol") or "ssh").lower() == "local":
            local_p = os.path.abspath(os.path.expanduser(rpath))
            if os.path.isdir(local_p) or as_zip:
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
                    if os.path.isdir(local_p):
                        for root, _, files in os.walk(local_p):
                            for fn in files:
                                fp = os.path.join(root, fn)
                                arc = os.path.relpath(fp, os.path.dirname(local_p))
                                zf.write(fp, nfc(arc))
                    else:
                        zf.write(local_p, base_name)
                data = buf.getvalue()
                return self._send_attachment(data, base_name + ".zip", "application/zip")
            else:
                with open(local_p, "rb") as f:
                    data = f.read()
                ctype = mimetypes.guess_type(base_name)[0] or "application/octet-stream"
                return self._send_attachment(data, base_name, ctype)

        # Remote SSH download
        if as_zip:
            parent_dir = os.path.dirname(rpath.rstrip("/")) or "/"
            item_name = os.path.basename(rpath.rstrip("/"))
            cmd = f"cd {shlex.quote(parent_dir)} && tar -czf - {shlex.quote(item_name)}"
            rc, out, err = run_ssh_command(host_id, cmd, timeout=120)
            if rc != 0:
                return self._send_json({"error": err.decode("utf-8", errors="replace")}, 400)
            return self._send_attachment(out, base_name + ".tar.gz", "application/gzip")
        else:
            rc, out, err = run_ssh_command(host_id, f"cat {shlex.quote(rpath)}", timeout=120)
            if rc != 0:
                return self._send_json({"error": err.decode("utf-8", errors="replace")}, 400)
            ctype = mimetypes.guess_type(base_name)[0] or "application/octet-stream"
            return self._send_attachment(out, base_name, ctype)

    def _send_attachment(self, data_bytes, filename, content_type):
        clean_name = nfc(filename).replace('"', "'")
        ascii_fallback = re.sub(r"[^\x20-\x7E]", "_", clean_name)
        utf8_quoted = urllib.parse.quote(clean_name, safe="")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data_bytes)))
        self.send_header(
            "Content-Disposition",
            f"attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{utf8_quoted}",
        )
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data_bytes)

    def _api_sftp_upload(self, qs):
        host_id = (qs.get("host_id") or [""])[0]
        dest_dir = (qs.get("dir") or ["~"])[0]
        filename = nfc(urllib.parse.unquote((qs.get("name") or [self.headers.get("X-Filename") or "upload.bin"])[0]))
        filename = os.path.basename(filename)
        clen = int(self.headers.get("Content-Length") or 0)
        payload = self.rfile.read(clen) if clen > 0 else b""

        host, _, _ = get_host_and_key(host_id)
        if not host:
            return self._send_json({"error": "Host not found"}, 404)

        if (host.get("protocol") or "ssh").lower() == "local":
            target_dir = os.path.abspath(os.path.expanduser(dest_dir))
            os.makedirs(target_dir, exist_ok=True)
            dest_path = os.path.join(target_dir, filename)
            with open(dest_path, "wb") as f:
                f.write(payload)
            return self._send_json({"ok": True, "path": dest_path, "size": len(payload)})

        dest_path = dest_dir.rstrip("/") + "/" + filename if dest_dir != "/" else "/" + filename
        cmd = f"cat > {shlex.quote(dest_path)}"
        rc, _, err = run_ssh_command(host_id, cmd, stdin_bytes=payload, timeout=120)
        if rc != 0:
            return self._send_json({"error": err.decode("utf-8", errors="replace").strip()}, 400)
        return self._send_json({"ok": True, "path": dest_path, "size": len(payload)})

    def _api_sftp_read(self, qs):
        host_id = (qs.get("host_id") or [""])[0]
        rpath = (qs.get("path") or [""])[0]
        rc, out, err = run_ssh_command(host_id, f"head -c 524288 {shlex.quote(rpath)}", timeout=20)
        if rc != 0:
            return self._send_json({"error": err.decode("utf-8", errors="replace").strip()}, 400)
        return self._send_json({"path": rpath, "content": out.decode("utf-8", errors="replace")})

    def _api_sftp_write(self, body):
        host_id = body.get("host_id") or ""
        rpath = body.get("path") or ""
        content = (body.get("content") or "").encode("utf-8")
        host, _, _ = get_host_and_key(host_id)
        if not host:
            raise ValueError("Host not found")
        if (host.get("protocol") or "ssh").lower() == "local":
            with open(os.path.abspath(os.path.expanduser(rpath)), "wb") as f:
                f.write(content)
            return self._send_json({"ok": True})
        rc, _, err = run_ssh_command(host_id, f"cat > {shlex.quote(rpath)}", stdin_bytes=content, timeout=30)
        if rc != 0:
            raise RuntimeError(err.decode("utf-8", errors="replace").strip())
        return self._send_json({"ok": True})

    def _api_sftp_mkdir(self, body):
        host_id = body.get("host_id") or ""
        rpath = body.get("path") or ""
        rc, _, err = run_ssh_command(host_id, f"mkdir -p {shlex.quote(rpath)}", timeout=15)
        if rc != 0:
            raise RuntimeError(err.decode("utf-8", errors="replace").strip())
        return self._send_json({"ok": True})

    def _api_sftp_delete(self, body):
        host_id = body.get("host_id") or ""
        rpath = body.get("path") or ""
        if rpath.strip() in ("", "/", "~"):
            raise ValueError("Refusing to delete root directory")
        rc, _, err = run_ssh_command(host_id, f"rm -rf {shlex.quote(rpath)}", timeout=20)
        if rc != 0:
            raise RuntimeError(err.decode("utf-8", errors="replace").strip())
        return self._send_json({"ok": True})

    def _api_sftp_rename(self, body):
        host_id = body.get("host_id") or ""
        old_p = body.get("old_path") or ""
        new_p = body.get("new_path") or ""
        rc, _, err = run_ssh_command(host_id, f"mv {shlex.quote(old_p)} {shlex.quote(new_p)}", timeout=15)
        if rc != 0:
            raise RuntimeError(err.decode("utf-8", errors="replace").strip())
        return self._send_json({"ok": True})

    def _api_known_hosts(self):
        items = []
        if os.path.isfile(KNOWN_HOSTS_FILE):
            with open(KNOWN_HOSTS_FILE, "r", encoding="utf-8", errors="replace") as f:
                for idx, line in enumerate(f):
                    ln = line.strip()
                    if not ln or ln.startswith("#"):
                        continue
                    parts = ln.split()
                    if len(parts) >= 3:
                        raw_key = parts[2]
                        fp = hashlib.sha256(base64.b64decode(raw_key + "===")).digest() if re.match(r"^[A-Za-z0-9+/=]+$", raw_key) else b""
                        fp_str = "SHA256:" + base64.b64encode(fp).decode("ascii").rstrip("=") if fp else raw_key[:24]
                        items.append({"line": idx, "host": parts[0], "key_type": parts[1], "fingerprint": fp_str})
        return self._send_json({"known_hosts": items})

    def _api_known_hosts_delete(self, body):
        target_line = int(body.get("line", -1))
        if os.path.isfile(KNOWN_HOSTS_FILE) and target_line >= 0:
            with open(KNOWN_HOSTS_FILE, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
            if 0 <= target_line < len(lines):
                del lines[target_line]
                with open(KNOWN_HOSTS_FILE, "w", encoding="utf-8") as f:
                    f.writelines(lines)
        return self._send_json({"ok": True})

    def _api_vault_export(self):
        with DB_LOCK:
            conn = get_db()
            hosts = []
            for r in conn.execute("SELECT * FROM hosts").fetchall():
                d = dict(r)
                d.pop("password", None)  # Export safe metadata without plaintext passwords
                hosts.append(d)
            snippets = [dict(r) for r in conn.execute("SELECT * FROM snippets").fetchall()]
            pfs = [dict(r) for r in conn.execute("SELECT * FROM port_forwards").fetchall()]
            conn.close()
        data = json.dumps(
            {"app": "DDarmius", "exported_at": now_ts(), "hosts": hosts, "snippets": snippets, "port_forwards": pfs},
            ensure_ascii=False,
            indent=2,
        ).encode("utf-8")
        return self._send_attachment(data, "ddarmius-vault-backup.json", "application/json")

    def _api_vault_import(self, body):
        imported_hosts = body.get("hosts") or []
        imported_snippets = body.get("snippets") or []
        with DB_LOCK:
            conn = get_db()
            for h in imported_hosts:
                conn.execute(
                    """INSERT OR IGNORE INTO hosts
                       (id, label, hostname, port, protocol, username, group_name, tags, os_icon, theme, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        h.get("id") or ("host-" + uuid.uuid4().hex[:8]),
                        nfc(h.get("label") or h.get("hostname") or "Host"),
                        h.get("hostname") or "localhost",
                        int(h.get("port") or 22),
                        h.get("protocol") or "ssh",
                        h.get("username") or "",
                        nfc(h.get("group_name") or "Imported"),
                        nfc(h.get("tags") or ""),
                        h.get("os_icon") or "linux",
                        h.get("theme") or "",
                        now_ts(),
                    ),
                )
            for s in imported_snippets:
                conn.execute(
                    """INSERT OR REPLACE INTO snippets (id, label, category, script, auto_enter, created_at)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    (
                        s.get("id") or ("snip-" + uuid.uuid4().hex[:8]),
                        nfc(s.get("label") or "Snippet"),
                        nfc(s.get("category") or "General"),
                        s.get("script") or "",
                        int(s.get("auto_enter", 1)),
                        now_ts(),
                    ),
                )
            conn.commit()
            conn.close()
        return self._send_json({"ok": True})

    # -----------------------------------------------------------------------
    # WebSocket Terminal Handler
    # -----------------------------------------------------------------------
    def _handle_ws_terminal(self, qs):
        sec_key = self.headers.get("Sec-WebSocket-Key")
        if not sec_key:
            return self._send_json({"error": "Missing Sec-WebSocket-Key"}, 400)

        sid = (qs.get("session_id") or [""])[0]
        cols = int((qs.get("cols") or ["100"])[0])
        rows = int((qs.get("rows") or ["30"])[0])

        with SESSIONS_LOCK:
            sess = SESSIONS.get(sid)

        if not sess:
            host_id = (qs.get("host_id") or [""])[0]
            if host_id:
                try:
                    sess = create_terminal_session({"host_id": host_id, "cols": cols, "rows": rows})
                except Exception as exc:
                    return self._send_json({"error": str(exc)}, 400)
            else:
                return self._send_json({"error": "Session not found"}, 404)

        accept_val = base64.b64encode(
            hashlib.sha1((sec_key.strip() + WS_MAGIC).encode("ascii")).digest()
        ).decode("ascii")

        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept_val)
        self.end_headers()
        self.wfile.flush()

        # Disable Nagle's algorithm for ultra-low-latency keystroke echoing!
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass

        ws = WebSocketConnection(self.rfile, self.wfile, self.connection)
        ws.send_text(json.dumps({"type": "meta", "session": sess.to_dict()}))
        sess.resize(cols, rows)
        sess.attach(ws)

        try:
            while not ws.closed:
                opcode, payload = ws.recv_frame()
                if opcode == 0x8:  # Close
                    break
                elif opcode == 0x9:  # Ping
                    ws.send_pong(payload)
                elif opcode == 0x2:  # Binary = raw terminal input
                    sess.write_input(payload)
                elif opcode == 0x1:  # Text = JSON control command or input
                    txt = payload.decode("utf-8", errors="replace")
                    if txt.startswith("{"):
                        try:
                            msg = json.loads(txt)
                            mtype = msg.get("type")
                            if mtype == "input":
                                sess.write_input((msg.get("data") or "").encode("utf-8"))
                            elif mtype == "resize":
                                sess.resize(msg.get("cols") or 100, msg.get("rows") or 30)
                            elif mtype == "ping":
                                ws.send_text(json.dumps({"type": "pong", "ts": msg.get("ts")}))
                            continue
                        except Exception:
                            pass
                    sess.write_input(payload)
        except (EOFError, ConnectionError, OSError):
            pass
        finally:
            sess.detach(ws)
            ws.close()
            self.close_connection = True

    # -----------------------------------------------------------------------
    # Static Asset Serving
    # -----------------------------------------------------------------------
    def _serve_static(self, req_path):
        rel = req_path.lstrip("/")
        if not rel or rel == "/":
            rel = "index.html"
        safe_path = os.path.normpath(os.path.join(PUBLIC_DIR, urllib.parse.unquote(rel)))
        if not safe_path.startswith(PUBLIC_DIR) or not os.path.isfile(safe_path):
            # SPA fallback
            safe_path = os.path.join(PUBLIC_DIR, "index.html")
            if not os.path.isfile(safe_path):
                return self._send_json({"error": "Not found"}, 404)

        ctype = mimetypes.guess_type(safe_path)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        with open(safe_path, "rb") as f:
            content = f.read()

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        if "/fonts/" in req_path or "/vendor/" in req_path:
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(content)


def shutdown_cleanup(*_args):
    with SESSIONS_LOCK:
        for s in list(SESSIONS.values()):
            s.terminate()
    with FORWARDS_LOCK:
        for pf in list(ACTIVE_FORWARDS.values()):
            pf.stop()
    os._exit(0)


def main():
    init_db()
    signal.signal(signal.SIGTERM, shutdown_cleanup)
    signal.signal(signal.SIGINT, shutdown_cleanup)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), DDarmiusHandler)
    server.daemon_threads = True
    print(f"[DDarmius] Termius v8.0.2 Universal Web Gateway listening on 0.0.0.0:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
