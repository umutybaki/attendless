#!/usr/bin/env bash
# Builds the static site, deploys the Worker (site + room API) to Cloudflare and
# checks the live result. Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID
# (or `wrangler login` on your machine). Optional: DOMAIN_NAME (serves it and its
# www), TURN_KEY_ID and TURN_KEY_API_TOKEN (TURN relay), ANALYTICS_PROXY_SECRET
# (analytics through /_a/*). Secrets that are not set keep their deployed values.
set -euo pipefail
cd "$(dirname "$0")/.."
export ATTENDLESS_API_URL=/api
node scripts/build.mjs

args=()
if [[ -n "${DOMAIN_NAME:-}" ]]; then args+=(--domain "$DOMAIN_NAME" --domain "www.$DOMAIN_NAME"); fi
mkdir -p .build
secrets=.build/secrets.json
trap 'rm -f "$secrets"' EXIT
# Written by Node from the environment, never echoed; deleted on exit. TURN needs both of its keys.
(umask 077 && node -e '
  const { TURN_KEY_ID, TURN_KEY_API_TOKEN, ANALYTICS_PROXY_SECRET } = process.env
  const secrets = {}
  if (TURN_KEY_ID && TURN_KEY_API_TOKEN) Object.assign(secrets, { TURN_KEY_ID, TURN_KEY_API_TOKEN })
  if (ANALYTICS_PROXY_SECRET) secrets.ANALYTICS_PROXY_SECRET = ANALYTICS_PROXY_SECRET
  require("fs").writeFileSync(process.argv[1], JSON.stringify(secrets))' "$secrets")
if [[ "$(cat "$secrets")" != "{}" ]]; then args+=(--secrets-file "$secrets"); fi

npx wrangler deploy "${args[@]}" | tee .build/deploy.log
if [[ -n "${DOMAIN_NAME:-}" ]]; then SITE_URL="https://$DOMAIN_NAME"
else SITE_URL="$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' .build/deploy.log | head -n 1)"; fi
export SITE_URL
node scripts/smoke.mjs
printf 'Attendless deployed: %s\n' "$SITE_URL"
