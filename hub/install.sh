#!/usr/bin/env bash
# Install/upgrade the team hub as a systemd service. Runs ON the VPS (as root) after hub.js
# was copied to ~/.aseat-hub/hub.js. Used by `atvps hub install` and the app's
# Settings > Team > Host. Usage: bash install.sh [PORT] [PUBLIC_HOST]
set -e
PORT="${1:-7433}"; PUB="${2:-}"
D="$HOME/.aseat-hub"
command -v node >/dev/null || { echo "node is not installed on the VPS" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl is not installed on the VPS" >&2; exit 1; }
cd "$D"
[ -n "$PUB" ] || PUB=$(hostname -I | awk '{print $1}')
if [ ! -f cert.pem ]; then
  if printf %s "$PUB" | grep -Eq '^[0-9.]+$'; then SAN="IP:$PUB"; else SAN="DNS:$PUB"; fi
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj /CN=aseat-hub \
    -addext "subjectAltName=$SAN" -keyout key.pem -out cert.pem 2>/dev/null
  chmod 600 key.pem
fi
printf '{"url":"https://%s:%s"}' "$PUB" "$PORT" > config.json
cat > /etc/systemd/system/aseat-hub.service <<EOF
[Unit]
Description=ASEAT team hub
After=network.target
[Service]
Environment=HUB_PORT=$PORT
ExecStart=$(command -v node) $D/hub.js serve
Restart=always
User=$(id -un)
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q aseat-hub
systemctl restart aseat-hub
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null; fi
sleep 1
systemctl is-active -q aseat-hub || { journalctl -u aseat-hub -n 20 --no-pager >&2; exit 1; }
echo "team hub running at https://$PUB:$PORT"
