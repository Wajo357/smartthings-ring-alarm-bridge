#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

echo "=== Unofficial LAN Bridge for Ring Alarm & SmartThings Installer ==="

# 1. Locate or install Node 18+
NODE_BIN=""
if [ -x "$APP_DIR/node/bin/node" ]; then
  NODE_BIN="$APP_DIR/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
  if [ "$MAJOR" -ge 18 ]; then
    NODE_BIN="$(command -v node)"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  ARCH=$(uname -m)
  if [ "$ARCH" = "armv7l" ]; then
    echo "Installing standalone Node.js v18.20.4 (ARMv7) into $APP_DIR/node..."
    curl -fsSL "https://nodejs.org" -o /tmp/node18.tar.xz
    tar -xJf /tmp/node18.tar.xz -C "$APP_DIR"
    mv "$APP_DIR/node-v18.20.4-linux-armv7l" "$APP_DIR/node"
    rm -f /tmp/node18.tar.xz
    NODE_BIN="$APP_DIR/node/bin/node"
  else
    echo "Error: Please install Node.js 18 or 20 first, then re-run ./install.sh"
    exit 1
  fi
fi

NODE_DIR="$(dirname "$NODE_BIN")"
echo "Using Node: $($NODE_BIN -v) ($NODE_BIN)"

# 2. Install dependencies if node_modules is missing
if [ ! -d "$APP_DIR/node_modules/ring-client-api" ]; then
  echo "Installing ring-client-api..."
  PATH="$NODE_DIR:$PATH" npm install --ignore-engines ring-client-api@latest http_ece@1.1.0 undici@6
fi

# 3. Generate ring_secrets.json via Ring Location Owner login
if [ ! -f "$APP_DIR/ring_secrets.json" ]; then
  echo ""
  echo "IMPORTANT: You must log in using the Ring LOCATION OWNER account"
  echo "(Shared User accounts cannot access Ring Alarm Base Station controls)."
  echo ""
  PATH="$NODE_DIR:$PATH" npx -p ring-client-api ring-auth-cli
  echo ""
  read -r -p "Paste the generated refreshToken above: " REFRESH_TOKEN
  CLEAN_TOKEN=$(echo "$REFRESH_TOKEN" | tr -d '"' | xargs)
  printf '{\n  "refreshToken": "%s"\n}\n' "$CLEAN_TOKEN" > "$APP_DIR/ring_secrets.json"
  chmod 600 "$APP_DIR/ring_secrets.json"
  echo "Saved $APP_DIR/ring_secrets.json (chmod 600)."
fi

# 4. Install and enable systemd service
echo "Configuring ring-bridge.service..."
sudo tee /etc/systemd/system/ring-bridge.service > /dev/null << SERVICE
[Unit]
Description=Unofficial Ring Alarm SmartThings LAN Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN $APP_DIR/ring_bridge.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
SERVICE

sudo systemctl daemon-reload
sudo systemctl enable --now ring-bridge.service
echo ""
echo "Installation complete! Check status with: sudo systemctl status ring-bridge.service"
echo "Next: Open the SmartThings app -> '+' -> Add device -> Scan for nearby devices."
