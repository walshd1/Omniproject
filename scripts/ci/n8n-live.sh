#!/usr/bin/env bash
# n8n-live — run the gateway-authentication check against a REAL n8n.
#
# Starts the n8n service of a shipped compose file (same pinned image, same settings), imports one
# generated workflow, activates it, and drives its production webhook with the real gateway
# (scripts/src/verify-n8n-live.ts). Needs Docker + pnpm; touches nothing outside its own compose
# project, which it removes on exit (volume included).
#
#   scripts/ci/n8n-live.sh
#
# Optional environment:
#   N8N_LIVE_COMPOSE    shipped compose file to take the n8n service from   (docker-compose.slim.yml)
#   N8N_LIVE_BLUEPRINT  workflow to import                                  (the generated OpenProject one)
#   N8N_LIVE_IMAGE      run a different n8n image than the compose file pins, e.g. n8nio/n8n:2.49.9
#   N8N_LIVE_MEM        container memory limit instead of the compose file's, e.g. 1g (n8n 2.x needs it:
#                       it exhausts the heap Node sizes from a 512m limit while starting)
#   N8N_LIVE_KEEP=1     leave the stack running afterwards (editor on http://127.0.0.1:5678)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${N8N_LIVE_COMPOSE:-docker-compose.slim.yml}"
BLUEPRINT="${N8N_LIVE_BLUEPRINT:-artifacts/n8n-blueprints/generated/omniproject-openproject.json}"
WEBHOOK_URL_LIVE="http://127.0.0.1:5678/webhook/omniproject"

# A fresh key per run, shared by the n8n host and the verifier — exactly the deployment contract.
export BROKER_PSK="${BROKER_PSK:-$(openssl rand -hex 32)}"
# The compose file refuses to parse without it; the service that uses it is never started here.
export SESSION_SECRET="${SESSION_SECRET:-$(openssl rand -hex 32)}"
export MOCK_BACKEND_PORT="${MOCK_BACKEND_PORT:-18080}"
export COMPOSE_PROJECT_NAME="omni-n8n-live"

STAGE="$(mktemp -d)"
COMPOSE_FILES=(-f "$ROOT/$BASE" -f "$ROOT/scripts/ci/compose.n8n-live.yml")
if [ -n "${N8N_LIVE_IMAGE:-}" ] || [ -n "${N8N_LIVE_MEM:-}" ]; then
  printf 'services:\n  n8n:\n' > "$STAGE/variant.yml"
  if [ -n "${N8N_LIVE_IMAGE:-}" ]; then printf '    image: "%s"\n' "$N8N_LIVE_IMAGE" >> "$STAGE/variant.yml"; fi
  if [ -n "${N8N_LIVE_MEM:-}" ]; then printf '    mem_limit: "%s"\n' "$N8N_LIVE_MEM" >> "$STAGE/variant.yml"; fi
  COMPOSE_FILES+=(-f "$STAGE/variant.yml")
fi
compose() { docker compose "${COMPOSE_FILES[@]}" "$@"; }
# One-off n8n CLI command in the same image, on the same data volume. `info` keeps its output parseable.
n8n_cli() { compose run --rm --no-deps -T -e N8N_LOG_LEVEL=info "$@"; }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "::group::n8n container log (last 300 lines)"
    compose logs --no-color --tail 300 n8n 2>/dev/null || true
    echo "::endgroup::"
    echo "::group::last workflow executions recorded by n8n"
    # Best effort: what n8n stored for the most recent executions (names the failing node + error).
    compose exec -T n8n node -e '
      let sqlite3 = null;
      for (const p of ["/usr/local/lib/node_modules/n8n/node_modules/sqlite3", "sqlite3"]) { try { sqlite3 = require(p); break; } catch (e) {} }
      if (!sqlite3) { console.log("sqlite3 module not found in the image"); process.exit(0); }
      const db = new sqlite3.Database("/home/node/.n8n/database.sqlite", sqlite3.OPEN_READONLY);
      db.all("SELECT e.id, e.status, e.mode, d.data FROM execution_entity e LEFT JOIN execution_data d ON d.executionId = e.id ORDER BY e.id DESC LIMIT 4", (err, rows) => {
        if (err) { console.log("could not read executions: " + err.message); return; }
        for (const r of rows) console.log("#" + r.id + " " + r.status + " (" + r.mode + ")\n" + String(r.data || "").slice(0, 4000) + "\n");
      });
    ' 2>/dev/null || true
    echo "::endgroup::"
  fi
  rm -rf "$STAGE"
  if [ "${N8N_LIVE_KEEP:-}" != "1" ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; fi
  exit "$status"
}
trap cleanup EXIT

echo "▸ n8n image: $(compose config --images | grep -i n8n || echo unknown)"

