#!/bin/sh
set -eu
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=$(command -v node)
mkdir -p "$HOME/.config/systemd/user" "$HOME/.local/bin" "$HOME/.local/lib/ai-orchestrator"
cp "$APP_DIR/scripts/launcher.mjs" "$HOME/.local/lib/ai-orchestrator/launcher.mjs"
cp "$APP_DIR/dist/src/updates/boot-recovery.js" "$HOME/.local/lib/ai-orchestrator/boot-recovery.mjs"
chmod 700 "$HOME/.local/lib/ai-orchestrator"
if [ -e "$HOME/.local/bin/orchestrator" ] && ! [ -L "$HOME/.local/bin/orchestrator" ]; then
  echo 'Existing orchestrator executable preserved; inspect manually.' >&2
  exit 1
fi
chmod +x "$APP_DIR/dist/src/cli.js"
ln -sfn "$APP_DIR/dist/src/cli.js" "$HOME/.local/bin/orchestrator"
cat > "$HOME/.config/systemd/user/ai-orchestrator.service" <<UNIT
[Unit]
Description=Personal Claw AI Orchestrator
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
WorkingDirectory=$HOME/.local/lib/ai-orchestrator
ExecStart=$NODE_BIN $HOME/.local/lib/ai-orchestrator/launcher.mjs $APP_DIR $HOME/.local/share/ai-orchestrator
Environment=PATH=$HOME/.local/bin:$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=5
KillMode=control-group
TimeoutStopSec=15
UMask=0077
[Install]
WantedBy=default.target
UNIT
cp "$HOME/.config/systemd/user/ai-orchestrator.service" "$APP_DIR/scripts/ai-orchestrator.service"
for TOOL_BIN in cclimits clawo clawo-mcp; do
  if ! [ -e "$HOME/.local/bin/$TOOL_BIN" ]; then
    ln -s "$APP_DIR/node_modules/.bin/$TOOL_BIN" "$HOME/.local/bin/$TOOL_BIN"
  fi
done
systemctl --user daemon-reload
systemctl --user enable --now ai-orchestrator.service
