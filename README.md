# DDarmius WebApp (Termius v8.0.2 Universal Web Edition)

`Termius+-+Modern+SSH+Client_8.0.2_APKPure.xapk` (`com.server.auditor.ssh.client` v8.0.2, Build 1010) 내부 XAPK 스플릿 구조, 네이티브 모듈(`libtermius_vt.so`, `libghostty-vt.so`, `libssh2.so`, `libmosh.so`, `liblocalshell.so`), 64개 공식 테마(`assets/terminal_schemes/*.json`), 7종 Nerd Font, 명령어 자동완성 사전(`res/raw/default_dictionary.json`), 그리고 `SessionStorageService` 및 `ssh_terminal_main_content.xml` 레이아웃을 심층 분석하여 **iPadOS · iOS · Android · Windows** 웹앱(PWA) 환경에 맞게 재설계한 크로스 플랫폼 터미널 & SFTP 워크스페이스입니다.

## 접속 주소
- **GitHub 저장소**: `https://github.com/ddaroyo/DDarmius`
- **QNAP NAS 내부망 (iPadOS / iOS / Android / Windows)**: `http://192.168.0.23:8090`
- **QNAP NAS Tailscale 외부 접속**: `http://100.113.126.77:8090`
- **로컬 PC / Windows PWA**: `http://localhost:8090`
- **로컬 서버 Wi-Fi 접속**: `http://192.168.0.12:8090`
- **로컬 서버 Tailscale 접속**: `http://100.72.49.30:8090`
- **Cloudflare 외부 HTTPS 터널**: `start.sh` 실행 시 자동 출력 (`current_url.txt`)

## Termius XAPK 분석 기반 핵심 재설계 포인트

1. **멀티 디바이스 영구 PTY 세션 유지 (`SessionStorageService` + `libmosh` 개념 재설계)**
   - 모바일 브라우저(iOS Safari, Android Chrome) 백그라운드 전환 시 TCP가 끊어지는 웹 환경의 한계를 극복하기 위해 서버 단에 **256KB 링버퍼 스크롤백 + POSIX PTY 세션 매니저**를 구현했습니다.
   - iPhone에서 시작한 SSH/Bash 세션을 닫지 않고 iPad나 Windows 웹앱에서 접속하면 **동일한 화면과 실행 중인 작업(`top`, `tmux`, 빌드 등)에 즉시 이어붙기(Re-attach)** 됩니다.

2. **플랫폼별 맞춤 UI/UX (iPadOS · iOS · Android · Windows)**
   - **iPadOS**: 3단 어댑티브 레이아웃(좌측 Navigation Rail + 중앙 Split-View 터미널 + 우측 300px Snippets/Quick-Files Dock) + 외장 Magic Keyboard 단축키 및 터치 핀치 줌(글자 크기 조절) 지원.
   - **iOS (iPhone)**: `visualViewport` 실시간 높이 추적으로 소프트 키보드가 올라와도 **2단 확장 특수키 바(`ESC`, `TAB`, `CTRL`, `ALT`, 방향키, `|`, `~`, `/`, `-`, `^C`)**가 가려지지 않고 키보드 바로 위에 고정됩니다. 홈 화면 Standalone PWA 및 파일 앱(Files) 다운로드·AirDrop 공유 시트(`navigator.share`) 완벽 지원.
   - **Android**: `interactive-widget=resizes-content`, 특수키 터치 시 햅틱 진동 피드백(`navigator.vibrate`), 화면 꺼짐 방지(`WakeLock`), APK급 풀스크린 PWA 설치 지원.
   - **Windows**: Edge/Chrome 앱 설치 시 `window-controls-overlay` 데스크톱 타이틀바 통합, 분할 터미널(Split Panes), 다중 서버 동시 입력(Broadcast Input), 탐색기 드래그 앤 드롭 SFTP 파일 업로드 지원.

3. **Termius v8.0.2 순정 에셋 100% 내장**
   - XAPK에서 추출한 **64개 공식 컬러 테마** (`Termius Dark`, `Termius Light`, `Dracula`, `Tokyo Night`, `Catppuccin Mocha`, `Nord Dark`, `Gruvbox`, `Kanagawa`, `Rose Pine` 등) 실시간 전환
   - XAPK 내장 **CircularXX UI 폰트** 및 **7종 코딩/Nerd 폰트** (`JetBrains Mono NF`, `Fira Code NF`, `MesloLGS NF`, `Cascadia Code PL`, `Source Code Pro`, `IBM Plex Mono`, `Ubuntu Mono`) 탑재

4. **올인원 서버 관리 도구 (외부 Python 패키지 의존성 0개)**
   - **Hosts Vault & ProxyJump**: 그룹/태그 정리, 호스트별 테마·자동 실행 스니펫·Jump Host 경유 설정, Tailscale 피어 자동 탐색
   - **Dual-Pane SFTP & 원격 편집기**: 2창 파일 탐색기, 드래그 앤 드롭 업로드, 폴더 압축 다운로드, 원격 설정 파일 즉시 편집/저장
   - **SSH Keychain**: Ed25519 / RSA 4096 키 생성, 개인키(PEM) 가져오기, 원클릭 원격 서버 공개키 등록(`ssh-copy-id`)
   - **Port Forwarding**: Local(`-L`), Remote(`-R`), Dynamic SOCKS5(`-D`) 터널 실시간 토글

## 실행 및 배포 명령어
```bash
# 로컬 서버 및 외부 HTTPS 터널 시작
/home/dubun/ddarmius-webapp/start.sh

# 서버 및 터널 중지
/home/dubun/ddarmius-webapp/stop.sh

# QNAP NAS 원클릭 동기화 및 Docker 컨테이너 배포
/home/dubun/ddarmius-webapp/deploy_qnap.sh
```