# ── 1. Import the workflow, then activate it (both before n8n starts) ────────────────────────
# `--separate` imports every JSON file in a directory and assigns an id to one that has none — the
# generated blueprints have none. The container runs as a different user, so the staging dir must be
# world-readable.
mkdir "$STAGE/blueprints"
cp "$ROOT/$BLUEPRINT" "$STAGE/blueprints/workflow.json"
chmod 755 "$STAGE" "$STAGE/blueprints"; chmod 644 "$STAGE/blueprints/workflow.json"
WORKFLOW_NAME="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name)' "$STAGE/blueprints/workflow.json")"
echo "▸ importing \"$WORKFLOW_NAME\""
n8n_cli -v "$STAGE/blueprints:/blueprints:ro" n8n import:workflow --separate --input=/blueprints
# Activate by id: `--id … --active=true` works on n8n 1.x and 2.x alike (2.x dropped `--all` for it).
IDS="$(n8n_cli n8n list:workflow | tr -d '\r' | grep -E '^[A-Za-z0-9_-]+\|' | cut -d'|' -f1 || true)"
if [ -z "$IDS" ]; then echo "✗ the import produced no workflow"; exit 1; fi
for id in $IDS; do n8n_cli n8n update:workflow --id="$id" --active=true; done
# n8n's CLI reports some failures on stdout and still exits 0, so check the result, not the exit code.
ACTIVE="$(n8n_cli n8n list:workflow --active=true)"
if ! grep -qF "$WORKFLOW_NAME" <<<"$ACTIVE"; then
  echo "✗ the workflow is not imported + active. n8n lists as active:"; echo "$ACTIVE"
  exit 1
fi
echo "▸ imported and active"

# ── 2. Start n8n and wait until the production webhook is registered ─────────────────────────
compose up -d --no-deps --wait --wait-timeout 180 n8n
registered=0
for _ in $(seq 1 60); do
  # Any answer but 404 means the webhook exists (an unauthenticated POST is expected to get 401).
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$WEBHOOK_URL_LIVE" || true)"
  if [ "$code" != "404" ] && [ "$code" != "000" ]; then registered=1; break; fi
  sleep 2
done
if [ "$registered" -ne 1 ]; then echo "✗ n8n is up but the webhook never registered (last HTTP $code)"; exit 1; fi
echo "▸ n8n is up; webhook registered (unauthenticated POST → HTTP $code)"

# ── 3. Drive it with the real gateway ────────────────────────────────────────────────────────
cd "$ROOT"
N8N_LIVE_URL="$WEBHOOK_URL_LIVE" pnpm --filter @workspace/scripts run verify-n8n-live

# ── 4. n8n kept no copy of the OPENED requests it served ────────────────────────────────────
# Every execution of the workflow holds the opened request — the signed-in user's token included — and
# n8n's default is to write it to its database. The workflow's settings switch that off (audit BRK-10);
# this reads n8n's own store to confirm. What must never be there: the user's token (`leaked`) or the
# gate's output (`opened`, the envelope after the seal came off). n8n 1.x deletes the execution outright.
# n8n 2.x keeps a stub of how the execution STARTED — the request as it arrived on the wire, still
# sealed — until its own pruning removes it; that is reported (`kept`, `softdeleted`) but is not a leak.
echo "▸ checking that n8n stored no opened request"
STORED="unavailable: not run"
for _ in $(seq 1 10); do
  STORED="$(compose exec -T n8n node -e '
    let sqlite3 = null;
    for (const p of ["/usr/local/lib/node_modules/n8n/node_modules/sqlite3", "sqlite3"]) { try { sqlite3 = require(p); break; } catch (e) {} }
    if (!sqlite3) { console.log("unavailable: sqlite3 module not found in the image"); process.exit(0); }
    const db = new sqlite3.Database("/home/node/.n8n/database.sqlite", sqlite3.OPEN_READONLY);
    const sql = "SELECT (SELECT count(*) FROM execution_data WHERE data LIKE ?) AS leaked, (SELECT count(*) FROM execution_data WHERE data LIKE ?) AS opened, " +
      "(SELECT count(*) FROM execution_data) AS kept, (SELECT count(*) FROM execution_entity WHERE deletedAt IS NOT NULL) AS softdeleted, " +
      "(SELECT count(*) FROM execution_data WHERE data LIKE ?) AS sealed";
    db.get(sql, ["%users-own-token-%", "%omniAuth%", "%p2.%"], (err, row) => {
      console.log(err ? "unavailable: " + err.message : "leaked=" + row.leaked + " opened=" + row.opened + " kept=" + row.kept + " softdeleted=" + row.softdeleted + " sealed=" + row.sealed);
    });
  ' 2>/dev/null | tr -d '\r' | tail -n 1 || true)"
  [ -n "$STORED" ] || STORED="unavailable: no answer from the container"
  case "$STORED" in "leaked=0 opened=0 "*|unavailable:*) break ;; esac
  sleep 1
done
case "$STORED" in
  "leaked=0 opened=0 kept=0 "*) echo "▸ n8n stored no execution data at all ($STORED)" ;;
  "leaked=0 opened=0 "*) echo "▸ n8n stored no opened request; it kept execution stubs holding only the sealed request ($STORED)" ;;
  leaked=*) echo "✗ n8n stored an opened request ($STORED; leaked = rows holding the user's token, opened = rows holding the gate's output)"; exit 1 ;;
  *) echo "::warning::could not read n8n's execution store ($STORED) — that n8n keeps no opened request is NOT verified on this image" ;;
esac
