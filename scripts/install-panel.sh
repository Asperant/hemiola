#!/bin/sh
# Installs the loopback-only web panel as a separate unprivileged user service. Does not touch ai-orchestrator.service.
set -eu
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=$(command -v node)
[ -f "$APP_DIR/dist/src/panel/main.js" ] || { echo "Run npm run build first" >&2; exit 1; }
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/ai-orchestrator-panel.service" <<UNIT
[Unit]
Description=Personal Claw AI Orchestrator web panel (127.0.0.1 only)
After=ai-orchestrator.service
StartLimitIntervalSec=60s
StartLimitBurst=5
[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN $APP_DIR/dist/src/panel/main.js
Environment=PATH=$HOME/.local/bin:$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=75
KillMode=mixed
TimeoutStopSec=15s
UMask=0077
NoNewPrivileges=yes
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now ai-orchestrator-panel.service
echo "Panel: http://127.0.0.1:${ORCHESTRATOR_PANEL_PORT:-7878}  — giriş bağlantısı için: orchestrator panel"
