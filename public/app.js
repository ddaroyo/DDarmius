/* DDarmius Universal Client Application (app.js)
 * Redesigned from Termius v8.0.2 XAPK for iPadOS, iOS, Android, and Windows WebApps
 */

(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // Platform Detection & Viewport Adaptation (iOS / iPadOS / Android / Windows)
  // -------------------------------------------------------------------------
  const ua = navigator.userAgent || '';
  const isIPad = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIPhone = /iPhone|iPod/.test(ua);
  const isIOS = isIPad || isIPhone;
  const isAndroid = /Android/.test(ua);
  const isWindows = /Windows/.test(ua);
  const isTouch = navigator.maxTouchPoints > 0 || 'ontouchstart' in window;

  const platformName = isIPad
    ? 'iPadOS'
    : isIPhone
    ? 'iOS'
    : isAndroid
    ? 'Android'
    : isWindows
    ? 'Windows'
    : 'Desktop';

  // State
  const state = {
    currentView: 'hosts',
    hosts: [],
    keys: [],
    snippets: [],
    portForwards: [],
    knownHosts: [],
    schemes: {},
    dictionary: [],
    sessions: new Map(), // sessionId -> client session runtime
    activeSessionId: null,
    splitSessionId: null,
    focusedSessionId: null,
    broadcastMode: false,
    ctrlLatched: false,
    altLatched: false,
    dockOpen: window.innerWidth >= 1200,
    dockTab: 'snippets',
    extraKeysVisible: isTouch || window.innerWidth < 960,
    prefs: {
      theme: localStorage.getItem('ddarmius_theme') || 'Termius Dark',
      fontFamily: localStorage.getItem('ddarmius_font') || "'JetBrainsMono NF', monospace",
      fontSize: parseInt(localStorage.getItem('ddarmius_fontsize') || (isIPhone ? '13' : '14'), 10),
      cursorStyle: localStorage.getItem('ddarmius_cursor') || 'block',
      cursorBlink: localStorage.getItem('ddarmius_blink') !== 'false',
    },
    sftp: {
      left: { hostId: 'local-shell', cwd: '~', entries: [] },
      right: { hostId: 'local-shell', cwd: '/tmp', entries: [] },
    },
    currentLineBuffer: '',
    wakeLock: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const escHtml = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  function toast(msg, isError = false) {
    const box = $('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function vibrate(ms = 8) {
    if (navigator.vibrate) {
      try { navigator.vibrate(ms); } catch (_) {}
    }
  }

  async function apiGet(url) {
    const res = await fetch(url, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function apiPost(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function formatBytes(n) {
    const b = Number(n || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
    return `${(b / 1073741824).toFixed(2)} GB`;
  }

  function osEmoji(icon, proto) {
    if (proto === 'local') return '💻';
    const k = (icon || '').toLowerCase();
    if (k.includes('ubuntu') || k.includes('debian')) return '🐧';
    if (k.includes('nas') || k.includes('qnap') || k.includes('synology')) return '🗄';
    if (k.includes('apple') || k.includes('mac') || k.includes('ios')) return '🍎';
    if (k.includes('win')) return '🪟';
    if (k.includes('router') || k.includes('mikrotik')) return '📡';
    return '🖥';
  }

  // -------------------------------------------------------------------------
  // Termius XAPK Scheme -> xterm.js ITheme Converter
  // -------------------------------------------------------------------------
  function schemeToXtermTheme(schemeName) {
    const sc = state.schemes[schemeName] || state.schemes['Termius Dark'] || {};
    const pal = sc.colorPaletteOverrides || [];
    return {
      background: sc.backgroundColor || '#141729',
      foreground: sc.foregroundColor || '#21b568',
      cursor: sc.cursorColor || '#21b568',
      cursorAccent: sc.backgroundColor || '#141729',
      selectionBackground: sc.selectionColor || 'rgba(33, 181, 104, 0.35)',
      black: pal[0] || '#343851',
      red: pal[1] || '#f24e50',
      green: pal[2] || '#008463',
      yellow: pal[3] || '#eca855',
      blue: pal[4] || '#08639f',
      magenta: pal[5] || '#c13282',
      cyan: pal[6] || '#2091f6',
      white: pal[7] || '#e2e3e8',
      brightBlack: pal[8] || '#8d91a5',
      brightRed: pal[9] || '#ff7375',
      brightGreen: pal[10] || '#3ed7be',
      brightYellow: pal[11] || '#fdc47d',
      brightBlue: pal[12] || '#6ba0c3',
      brightMagenta: pal[13] || '#ff7dc5',
      brightCyan: pal[14] || '#44a7ff',
      brightWhite: pal[15] || '#ffffff',
    };
  }

  // -------------------------------------------------------------------------
  // VisualViewport Soft-Keyboard Resizer (Crucial for iOS / iPadOS / Android!)
  // Keeps Extra-Keys bar & prompt strictly above the on-screen keyboard
  // -------------------------------------------------------------------------
  function setupVisualViewport() {
    const updateViewport = () => {
      const vv = window.visualViewport;
      const h = vv ? Math.round(vv.height) : window.innerHeight;
      document.documentElement.style.setProperty('--vvh', `${h}px`);
      const kbdOpen = vv ? (window.innerHeight - vv.height > 120) : false;
      document.body.classList.toggle('keyboard-open', kbdOpen);
      if (vv && vv.offsetTop > 0) {
        window.scrollTo(0, 0);
      }
      fitAllVisibleTerminals();
    };
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateViewport);
      window.visualViewport.addEventListener('scroll', updateViewport);
    }
    window.addEventListener('resize', updateViewport);
    window.addEventListener('orientationchange', () => setTimeout(updateViewport, 180));
    updateViewport();
  }

  // WakeLock so mobile screens don't kill active foreground monitoring
  async function requestTerminalWakeLock() {
    if ('wakeLock' in navigator && !state.wakeLock && state.sessions.size > 0) {
      try {
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
      } catch (_) {}
    }
  }

  // -------------------------------------------------------------------------
  // Modal Dialog Utility
  // -------------------------------------------------------------------------
  function openModal(title, bodyHtml, buttons = []) {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = bodyHtml;
    const footer = $('modalFooter');
    footer.innerHTML = '';
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.className = 'btn ' + (b.className || '');
      btn.textContent = b.label;
      btn.onclick = () => b.onClick && b.onClick();
      footer.appendChild(btn);
    });
    $('modalBackdrop').classList.add('open');
  }

  function closeModal() {
    $('modalBackdrop').classList.remove('open');
  }

  // -------------------------------------------------------------------------
  // Navigation & View Switching
  // -------------------------------------------------------------------------
  function switchView(viewName) {
    state.currentView = viewName;
    document.querySelectorAll('.view-panel').forEach((el) => {
      el.classList.toggle('active', el.id === `view-${viewName}`);
    });
    document.querySelectorAll('.nav-item, .mob-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    if (viewName === 'terminal') {
      requestAnimationFrame(() => {
        fitAllVisibleTerminals();
        focusActiveTerminal();
      });
    } else if (viewName === 'sftp') {
      populateSftpHostSelectors();
      loadSftpPane('left');
      loadSftpPane('right');
    } else if (viewName === 'knownhosts') {
      loadKnownHosts();
    }
  }

  // -------------------------------------------------------------------------
  // Hosts Vault Rendering & CRUD
  // -------------------------------------------------------------------------
  function renderHosts() {
    const badge = $('badgeHosts');
    badge.textContent = String(state.hosts.length);
    badge.style.display = state.hosts.length ? 'inline-block' : 'none';

    const groups = Array.from(new Set(state.hosts.map((h) => h.group_name || 'Servers'))).sort();
    const sel = $('hostGroupFilter');
    const curVal = sel.value;
    sel.innerHTML = '<option value="">전체 그룹</option>' +
      groups.map((g) => `<option value="${escHtml(g)}">${escHtml(g)}</option>`).join('');
    sel.value = curVal;

    const q = ($('hostSearchInput').value || '').trim().toLowerCase();
    const gf = sel.value;

    const filtered = state.hosts.filter((h) => {
      if (gf && (h.group_name || 'Servers') !== gf) return false;
      if (!q) return true;
      const hay = `${h.label} ${h.hostname} ${h.username} ${h.tags} ${h.group_name}`.toLowerCase();
      return hay.includes(q);
    });

    const grouped = {};
    filtered.forEach((h) => {
      const g = h.group_name || 'Servers';
      if (!grouped[g]) grouped[g] = [];
      grouped[g].push(h);
    });

    const container = $('hostsContainer');
    if (!filtered.length) {
      container.innerHTML = `<div class="empty-state"><h3>일치하는 호스트가 없습니다</h3><p>새 SSH/Telnet/Local 호스트를 추가해 보세요.</p></div>`;
      return;
    }

    container.innerHTML = Object.keys(grouped)
      .map((g) => {
        const cards = grouped[g]
          .map((h) => {
            const addr =
              h.protocol === 'local'
                ? 'Local PTY Shell'
                : `${h.username ? h.username + '@' : ''}${h.hostname}:${h.port || 22}`;
            const tags = (h.tags || '')
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
              .slice(0, 4)
              .map((t) => `<span class="tag-chip">${escHtml(t)}</span>`)
              .join('');
            return `
              <div class="host-card" data-connect-host="${escHtml(h.id)}">
                <div class="host-avatar">${osEmoji(h.os_icon, h.protocol)}</div>
                <div class="host-meta">
                  <div class="host-name">${escHtml(h.label)}</div>
                  <div class="host-addr">${escHtml(addr)}</div>
                  ${tags ? `<div class="host-tags">${tags}</div>` : ''}
                </div>
                <div class="host-card-actions">
                  <button class="btn btn-sm" data-sftp-host="${escHtml(h.id)}" title="SFTP 파일 열기">📂</button>
                  <button class="btn btn-sm" data-edit-host="${escHtml(h.id)}" title="호스트 편집">✎</button>
                </div>
              </div>
            `;
          })
          .join('');
        return `
          <div class="group-section">
            <div class="group-label"><span>📁</span> ${escHtml(g)} (${grouped[g].length})</div>
            <div class="host-grid">${cards}</div>
          </div>
        `;
      })
      .join('');

    container.querySelectorAll('[data-connect-host]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        connectHost(card.dataset.connectHost);
      });
    });
    container.querySelectorAll('[data-sftp-host]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.sftp.left.hostId = btn.dataset.sftpHost;
        state.sftp.left.cwd = '~';
        switchView('sftp');
      });
    });
    container.querySelectorAll('[data-edit-host]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const host = state.hosts.find((x) => x.id === btn.dataset.editHost);
        if (host) showHostModal(host);
      });
    });
  }

  function showHostModal(host = null) {
    const h = host || {
      id: '',
      label: '',
      protocol: 'ssh',
      hostname: '',
      port: 22,
      username: 'root',
      key_id: state.keys[0]?.id || '',
      group_name: 'Servers',
      tags: '',
      os_icon: 'linux',
      theme: '',
      startup_snippet_id: '',
      jump_host_id: '',
    };
    const keyOpts =
      `<option value="">선택 안 함 (비밀번호 또는 대화형 인증)</option>` +
      state.keys.map((k) => `<option value="${escHtml(k.id)}" ${h.key_id === k.id ? 'selected' : ''}>🔑 ${escHtml(k.label)} (${escHtml(k.key_type)})</option>`).join('');
    const themeOpts =
      `<option value="">기본 테마 사용 (${escHtml(state.prefs.theme)})</option>` +
      Object.keys(state.schemes).map((tn) => `<option value="${escHtml(tn)}" ${h.theme === tn ? 'selected' : ''}>${escHtml(tn)}</option>`).join('');
    const snipOpts =
      `<option value="">실행 안 함</option>` +
      state.snippets.map((s) => `<option value="${escHtml(s.id)}" ${h.startup_snippet_id === s.id ? 'selected' : ''}>⚡ ${escHtml(s.label)}</option>`).join('');
    const jumpOpts =
      `<option value="">직접 연결 (Jump Host 없음)</option>` +
      state.hosts
        .filter((x) => x.id !== h.id && x.protocol === 'ssh')
        .map((x) => `<option value="${escHtml(x.id)}" ${h.jump_host_id === x.id ? 'selected' : ''}>🔀 ${escHtml(x.label)} (${escHtml(x.hostname)})</option>`)
        .join('');

    const html = `
      <div class="form-row-2">
        <div class="form-row">
          <label>표시 이름 (Alias)</label>
          <input class="form-input" id="mhLabel" value="${escHtml(h.label)}" placeholder="예: Production Server" />
        </div>
        <div class="form-row">
          <label>프로토콜</label>
          <select class="form-input" id="mhProtocol">
            <option value="ssh" ${h.protocol === 'ssh' ? 'selected' : ''}>SSH</option>
            <option value="local" ${h.protocol === 'local' ? 'selected' : ''}>Local Shell (Gateway)</option>
            <option value="telnet" ${h.protocol === 'telnet' ? 'selected' : ''}>Telnet / TCP</option>
            <option value="mosh" ${h.protocol === 'mosh' ? 'selected' : ''}>Mosh (Mobile Shell)</option>
          </select>
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-row">
          <label>호스트 주소 (IP 또는 도메인)</label>
          <input class="form-input" id="mhHostname" value="${escHtml(h.hostname)}" placeholder="192.168.0.10" autocapitalize="off" />
        </div>
        <div class="form-row">
          <label>포트</label>
          <input type="number" class="form-input" id="mhPort" value="${escHtml(h.port || 22)}" />
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-row">
          <label>사용자 계정 (Username)</label>
          <input class="form-input" id="mhUser" value="${escHtml(h.username)}" placeholder="root / ubuntu" autocapitalize="off" />
        </div>
        <div class="form-row">
          <label>비밀번호 ${h.has_password ? '(저장됨 — 유지하려면 비워두세요)' : '(선택)'}</label>
          <input type="password" class="form-input" id="mhPass" placeholder="${h.has_password ? '••••••••' : '비워두면 터미널에서 직접 입력 가능'}" />
        </div>
      </div>
      <div class="form-row">
        <label>SSH Keychain 인증키</label>
        <select class="form-input" id="mhKey">${keyOpts}</select>
      </div>
      <div class="form-row-2">
        <div class="form-row">
          <label>그룹 폴더</label>
          <input class="form-input" id="mhGroup" value="${escHtml(h.group_name || 'Servers')}" />
        </div>
        <div class="form-row">
          <label>OS 아이콘</label>
          <select class="form-input" id="mhIcon">
            <option value="linux" ${h.os_icon === 'linux' ? 'selected' : ''}>🖥 Linux</option>
            <option value="ubuntu" ${h.os_icon === 'ubuntu' ? 'selected' : ''}>🐧 Ubuntu / Debian</option>
            <option value="nas" ${h.os_icon === 'nas' ? 'selected' : ''}>🗄 NAS (QNAP/Synology)</option>
            <option value="apple" ${h.os_icon === 'apple' ? 'selected' : ''}>🍎 macOS / Apple</option>
            <option value="windows" ${h.os_icon === 'windows' ? 'selected' : ''}>🪟 Windows OpenSSH</option>
            <option value="router" ${h.os_icon === 'router' ? 'selected' : ''}>📡 Router / Switch</option>
          </select>
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-row">
          <label>전용 컬러 테마</label>
          <select class="form-input" id="mhTheme">${themeOpts}</select>
        </div>
        <div class="form-row">
          <label>접속 직후 자동 실행 스니펫</label>
          <select class="form-input" id="mhSnippet">${snipOpts}</select>
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-row">
          <label>ProxyJump 경유 호스트 (Host Chaining)</label>
          <select class="form-input" id="mhJump">${jumpOpts}</select>
        </div>
        <div class="form-row">
          <label>태그 (쉼표 구분)</label>
          <input class="form-input" id="mhTags" value="${escHtml(h.tags || '')}" placeholder="prod,docker,web" />
        </div>
      </div>
    `;

    const buttons = [];
    if (host && host.id && host.id !== 'local-shell') {
      buttons.push({
        label: '삭제',
        className: 'btn-danger',
        onClick: async () => {
          if (!confirm(`'${host.label}' 호스트를 삭제할까요?`)) return;
          await apiPost('/api/hosts/delete', { id: host.id });
          closeModal();
          await refreshBootstrap();
          toast('호스트가 삭제되었습니다.');
        },
      });
    }
    buttons.push({ label: '취소', onClick: closeModal });
    buttons.push({
      label: host ? '저장' : '추가 및 연결',
      className: 'btn-primary',
      onClick: async () => {
        const pwVal = $('mhPass').value;
        const payload = {
          id: h.id,
          label: $('mhLabel').value.trim() || $('mhHostname').value.trim(),
          protocol: $('mhProtocol').value,
          hostname: $('mhHostname').value.trim() || 'localhost',
          port: parseInt($('mhPort').value || '22', 10),
          username: $('mhUser').value.trim(),
          password: pwVal === '' && h.has_password ? '__KEEP__' : pwVal,
          key_id: $('mhKey').value,
          group_name: $('mhGroup').value.trim() || 'Servers',
          os_icon: $('mhIcon').value,
          theme: $('mhTheme').value,
          startup_snippet_id: $('mhSnippet').value,
          jump_host_id: $('mhJump').value,
          tags: $('mhTags').value.trim(),
        };
        const res = await apiPost('/api/hosts', payload);
        closeModal();
        await refreshBootstrap();
        toast('호스트가 저장되었습니다.');
        if (!host) connectHost(res.id);
      },
    });
    openModal(host ? '호스트 편집' : '새 호스트 추가', html, buttons);
  }

  // -------------------------------------------------------------------------
  // Terminal Session Engine (xterm.js + Persistent PTY WebSocket + Pinch Zoom)
  // -------------------------------------------------------------------------
  async function connectHost(hostId) {
    try {
      const res = await apiPost('/api/sessions', { host_id: hostId, cols: 100, rows: 30 });
      await attachOrCreateClientSession(res.session);
      switchView('terminal');
      requestTerminalWakeLock();
    } catch (err) {
      toast(`연결 실패: ${err.message}`, true);
    }
  }

  async function quickConnectCommand(rawStr) {
    const s = (rawStr || '').trim();
    if (!s) return;
    if (s.toLowerCase() === 'local' || s.toLowerCase() === 'bash') {
      return connectHost('local-shell');
    }
    // Parse: [ssh|telnet] [user@]host[:port] [-p port]
    let protocol = 'ssh';
    let tokens = s.split(/\s+/);
    if (tokens[0].toLowerCase() === 'ssh' || tokens[0].toLowerCase() === 'telnet' || tokens[0].toLowerCase() === 'mosh') {
      protocol = tokens.shift().toLowerCase();
    }
    let port = protocol === 'telnet' ? 23 : 22;
    let target = '';
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === '-p' && tokens[i + 1]) {
        port = parseInt(tokens[i + 1], 10) || port;
        i++;
      } else if (!tokens[i].startsWith('-') && !target) {
        target = tokens[i];
      }
    }
    if (!target) return toast('접속할 호스트 주소를 입력하세요.', true);

    let username = '';
    let hostname = target;
    if (target.includes('@')) {
      const idx = target.lastIndexOf('@');
      username = target.slice(0, idx);
      hostname = target.slice(idx + 1);
    }
    if (hostname.includes(':') && !hostname.startsWith('[')) {
      const parts = hostname.split(':');
      hostname = parts[0];
      port = parseInt(parts[1], 10) || port;
    }

    try {
      const res = await apiPost('/api/sessions', {
        protocol,
        hostname,
        port,
        username,
        key_id: state.keys[0]?.id || '',
        cols: 100,
        rows: 30,
      });
      await attachOrCreateClientSession(res.session);
      switchView('terminal');
      $('quickConnectInput').value = '';
    } catch (err) {
      toast(`빠른 연결 실패: ${err.message}`, true);
    }
  }

  async function attachOrCreateClientSession(meta) {
    let cs = state.sessions.get(meta.id);
    if (!cs) {
      const themeName = meta.host?.theme || state.prefs.theme;
      const term = new window.Terminal({
        fontFamily: state.prefs.fontFamily,
        fontSize: state.prefs.fontSize,
        cursorStyle: state.prefs.cursorStyle,
        cursorBlink: state.prefs.cursorBlink,
        theme: schemeToXtermTheme(themeName),
        allowProposedApi: true,
        scrollback: 5000,
        macOptionIsMeta: true,
        rightClickSelectsWord: true,
      });

      const fitAddon = new window.FitAddon.FitAddon();
      const linksAddon = new window.WebLinksAddon.WebLinksAddon();
      const searchAddon = new window.SearchAddon.SearchAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(linksAddon);
      term.loadAddon(searchAddon);

      const paneEl = document.createElement('div');
      paneEl.className = 'term-pane';
      paneEl.dataset.sid = meta.id;
      paneEl.innerHTML = `
        <div class="pane-header">
          <span>${osEmoji(meta.host?.os_icon, meta.host?.protocol)} <strong>${escHtml(meta.title)}</strong></span>
          <span class="pane-status" id="pstat-${escHtml(meta.id)}">연결 중...</span>
        </div>
        <div class="xterm-mount"></div>
      `;
      const mountEl = paneEl.querySelector('.xterm-mount');
      paneEl.addEventListener('mousedown', () => setFocusedSession(meta.id));
      paneEl.addEventListener('touchstart', () => setFocusedSession(meta.id), { passive: true });

      // Pinch-to-Zoom font size on iPadOS / iOS / Android touchscreens
      setupPinchZoom(mountEl);

      cs = {
        id: meta.id,
        meta,
        term,
        fitAddon,
        searchAddon,
        paneEl,
        mountEl,
        mounted: false,
        ws: null,
        alive: meta.alive !== false,
        reconnectTimer: null,
        themeName,
      };

      // Handle user keystrokes (including latched CTRL / ALT from mobile touch bar & Broadcast mode)
      term.onData((data) => {
        let out = data;
        if (state.ctrlLatched && out.length === 1) {
          const code = out.toUpperCase().charCodeAt(0);
          if (code >= 64 && code <= 95) {
            out = String.fromCharCode(code - 64);
          }
          setCtrlLatch(false);
        } else if (state.altLatched) {
          out = '\x1b' + out;
          setAltLatch(false);
        }
        updateAutocompleteFromInput(out);
        sendTerminalInput(cs.id, out);
      });

      // Windows / Linux Ctrl+Shift+C & Ctrl+Shift+V + Right-Click Paste convenience
      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type === 'keydown') {
          if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.code === 'KeyF') {
            toggleSearchBox(true);
            return false;
          }
          if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC' && term.hasSelection()) {
            navigator.clipboard?.writeText(term.getSelection());
            return false;
          }
        }
        return true;
      });

      state.sessions.set(meta.id, cs);
      openSessionWebSocket(cs);
    }

    if (!state.activeSessionId) {
      state.activeSessionId = meta.id;
    } else if (state.splitSessionId !== null && state.activeSessionId !== meta.id) {
      state.splitSessionId = meta.id;
    } else {
      state.activeSessionId = meta.id;
    }
    state.focusedSessionId = meta.id;
    renderSessionTabs();
    renderTerminalPanes();
  }

  function openSessionWebSocket(cs) {
    if (cs.ws && (cs.ws.readyState === WebSocket.OPEN || cs.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const cols = cs.term.cols || 100;
    const rows = cs.term.rows || 30;
    const wsUrl = `${proto}//${location.host}/ws/terminal?session_id=${encodeURIComponent(cs.id)}&cols=${cols}&rows=${rows}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    cs.ws = ws;

    const setStatus = (txt) => {
      const el = document.getElementById(`pstat-${cs.id}`);
      if (el) el.textContent = txt;
    };

    ws.onopen = () => {
      setStatus(`${cs.term.cols}×${cs.term.rows} · 실시간 연결됨`);
      fitPane(cs);
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        cs.term.write(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'exit') {
            cs.alive = false;
            setStatus(`세션 종료됨 (코드 ${msg.code})`);
            cs.term.writeln(`\r\n\x1b[38;5;203m[세션이 종료되었습니다. 탭 닫기(✕) 또는 Enter로 새 연결]\x1b[0m`);
            renderSessionTabs();
          } else if (msg.type === 'meta' && msg.session) {
            cs.meta = msg.session;
            renderSessionTabs();
          }
        } catch (_) {
          cs.term.write(ev.data);
        }
      }
    };

    ws.onclose = () => {
      if (cs.alive && state.sessions.has(cs.id)) {
        setStatus('네트워크 재연결 대기 중...');
        clearTimeout(cs.reconnectTimer);
        cs.reconnectTimer = setTimeout(() => {
          cs.term.reset();
          openSessionWebSocket(cs);
        }, 1800);
      }
    };
  }

  function sendTerminalInput(sessionId, dataStr) {
    if (state.broadcastMode) {
      const visibleIds = [state.activeSessionId, state.splitSessionId].filter(Boolean);
      const targets = visibleIds.length > 1 ? visibleIds : Array.from(state.sessions.keys());
      targets.forEach((id) => {
        const s = state.sessions.get(id);
        if (s && s.ws && s.ws.readyState === WebSocket.OPEN) {
          s.ws.send(new TextEncoder().encode(dataStr));
        }
      });
      return;
    }
    const cs = state.sessions.get(sessionId);
    if (cs && cs.ws && cs.ws.readyState === WebSocket.OPEN) {
      cs.ws.send(new TextEncoder().encode(dataStr));
    }
  }

  function fitPane(cs) {
    if (!cs || !cs.mounted) return;
    try {
      cs.fitAddon.fit();
      if (cs.ws && cs.ws.readyState === WebSocket.OPEN) {
        cs.ws.send(JSON.stringify({ type: 'resize', cols: cs.term.cols, rows: cs.term.rows }));
        const el = document.getElementById(`pstat-${cs.id}`);
        if (el && cs.alive) el.textContent = `${cs.term.cols}×${cs.term.rows} · 실시간 연결됨`;
      }
    } catch (_) {}
  }

  function fitAllVisibleTerminals() {
    [state.activeSessionId, state.splitSessionId].filter(Boolean).forEach((id) => {
      const cs = state.sessions.get(id);
      if (cs) fitPane(cs);
    });
  }

  function focusActiveTerminal() {
    const id = state.focusedSessionId || state.activeSessionId;
    const cs = id ? state.sessions.get(id) : null;
    if (cs && cs.mounted) {
      cs.term.focus();
    }
  }

  function setFocusedSession(id) {
    state.focusedSessionId = id;
    document.querySelectorAll('.term-pane').forEach((el) => {
      el.classList.toggle('focused', el.dataset.sid === id);
    });
  }

  function renderSessionTabs() {
    const count = state.sessions.size;
    const badge = $('badgeSessions');
    badge.textContent = String(count);
    badge.style.display = count > 0 ? 'inline-block' : 'none';

    const tabsEl = $('sessionTabs');
    tabsEl.innerHTML = '';
    state.sessions.forEach((cs) => {
      const isShown = cs.id === state.activeSessionId || cs.id === state.splitSessionId;
      const tab = document.createElement('div');
      tab.className = 'session-tab' + (isShown ? ' active' : '');
      tab.innerHTML = `
        <span class="${cs.alive ? 'dot-alive' : 'dot-dead'}"></span>
        <span>${escHtml(cs.meta.title)}</span>
        <button class="tab-close" title="세션 종료">✕</button>
      `;
      tab.addEventListener('click', (e) => {
        if (e.target.closest('.tab-close')) return;
        if (state.splitSessionId && state.activeSessionId && cs.id !== state.activeSessionId) {
          state.splitSessionId = cs.id;
        } else {
          state.activeSessionId = cs.id;
        }
        state.focusedSessionId = cs.id;
        switchView('terminal');
        renderSessionTabs();
        renderTerminalPanes();
      });
      tab.querySelector('.tab-close').addEventListener('click', async (e) => {
        e.stopPropagation();
        await closeSession(cs.id);
      });
      tabsEl.appendChild(tab);
    });
  }

  function renderTerminalPanes() {
    const wrap = $('terminalPanes');
    const empty = $('terminalEmptyState');
    wrap.classList.toggle('split-vertical', window.innerWidth < 760 && !!state.splitSessionId);

    // Detach existing panes without destroying xterm DOM
    Array.from(wrap.children).forEach((ch) => {
      if (ch !== empty) ch.remove();
    });

    const visibleIds = [];
    if (state.activeSessionId && state.sessions.has(state.activeSessionId)) {
      visibleIds.push(state.activeSessionId);
    }
    if (
      state.splitSessionId &&
      state.splitSessionId !== state.activeSessionId &&
      state.sessions.has(state.splitSessionId)
    ) {
      visibleIds.push(state.splitSessionId);
    }

    if (!visibleIds.length) {
      empty.style.display = 'block';
      return;
    }
    empty.style.display = 'none';

    visibleIds.forEach((id) => {
      const cs = state.sessions.get(id);
      wrap.appendChild(cs.paneEl);
      if (!cs.mounted) {
        cs.term.open(cs.mountEl);
        cs.mounted = true;
      }
      cs.paneEl.classList.toggle('focused', (state.focusedSessionId || state.activeSessionId) === id);
    });

    requestAnimationFrame(() => {
      fitAllVisibleTerminals();
      focusActiveTerminal();
    });
  }

  async function closeSession(sid) {
    const cs = state.sessions.get(sid);
    if (cs) {
      clearTimeout(cs.reconnectTimer);
      cs.alive = false;
      try { cs.ws?.close(); } catch (_) {}
      try { cs.term?.dispose(); } catch (_) {}
      state.sessions.delete(sid);
    }
    try { await apiPost('/api/sessions/kill', { id: sid }); } catch (_) {}

    const remaining = Array.from(state.sessions.keys());
    if (state.activeSessionId === sid) {
      state.activeSessionId = state.splitSessionId || remaining[0] || null;
      if (state.splitSessionId === state.activeSessionId) state.splitSessionId = null;
    }
    if (state.splitSessionId === sid) {
      state.splitSessionId = null;
    }
    state.focusedSessionId = state.activeSessionId;
    renderSessionTabs();
    renderTerminalPanes();
  }

  function setupPinchZoom(el) {
    let startDist = 0;
    let startSize = state.prefs.fontSize;
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        startDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        startSize = state.prefs.fontSize;
      }
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && startDist > 0) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const next = Math.max(10, Math.min(26, Math.round(startSize * (dist / startDist))));
        if (next !== state.prefs.fontSize) {
          applyTypographyPrefs({ fontSize: next });
        }
      }
    }, { passive: true });
  }

  // -------------------------------------------------------------------------
  // Termius Extended Touch Keyboard & Smart Command Autocomplete Bar
  // -------------------------------------------------------------------------
  function setCtrlLatch(on) {
    state.ctrlLatched = on;
    $('ekCtrl').classList.toggle('latched', on);
  }
  function setAltLatch(on) {
    state.altLatched = on;
    $('ekAlt').classList.toggle('latched', on);
  }

  function setupExtraKeys() {
    const panel = $('extraKeysPanel');
    panel.classList.toggle('hidden', !state.extraKeysVisible);

    panel.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      // Prevent virtual keyboard on iOS/Android from losing focus when tapping toolbar!
      if (btn.dataset.ek !== 'kbd' && btn.dataset.ek !== 'paste') {
        e.preventDefault();
      }
      vibrate(8);

      const targetId = state.focusedSessionId || state.activeSessionId;
      if (!targetId && btn.dataset.ek !== 'kbd') return;

      if (btn.dataset.seq) {
        sendTerminalInput(targetId, btn.dataset.seq);
        focusActiveTerminal();
        return;
      }
      if (btn.dataset.ctrl) {
        const code = btn.dataset.ctrl.toUpperCase().charCodeAt(0) - 64;
        sendTerminalInput(targetId, String.fromCharCode(code));
        focusActiveTerminal();
        return;
      }

      const ek = btn.dataset.ek;
      const seqMap = {
        esc: '\x1b',
        tab: '\t',
        up: '\x1b[A',
        down: '\x1b[B',
        left: '\x1b[D',
        right: '\x1b[C',
        home: '\x1b[H',
        end: '\x1b[F',
        pgup: '\x1b[5~',
        pgdn: '\x1b[6~',
      };
      if (seqMap[ek]) {
        sendTerminalInput(targetId, seqMap[ek]);
        focusActiveTerminal();
      } else if (ek === 'ctrl') {
        setCtrlLatch(!state.ctrlLatched);
      } else if (ek === 'alt') {
        setAltLatch(!state.altLatched);
      } else if (ek === 'copy') {
        const cs = state.sessions.get(targetId);
        const sel = cs?.term.getSelection();
        if (sel) {
          navigator.clipboard?.writeText(sel);
          toast('선택 영역이 복사되었습니다.');
        } else {
          toast('터미널에서 복사할 텍스트를 먼저 드래그하세요.');
        }
      } else if (ek === 'paste') {
        if (navigator.clipboard?.readText) {
          navigator.clipboard.readText().then((txt) => {
            if (txt) sendTerminalInput(targetId, txt);
            focusActiveTerminal();
          }).catch(() => promptPasteFallback(targetId));
        } else {
          promptPasteFallback(targetId);
        }
      } else if (ek === 'kbd') {
        const cs = state.sessions.get(targetId);
        if (cs?.term?.textarea) {
          if (document.activeElement === cs.term.textarea) {
            cs.term.textarea.blur();
          } else {
            cs.term.focus();
          }
        }
      }
    });
  }

  function promptPasteFallback(targetId) {
    const txt = prompt('터미널에 붙여넣을 텍스트를 입력하세요:');
    if (txt) sendTerminalInput(targetId, txt);
  }

  function updateAutocompleteFromInput(ch) {
    if (ch === '\r' || ch === '\n' || ch === '\x03') {
      state.currentLineBuffer = '';
    } else if (ch === '\x7f' || ch === '\b') {
      state.currentLineBuffer = state.currentLineBuffer.slice(0, -1);
    } else if (ch.length === 1 && ch >= ' ') {
      state.currentLineBuffer += ch;
    }
    renderAutocompleteBar();
  }

  function renderAutocompleteBar() {
    const strip = $('autocompleteStrip');
    const prefix = state.currentLineBuffer.trim();
    const allCmds = [
      ...state.snippets.map((s) => ({ label: `⚡ ${s.label}`, cmd: s.script, enter: !!s.auto_enter })),
      ...state.dictionary.map((d) => ({ label: d.command, cmd: d.command + ' ', enter: false })),
    ];
    const matches = prefix
      ? allCmds.filter((x) => x.cmd.toLowerCase().startsWith(prefix.toLowerCase())).slice(0, 12)
      : allCmds.slice(0, 14);

    strip.innerHTML = matches
      .map(
        (m, idx) =>
          `<button class="ac-chip" data-ac-idx="${idx}">${escHtml(m.label)}</button>`
      )
      .join('');

    strip.querySelectorAll('.ac-chip').forEach((chip) => {
      chip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(6);
        const item = matches[Number(chip.dataset.acIdx)];
        const sid = state.focusedSessionId || state.activeSessionId;
        if (!item || !sid) return;
        let toSend = item.cmd;
        if (prefix && item.cmd.toLowerCase().startsWith(prefix.toLowerCase())) {
          toSend = item.cmd.slice(prefix.length);
        }
        sendTerminalInput(sid, toSend + (item.enter ? '\r' : ''));
        state.currentLineBuffer = item.enter ? '' : item.cmd;
        renderAutocompleteBar();
        focusActiveTerminal();
      });
    });
  }

  // -------------------------------------------------------------------------
  // Right Side Dock (Snippets / Quick Files / Theme Switcher)
  // -------------------------------------------------------------------------
  function renderSideDock() {
    const dock = $('sideDock');
    dock.classList.toggle('open', state.dockOpen);
    document.querySelectorAll('.dock-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.dock === state.dockTab);
    });
    const body = $('dockBody');
    if (state.dockTab === 'snippets') {
      body.innerHTML = state.snippets
        .map(
          (s) => `
          <div class="item-card" style="padding:10px;margin-bottom:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong style="font-size:12.5px;">${escHtml(s.label)}</strong>
              <button class="btn btn-primary btn-sm" data-run-snip="${escHtml(s.id)}">▶ 실행</button>
            </div>
            <div class="code-preview" style="font-size:11px;padding:6px;">${escHtml(s.script)}</div>
          </div>`
        )
        .join('');
      body.querySelectorAll('[data-run-snip]').forEach((btn) => {
        btn.onclick = () => runSnippet(btn.dataset.runSnip);
      });
    } else if (state.dockTab === 'quicksftp') {
      const sid = state.focusedSessionId || state.activeSessionId;
      const cs = sid ? state.sessions.get(sid) : null;
      const hid = cs?.meta?.host?.id || 'local-shell';
      body.innerHTML = `
        <div style="display:flex;gap:6px;margin-bottom:8px;">
          <button class="btn btn-sm" id="dockOpenFullSftp" style="flex:1;">📂 전체 Dual SFTP 열기</button>
          <label class="btn btn-primary btn-sm" style="cursor:pointer;">
            ⬆ 즉시 업로드
            <input type="file" id="dockQuickUpload" multiple style="display:none;" />
          </label>
        </div>
        <div id="dockFileList" style="font-size:12px;color:var(--text-muted);">불러오는 중...</div>
      `;
      $('dockOpenFullSftp').onclick = () => {
        state.sftp.left.hostId = hid;
        switchView('sftp');
      };
      $('dockQuickUpload').onchange = async (ev) => {
        await uploadFilesToHost(hid, '~', ev.target.files);
        loadDockFiles(hid);
      };
      loadDockFiles(hid);
    } else if (state.dockTab === 'appearance') {
      body.innerHTML = Object.keys(state.schemes)
        .map(
          (name) => `
          <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 9px;border-radius:7px;cursor:pointer;margin-bottom:4px;background:${state.prefs.theme === name ? 'var(--bg-4)' : 'var(--bg-1)'};" data-quick-theme="${escHtml(name)}">
            <span style="font-size:12.5px;">${escHtml(name)}</span>
            <span style="width:16px;height:16px;border-radius:4px;background:${escHtml(state.schemes[name].backgroundColor)};border:2px solid ${escHtml(state.schemes[name].foregroundColor)};"></span>
          </div>`
        )
        .join('');
      body.querySelectorAll('[data-quick-theme]').forEach((el) => {
        el.onclick = () => {
          applyTheme(el.dataset.quickTheme);
          renderSideDock();
        };
      });
    }
  }

  async function loadDockFiles(hostId) {
    const box = $('dockFileList');
    if (!box) return;
    try {
      const data = await apiGet(`/api/sftp/list?host_id=${encodeURIComponent(hostId)}&path=~`);
      box.innerHTML =
        `<div style="margin-bottom:6px;font-family:monospace;color:#3ed7be;">${escHtml(data.cwd)}</div>` +
        data.entries
          .slice(0, 30)
          .map(
            (f) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 4px;border-bottom:1px solid var(--border);">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;">${f.is_dir ? '📁' : '📄'} ${escHtml(f.name)}</span>
              ${!f.is_dir ? `<a href="/api/sftp/download?host_id=${encodeURIComponent(hostId)}&path=${encodeURIComponent(f.path)}" style="color:var(--green);text-decoration:none;font-weight:700;">⬇</a>` : ''}
            </div>`
          )
          .join('');
    } catch (err) {
      box.textContent = `파일 조회 불가: ${err.message}`;
    }
  }

  // -------------------------------------------------------------------------
  // Dual-Pane SFTP Browser (with iOS Share Sheet & Remote Editor)
  // -------------------------------------------------------------------------
  function populateSftpHostSelectors() {
    ['Left', 'Right'].forEach((side) => {
      const key = side.toLowerCase();
      const sel = $(`sftpHost${side}`);
      const opts = state.hosts
        .filter((h) => h.protocol === 'ssh' || h.protocol === 'local')
        .map((h) => `<option value="${escHtml(h.id)}">${osEmoji(h.os_icon, h.protocol)} ${escHtml(h.label)}</option>`)
        .join('');
      sel.innerHTML = opts;
      if (state.hosts.some((h) => h.id === state.sftp[key].hostId)) {
        sel.value = state.sftp[key].hostId;
      } else if (state.hosts[0]) {
        state.sftp[key].hostId = state.hosts[0].id;
        sel.value = state.hosts[0].id;
      }
    });
  }

  async function loadSftpPane(side, targetPath) {
    const pane = state.sftp[side];
    const Cap = side === 'left' ? 'Left' : 'Right';
    const listEl = $(`sftpList${Cap}`);
    const pathInput = $(`sftpPath${Cap}`);
    const reqPath = targetPath !== undefined ? targetPath : pathInput.value || pane.cwd || '~';
    listEl.innerHTML = `<div style="padding:18px;color:var(--text-muted);">불러오는 중...</div>`;

    try {
      const data = await apiGet(`/api/sftp/list?host_id=${encodeURIComponent(pane.hostId)}&path=${encodeURIComponent(reqPath)}`);
      pane.cwd = data.cwd;
      pane.entries = data.entries || [];
      pathInput.value = data.cwd;

      if (!pane.entries.length) {
        listEl.innerHTML = `<div style="padding:18px;color:var(--text-muted);">빈 폴더입니다 (여기로 파일을 드래그하여 업로드 가능)</div>`;
        return;
      }

      listEl.innerHTML = pane.entries
        .map(
          (f, idx) => `
          <div class="sftp-row" data-idx="${idx}">
            <span>${f.is_dir ? '📁' : '📄'}</span>
            <span class="sftp-name">${escHtml(f.name)}</span>
            <span class="sftp-size">${f.is_dir ? '' : formatBytes(f.size)}</span>
            <div class="sftp-actions">
              ${!f.is_dir ? `<button class="btn btn-sm" data-act="edit" data-idx="${idx}" title="텍스트 편집">✎</button>` : ''}
              <a class="btn btn-sm" href="/api/sftp/download?host_id=${encodeURIComponent(pane.hostId)}&path=${encodeURIComponent(f.path)}&zip=${f.is_dir ? '1' : '0'}" title="파일 다운로드" style="text-decoration:none;">⬇</a>
              ${isIOS && !f.is_dir ? `<button class="btn btn-sm" data-act="share" data-idx="${idx}" title="iOS 공유/파일앱">📤</button>` : ''}
              <button class="btn btn-sm btn-danger" data-act="del" data-idx="${idx}" title="삭제">✕</button>
            </div>
          </div>`
        )
        .join('');

      listEl.querySelectorAll('.sftp-row').forEach((row) => {
        row.addEventListener('dblclick', () => {
          const item = pane.entries[Number(row.dataset.idx)];
          if (item?.is_dir) loadSftpPane(side, item.path);
        });
        row.addEventListener('click', (e) => {
          if (e.target.closest('button') || e.target.closest('a')) return;
          const item = pane.entries[Number(row.dataset.idx)];
          if (item?.is_dir) loadSftpPane(side, item.path);
        });
      });

      listEl.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const item = pane.entries[Number(btn.dataset.idx)];
          if (!item) return;
          const act = btn.dataset.act;
          if (act === 'edit') {
            await openRemoteFileEditor(pane.hostId, item.path);
          } else if (act === 'share') {
            await shareRemoteFileIOS(pane.hostId, item);
          } else if (act === 'del') {
            if (!confirm(`'${item.name}' 항목을 삭제할까요?`)) return;
            await apiPost('/api/sftp/delete', { host_id: pane.hostId, path: item.path });
            toast('삭제 완료');
            loadSftpPane(side, pane.cwd);
          }
        });
      });
    } catch (err) {
      listEl.innerHTML = `<div style="padding:18px;color:var(--red);">SFTP 오류: ${escHtml(err.message)}</div>`;
    }
  }

  async function uploadFilesToHost(hostId, destDir, fileList) {
    if (!fileList || !fileList.length) return;
    for (const file of Array.from(fileList)) {
      toast(`업로드 중: ${file.name}...`);
      const url = `/api/sftp/upload?host_id=${encodeURIComponent(hostId)}&dir=${encodeURIComponent(destDir)}&name=${encodeURIComponent(file.name)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'X-Filename': encodeURIComponent(file.name) },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '업로드 실패');
    }
    toast(`${fileList.length}개 파일 업로드 완료!`);
  }

  async function shareRemoteFileIOS(hostId, item) {
    try {
      const res = await fetch(`/api/sftp/download?host_id=${encodeURIComponent(hostId)}&path=${encodeURIComponent(item.path)}`);
      const blob = await res.blob();
      const file = new File([blob], item.name, { type: blob.type || 'application/octet-stream' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: item.name });
      } else {
        window.location.href = `/api/sftp/download?host_id=${encodeURIComponent(hostId)}&path=${encodeURIComponent(item.path)}`;
      }
    } catch (_) {}
  }

  async function openRemoteFileEditor(hostId, filePath) {
    const data = await apiGet(`/api/sftp/read?host_id=${encodeURIComponent(hostId)}&path=${encodeURIComponent(filePath)}`);
    openModal(
      `파일 편집 — ${filePath}`,
      `<textarea class="form-input" id="remoteEditorArea" style="min-height:340px;font-family:'JetBrainsMono NF',monospace;font-size:12.5px;line-height:1.45;">${escHtml(data.content)}</textarea>`,
      [
        { label: '취소', onClick: closeModal },
        {
          label: '저장 (원격 반영)',
          className: 'btn-primary',
          onClick: async () => {
            await apiPost('/api/sftp/write', {
              host_id: hostId,
              path: filePath,
              content: $('remoteEditorArea').value,
            });
            closeModal();
            toast('파일이 저장되었습니다.');
          },
        },
      ]
    );
  }

  function setupSftpEvents() {
    ['Left', 'Right'].forEach((Cap) => {
      const side = Cap.toLowerCase();
      $(`sftpHost${Cap}`).onchange = (e) => {
        state.sftp[side].hostId = e.target.value;
        loadSftpPane(side, '~');
      };
      $(`sftpGo${Cap}`).onclick = () => loadSftpPane(side, $(`sftpPath${Cap}`).value);
      $(`sftpPath${Cap}`).onkeydown = (e) => {
        if (e.key === 'Enter') loadSftpPane(side, $(`sftpPath${Cap}`).value);
      };
      $(`sftpRefresh${Cap}`).onclick = () => loadSftpPane(side, state.sftp[side].cwd);
      $(`sftpUp${Cap}`).onclick = () => {
        const cur = state.sftp[side].cwd || '/';
        const parent = cur === '/' ? '/' : cur.replace(/\/[^/]+\/?$/, '') || '/';
        loadSftpPane(side, parent);
      };
      $(`sftpMkdir${Cap}`).onclick = async () => {
        const name = prompt('새 폴더 이름:');
        if (!name) return;
        const full = (state.sftp[side].cwd.replace(/\/$/, '') || '') + '/' + name;
        await apiPost('/api/sftp/mkdir', { host_id: state.sftp[side].hostId, path: full });
        loadSftpPane(side, state.sftp[side].cwd);
      };
      $(`sftpUpload${Cap}`).onchange = async (e) => {
        try {
          await uploadFilesToHost(state.sftp[side].hostId, state.sftp[side].cwd, e.target.files);
          loadSftpPane(side, state.sftp[side].cwd);
        } catch (err) {
          toast(err.message, true);
        }
        e.target.value = '';
      };

      // Drag & drop upload from Windows Explorer / iPadOS Split-View Files App
      const paneEl = $(`sftpPane${Cap}`);
      paneEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        paneEl.classList.add('drag-over');
      });
      paneEl.addEventListener('dragleave', () => paneEl.classList.remove('drag-over'));
      paneEl.addEventListener('drop', async (e) => {
        e.preventDefault();
        paneEl.classList.remove('drag-over');
        if (e.dataTransfer?.files?.length) {
          try {
            await uploadFilesToHost(state.sftp[side].hostId, state.sftp[side].cwd, e.dataTransfer.files);
            loadSftpPane(side, state.sftp[side].cwd);
          } catch (err) {
            toast(err.message, true);
          }
        }
      });
    });
  }

  // -------------------------------------------------------------------------
  // Snippets, Keychain, Port Forwarding, Known Hosts, Themes
  // -------------------------------------------------------------------------
  function runSnippet(snipId) {
    const s = state.snippets.find((x) => x.id === snipId);
    if (!s) return;
    const sid = state.focusedSessionId || state.activeSessionId;
    if (!sid) {
      toast('먼저 실행할 터미널 세션을 열어주세요.', true);
      return;
    }
    sendTerminalInput(sid, s.script + (s.auto_enter ? '\r' : ''));
    switchView('terminal');
    toast(`스니펫 전송됨: ${s.label}`);
  }

  function renderSnippets() {
    const grid = $('snippetsGrid');
    grid.innerHTML = state.snippets
      .map(
        (s) => `
        <div class="item-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <strong>${escHtml(s.label)}</strong>
              <span class="tag-chip" style="margin-left:6px;">${escHtml(s.category)}</span>
            </div>
            <div style="display:flex;gap:5px;">
              <button class="btn btn-primary btn-sm" data-snip-run="${escHtml(s.id)}">▶ 터미널 전송</button>
              <button class="btn btn-sm btn-danger" data-snip-del="${escHtml(s.id)}">✕</button>
            </div>
          </div>
          <div class="code-preview">${escHtml(s.script)}</div>
        </div>`
      )
      .join('');

    grid.querySelectorAll('[data-snip-run]').forEach((b) => {
      b.onclick = () => runSnippet(b.dataset.snipRun);
    });
    grid.querySelectorAll('[data-snip-del]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/api/snippets/delete', { id: b.dataset.snipDel });
        await refreshBootstrap();
      };
    });
  }

  function showSnippetModal() {
    openModal(
      '새 스니펫 추가',
      `
      <div class="form-row-2">
        <div class="form-row"><label>스니펫 이름</label><input class="form-input" id="msLabel" placeholder="예: Nginx 재시작" /></div>
        <div class="form-row"><label>카테고리</label><input class="form-input" id="msCat" value="General" /></div>
      </div>
      <div class="form-row">
        <label>실행할 명령어 스크립트</label>
        <textarea class="form-input" id="msScript" rows="4" style="font-family:monospace;" placeholder="sudo systemctl restart nginx && sudo systemctl status nginx"></textarea>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
        <input type="checkbox" id="msEnter" checked /> 전송 후 자동으로 Enter 실행
      </label>
      `,
      [
        { label: '취소', onClick: closeModal },
        {
          label: '저장',
          className: 'btn-primary',
          onClick: async () => {
            await apiPost('/api/snippets', {
              label: $('msLabel').value.trim(),
              category: $('msCat').value.trim(),
              script: $('msScript').value,
              auto_enter: $('msEnter').checked,
            });
            closeModal();
            await refreshBootstrap();
            toast('스니펫이 추가되었습니다.');
          },
        },
      ]
    );
  }

  function renderKeys() {
    const grid = $('keysGrid');
    grid.innerHTML = state.keys
      .map(
        (k) => `
        <div class="item-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <strong>🔑 ${escHtml(k.label)}</strong>
              <span class="tag-chip" style="margin-left:6px;">${escHtml(k.key_type.toUpperCase())}</span>
            </div>
            <div style="display:flex;gap:5px;">
              <button class="btn btn-sm" data-key-copy="${escHtml(k.id)}">공개키 복사</button>
              <button class="btn btn-sm btn-blue" data-key-push="${escHtml(k.id)}">서버에 등록</button>
              <button class="btn btn-sm btn-danger" data-key-del="${escHtml(k.id)}">✕</button>
            </div>
          </div>
          <div style="font-size:11.5px;color:var(--text-muted);font-family:monospace;">${escHtml(k.fingerprint || '')}</div>
          <div class="code-preview" style="font-size:11px;max-height:74px;overflow-y:auto;">${escHtml(k.public_key || '(공개키 없음)')}</div>
        </div>`
      )
      .join('');

    grid.querySelectorAll('[data-key-copy]').forEach((b) => {
      b.onclick = () => {
        const k = state.keys.find((x) => x.id === b.dataset.keyCopy);
        if (k?.public_key) {
          navigator.clipboard?.writeText(k.public_key);
          toast('공개키가 클립보드에 복사되었습니다.');
        }
      };
    });
    grid.querySelectorAll('[data-key-push]').forEach((b) => {
      b.onclick = () => showCopyIdModal(b.dataset.keyPush);
    });
    grid.querySelectorAll('[data-key-del]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('이 SSH 키를 삭제할까요?')) return;
        await apiPost('/api/keys/delete', { id: b.dataset.keyDel });
        await refreshBootstrap();
      };
    });
  }

  function showCopyIdModal(keyId) {
    const opts = state.hosts
      .filter((h) => h.protocol === 'ssh')
      .map((h) => `<option value="${escHtml(h.id)}">${escHtml(h.label)} (${escHtml(h.hostname)})</option>`)
      .join('');
    openModal(
      '원격 서버에 공개키 자동 등록 (ssh-copy-id)',
      `<div class="form-row"><label>대상 SSH 호스트</label><select class="form-input" id="cidHost">${opts}</select></div>`,
      [
        { label: '취소', onClick: closeModal },
        {
          label: 'authorized_keys에 등록',
          className: 'btn-primary',
          onClick: async () => {
            try {
              await apiPost('/api/keys/copy-id', { key_id: keyId, host_id: $('cidHost').value });
              closeModal();
              toast('원격 서버에 공개키 등록 완료!');
            } catch (err) {
              toast(err.message, true);
            }
          },
        },
      ]
    );
  }

  function renderPortForwards() {
    const activeCnt = state.portForwards.filter((p) => p.active).length;
    const badge = $('badgePF');
    badge.textContent = String(activeCnt);
    badge.style.display = activeCnt > 0 ? 'inline-block' : 'none';

    const grid = $('pfGrid');
    if (!state.portForwards.length) {
      grid.innerHTML = `<div class="empty-state"><h3>등록된 포트 포워딩 규칙이 없습니다</h3><p>SSH 터널을 통해 내부망 웹 서비스나 DB 포트를 안전하게 연결하세요.</p></div>`;
      return;
    }
    grid.innerHTML = state.portForwards
      .map((pf) => {
        const h = state.hosts.find((x) => x.id === pf.host_id);
        const desc =
          pf.pf_type === 'dynamic'
            ? `SOCKS5 ${pf.bind_address}:${pf.bind_port}`
            : `${pf.bind_address}:${pf.bind_port} ➔ ${pf.dest_host}:${pf.dest_port}`;
        return `
          <div class="item-card">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div>
                <span class="tag-chip" style="background:var(--blueberry);color:#fff;">${escHtml(pf.pf_type.toUpperCase())}</span>
                <strong style="margin-left:6px;">${escHtml(pf.label)}</strong>
              </div>
              <div style="display:flex;gap:6px;">
                <button class="btn btn-sm ${pf.active ? 'btn-primary' : ''}" data-pf-toggle="${escHtml(pf.id)}" data-pf-state="${pf.active ? '1' : '0'}">
                  ${pf.active ? '● 실행 중 (중지)' : '▶ 시작'}
                </button>
                <button class="btn btn-sm btn-danger" data-pf-del="${escHtml(pf.id)}">✕</button>
              </div>
            </div>
            <div class="code-preview">${escHtml(desc)}</div>
            <div style="font-size:12px;color:var(--text-muted);">경유 SSH 호스트: ${escHtml(h?.label || pf.host_id)}</div>
          </div>`;
      })
      .join('');

    grid.querySelectorAll('[data-pf-toggle]').forEach((b) => {
      b.onclick = async () => {
        try {
          const enable = b.dataset.pfState !== '1';
          await apiPost('/api/port-forwards/toggle', { id: b.dataset.pfToggle, enable });
          await refreshBootstrap();
          toast(enable ? '포트 포워딩 터널이 시작되었습니다.' : '포트 포워딩이 중지되었습니다.');
        } catch (err) {
          toast(err.message, true);
        }
      };
    });
    grid.querySelectorAll('[data-pf-del]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/api/port-forwards/delete', { id: b.dataset.pfDel });
        await refreshBootstrap();
      };
    });
  }

  function showPFModal() {
    const sshHosts = state.hosts
      .filter((h) => h.protocol === 'ssh')
      .map((h) => `<option value="${escHtml(h.id)}">${escHtml(h.label)} (${escHtml(h.hostname)})</option>`)
      .join('');
    openModal(
      '새 포트 포워딩 규칙',
      `
      <div class="form-row-2">
        <div class="form-row"><label>규칙 이름</label><input class="form-input" id="pfLabel" placeholder="예: NAS Admin Tunnel" /></div>
        <div class="form-row">
          <label>포워딩 유형</label>
          <select class="form-input" id="pfType">
            <option value="local">Local (-L)</option>
            <option value="remote">Remote (-R)</option>
            <option value="dynamic">Dynamic SOCKS5 (-D)</option>
          </select>
        </div>
      </div>
      <div class="form-row"><label>SSH 게이트웨이 호스트</label><select class="form-input" id="pfHost">${sshHosts}</select></div>
      <div class="form-row-2">
        <div class="form-row"><label>바인딩 주소</label><input class="form-input" id="pfBindAddr" value="0.0.0.0" /></div>
        <div class="form-row"><label>바인딩 포트</label><input type="number" class="form-input" id="pfBindPort" value="18080" /></div>
      </div>
      <div class="form-row-2">
        <div class="form-row"><label>목적지 호스트</label><input class="form-input" id="pfDestHost" value="127.0.0.1" /></div>
        <div class="form-row"><label>목적지 포트</label><input type="number" class="form-input" id="pfDestPort" value="8080" /></div>
      </div>
      `,
      [
        { label: '취소', onClick: closeModal },
        {
          label: '저장',
          className: 'btn-primary',
          onClick: async () => {
            await apiPost('/api/port-forwards', {
              label: $('pfLabel').value.trim() || 'Tunnel',
              pf_type: $('pfType').value,
              host_id: $('pfHost').value,
              bind_address: $('pfBindAddr').value.trim(),
              bind_port: parseInt($('pfBindPort').value, 10),
              dest_host: $('pfDestHost').value.trim(),
              dest_port: parseInt($('pfDestPort').value, 10),
            });
            closeModal();
            await refreshBootstrap();
          },
        },
      ]
    );
  }

  async function loadKnownHosts() {
    try {
      const data = await apiGet('/api/known-hosts');
      const grid = $('knownHostsGrid');
      const list = data.known_hosts || [];
      if (!list.length) {
        grid.innerHTML = `<div class="empty-state"><h3>저장된 Known Hosts 지문이 없습니다</h3><p>원격 SSH 서버에 최초 접속하면 자동으로 등록됩니다.</p></div>`;
        return;
      }
      grid.innerHTML = list
        .map(
          (kh) => `
          <div class="item-card">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>🛡 ${escHtml(kh.host)}</strong>
              <button class="btn btn-sm btn-danger" data-kh-del="${kh.line}">삭제</button>
            </div>
            <div style="font-size:12px;color:var(--text-muted);">${escHtml(kh.key_type)}</div>
            <div class="code-preview" style="font-size:11.5px;">${escHtml(kh.fingerprint)}</div>
          </div>`
        )
        .join('');
      grid.querySelectorAll('[data-kh-del]').forEach((b) => {
        b.onclick = async () => {
          await apiPost('/api/known-hosts/delete', { line: Number(b.dataset.khDel) });
          loadKnownHosts();
        };
      });
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // Themes & Typography Preferences (64 Extracted Termius Schemes)
  // -------------------------------------------------------------------------
  function applyTheme(themeName) {
    if (!state.schemes[themeName]) return;
    state.prefs.theme = themeName;
    localStorage.setItem('ddarmius_theme', themeName);
    state.sessions.forEach((cs) => {
      if (!cs.meta.host?.theme) {
        cs.term.options.theme = schemeToXtermTheme(themeName);
      }
    });
    renderThemes();
  }

  function applyTypographyPrefs(partial) {
    Object.assign(state.prefs, partial);
    localStorage.setItem('ddarmius_font', state.prefs.fontFamily);
    localStorage.setItem('ddarmius_fontsize', String(state.prefs.fontSize));
    localStorage.setItem('ddarmius_cursor', state.prefs.cursorStyle);
    localStorage.setItem('ddarmius_blink', String(state.prefs.cursorBlink));
    $('prefFontSize').value = String(state.prefs.fontSize);
    $('prefFontSizeLabel').textContent = String(state.prefs.fontSize);

    state.sessions.forEach((cs) => {
      cs.term.options.fontFamily = state.prefs.fontFamily;
      cs.term.options.fontSize = state.prefs.fontSize;
      cs.term.options.cursorStyle = state.prefs.cursorStyle;
      cs.term.options.cursorBlink = state.prefs.cursorBlink;
    });
    fitAllVisibleTerminals();
  }

  function renderThemes() {
    const q = ($('themeSearchInput').value || '').trim().toLowerCase();
    const names = Object.keys(state.schemes).filter((n) => !q || n.toLowerCase().includes(q));
    const grid = $('themesGrid');
    grid.innerHTML = names
      .map((name) => {
        const sc = state.schemes[name];
        const pal = sc.colorPaletteOverrides || [];
        const dots = [1, 2, 3, 4, 5, 6]
          .map((i) => `<span class="theme-dot" style="background:${escHtml(pal[i] || '#888')};"></span>`)
          .join('');
        return `
          <div class="theme-card ${state.prefs.theme === name ? 'selected' : ''}" data-theme-name="${escHtml(name)}">
            <div class="theme-preview" style="background:${escHtml(sc.backgroundColor)};color:${escHtml(sc.foregroundColor)};">
              <div><span style="color:${escHtml(pal[2] || sc.foregroundColor)};">dubun@server</span>:<span style="color:${escHtml(pal[4] || '#44a7ff')};">~</span>$ ssh prod</div>
              <div style="color:${escHtml(pal[3] || '#eca855')};">Connected · 256-color PTY</div>
              <div class="theme-palette-dots">${dots}</div>
            </div>
            <div class="theme-footer">
              <span>${escHtml(name)}</span>
              ${state.prefs.theme === name ? '<span style="color:var(--green);">✓ 적용됨</span>' : ''}
            </div>
          </div>`;
      })
      .join('');

    grid.querySelectorAll('[data-theme-name]').forEach((card) => {
      card.onclick = () => {
        applyTheme(card.dataset.themeName);
        toast(`테마 변경됨: ${card.dataset.themeName}`);
      };
    });
  }

  function toggleSearchBox(forceOpen) {
    const box = $('termSearchBox');
    const next = forceOpen !== undefined ? forceOpen : !box.classList.contains('open');
    box.classList.toggle('open', next);
    if (next) {
      $('termSearchInput').focus();
    } else {
      focusActiveTerminal();
    }
  }

  // -------------------------------------------------------------------------
  // Bootstrap & Event Wiring
  // -------------------------------------------------------------------------
  async function refreshBootstrap() {
    const data = await apiGet('/api/bootstrap');
    state.hosts = data.hosts || [];
    state.keys = data.keys || [];
    state.snippets = data.snippets || [];
    state.portForwards = data.port_forwards || [];

    renderHosts();
    renderSnippets();
    renderKeys();
    renderPortForwards();
    renderAutocompleteBar();
    if (state.dockOpen) renderSideDock();

    // Re-attach any persistent server sessions automatically!
    for (const s of data.sessions || []) {
      if (s.alive && !state.sessions.has(s.id)) {
        await attachOrCreateClientSession(s);
      }
    }
    renderSessionTabs();
  }

  async function init() {
    $('platformBadge').textContent = platformName;
    setupVisualViewport();
    setupExtraKeys();
    setupSftpEvents();

    // Load bundled Termius XAPK schemes & autocomplete dictionary
    try {
      const [schemes, dict] = await Promise.all([
        apiGet('/schemes.json'),
        apiGet('/dictionary.json'),
      ]);
      state.schemes = schemes || {};
      state.dictionary = dict || [];
    } catch (_) {}

    // Initialize typography controls
    $('prefFontFamily').value = state.prefs.fontFamily;
    $('prefFontSize').value = String(state.prefs.fontSize);
    $('prefFontSizeLabel').textContent = String(state.prefs.fontSize);
    $('prefCursorStyle').value = state.prefs.cursorStyle;
    $('prefCursorBlink').value = String(state.prefs.cursorBlink);

    $('prefFontFamily').onchange = (e) => applyTypographyPrefs({ fontFamily: e.target.value });
    $('prefFontSize').oninput = (e) => applyTypographyPrefs({ fontSize: parseInt(e.target.value, 10) });
    $('prefCursorStyle').onchange = (e) => applyTypographyPrefs({ cursorStyle: e.target.value });
    $('prefCursorBlink').onchange = (e) => applyTypographyPrefs({ cursorBlink: e.target.value === 'true' });
    $('themeSearchInput').oninput = renderThemes;

    // Navigation bindings
    document.querySelectorAll('.nav-item, .mob-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    $('modalCloseBtn').onclick = closeModal;
    $('modalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('modalBackdrop')) closeModal();
    });

    // Quick Connect & Local Bash buttons
    $('quickConnectForm').onsubmit = (e) => {
      e.preventDefault();
      quickConnectCommand($('quickConnectInput').value);
    };
    $('btnQuickLocal').onclick = () => connectHost('local-shell');
    $('btnOpenLocalTop').onclick = () => connectHost('local-shell');
    $('btnEmptyLocal').onclick = () => connectHost('local-shell');
    $('btnEmptyHosts').onclick = () => switchView('hosts');
    $('btnNewHost').onclick = () => showHostModal(null);
    $('hostSearchInput').oninput = renderHosts;
    $('hostGroupFilter').onchange = renderHosts;

    // Topbar Terminal Controls
    $('btnToggleSplit').onclick = async () => {
      if (state.splitSessionId) {
        state.splitSessionId = null;
        $('btnToggleSplit').classList.remove('active-toggle');
        renderSessionTabs();
        renderTerminalPanes();
      } else {
        const others = Array.from(state.sessions.keys()).filter((k) => k !== state.activeSessionId);
        if (others.length > 0) {
          state.splitSessionId = others[0];
        } else {
          const res = await apiPost('/api/sessions', { host_id: 'local-shell', cols: 80, rows: 28 });
          await attachOrCreateClientSession(res.session);
          const all = Array.from(state.sessions.keys());
          if (all.length >= 2) {
            state.activeSessionId = all[0];
            state.splitSessionId = all[all.length - 1];
          }
        }
        $('btnToggleSplit').classList.add('active-toggle');
        switchView('terminal');
        renderSessionTabs();
        renderTerminalPanes();
      }
    };

    $('btnToggleBroadcast').onclick = () => {
      state.broadcastMode = !state.broadcastMode;
      $('btnToggleBroadcast').classList.toggle('active-toggle', state.broadcastMode);
      toast(state.broadcastMode ? '동시 입력(Broadcast) 모드가 켜졌습니다.' : '동시 입력 모드가 꺼졌습니다.');
    };

    $('btnToggleKeys').classList.toggle('active-toggle', state.extraKeysVisible);
    $('btnToggleKeys').onclick = () => {
      state.extraKeysVisible = !state.extraKeysVisible;
      $('extraKeysPanel').classList.toggle('hidden', !state.extraKeysVisible);
      $('btnToggleKeys').classList.toggle('active-toggle', state.extraKeysVisible);
      fitAllVisibleTerminals();
    };

    $('btnToggleDock').classList.toggle('active-toggle', state.dockOpen);
    $('btnToggleDock').onclick = () => {
      state.dockOpen = !state.dockOpen;
      $('btnToggleDock').classList.toggle('active-toggle', state.dockOpen);
      renderSideDock();
      setTimeout(fitAllVisibleTerminals, 50);
    };

    document.querySelectorAll('.dock-tab').forEach((b) => {
      b.onclick = () => {
        state.dockTab = b.dataset.dock;
        renderSideDock();
      };
    });

    // Search in terminal
    $('btnToggleSearch').onclick = () => toggleSearchBox();
    $('btnSearchClose').onclick = () => toggleSearchBox(false);
    $('termSearchInput').oninput = (e) => {
      const cs = state.sessions.get(state.focusedSessionId || state.activeSessionId);
      cs?.searchAddon?.findNext(e.target.value);
    };
    $('btnSearchNext').onclick = () => {
      const cs = state.sessions.get(state.focusedSessionId || state.activeSessionId);
      cs?.searchAddon?.findNext($('termSearchInput').value);
    };
    $('btnSearchPrev').onclick = () => {
      const cs = state.sessions.get(state.focusedSessionId || state.activeSessionId);
      cs?.searchAddon?.findPrevious($('termSearchInput').value);
    };

    // Snippets, Keys, PF, Vault Import
    $('btnNewSnippet').onclick = showSnippetModal;
    $('btnNewPF').onclick = showPFModal;
    $('btnGenerateKey').onclick = () => {
      openModal(
        '새 SSH 키 생성',
        `
        <div class="form-row"><label>키 이름</label><input class="form-input" id="gkLabel" value="DDarmius-${platformName}" /></div>
        <div class="form-row">
          <label>알고리즘</label>
          <select class="form-input" id="gkType">
            <option value="ed25519">Ed25519 (권장 · 빠르고 안전)</option>
            <option value="rsa">RSA 4096-bit (레거시 호환)</option>
            <option value="ecdsa">ECDSA</option>
          </select>
        </div>
        <div class="form-row"><label>패스프레이즈 (선택)</label><input type="password" class="form-input" id="gkPass" /></div>
        `,
        [
          { label: '취소', onClick: closeModal },
          {
            label: '생성',
            className: 'btn-primary',
            onClick: async () => {
              await apiPost('/api/keys/generate', {
                label: $('gkLabel').value.trim(),
                key_type: $('gkType').value,
                passphrase: $('gkPass').value,
              });
              closeModal();
              await refreshBootstrap();
              toast('새 SSH 키가 생성되었습니다.');
            },
          },
        ]
      );
    };

    $('btnImportKey').onclick = () => {
      openModal(
        'SSH 개인키(PEM/OpenSSH) 가져오기',
        `
        <div class="form-row"><label>키 이름</label><input class="form-input" id="ikLabel" placeholder="예: AWS PEM Key" /></div>
        <div class="form-row">
          <label>Private Key 내용 (-----BEGIN ... PRIVATE KEY-----)</label>
          <textarea class="form-input" id="ikPem" rows="6" style="font-family:monospace;font-size:11.5px;"></textarea>
        </div>
        <div class="form-row"><label>패스프레이즈 (선택)</label><input type="password" class="form-input" id="ikPass" /></div>
        `,
        [
          { label: '취소', onClick: closeModal },
          {
            label: '가져오기',
            className: 'btn-primary',
            onClick: async () => {
              await apiPost('/api/keys/import', {
                label: $('ikLabel').value.trim(),
                private_key: $('ikPem').value,
                passphrase: $('ikPass').value,
              });
              closeModal();
              await refreshBootstrap();
              toast('개인키를 가져왔습니다.');
            },
          },
        ]
      );
    };

    $('vaultImportFile').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const json = JSON.parse(await file.text());
        await apiPost('/api/vault/import', json);
        await refreshBootstrap();
        toast('Vault 백업이 복원되었습니다.');
      } catch (err) {
        toast(`복원 실패: ${err.message}`, true);
      }
      e.target.value = '';
    };

    renderThemes();
    await refreshBootstrap();

    if (state.sessions.size > 0) {
      switchView('terminal');
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
