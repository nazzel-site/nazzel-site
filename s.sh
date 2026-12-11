#!/usr/bin/env bash
# Starts the site + a public Cloudflare quick tunnel, then republishes the
# redirect page (docs/index.html) with the new tunnel address.
# Usage: bash s.sh
set -u
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/bin:$PATH"

pkill -f "node server.js" 2>/dev/null
pkill -f cloudflared 2>/dev/null
sleep 1

nohup env PORT=3000 node server.js > /tmp/nazzel.log 2>&1 &
sleep 3

if [ ! -x /tmp/cloudflared ]; then
  curl -sL -o /tmp/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
  chmod +x /tmp/cloudflared
fi
nohup /tmp/cloudflared tunnel --url http://localhost:3000 --no-autoupdate > /tmp/tunnel.log 2>&1 &

URL=""
for i in $(seq 1 40); do
  URL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /tmp/tunnel.log 2>/dev/null | head -1)
  if [ -n "$URL" ]; then break; fi
  sleep 2
done

if [ -z "$URL" ]; then
  echo "TUNNEL_FAILED"
  tail -20 /tmp/tunnel.log
  exit 1
fi

echo "$URL"
echo "$URL" > url.txt

python3 - "$URL" <<'PY'
import re, sys
url = sys.argv[1]
p = 'docs/index.html'
s = open(p, encoding='utf-8').read()
s = re.sub(r'var TARGET = "[^"]*";', 'var TARGET = "%s";' % url, s)
open(p, 'w', encoding='utf-8').write(s)
print('redirect page ->', url)
PY

git add docs/index.html url.txt
git commit -qm "live url $(date -u +%Y-%m-%dT%H:%M:%SZ)" || true
git pull --rebase -q origin main || true
git push -q origin main || true

echo "BOOKMARK: https://nazzel-site.github.io/nazzel-site/"
