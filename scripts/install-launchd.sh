#!/usr/bin/env bash
# Install / reinstall the Hermes in Chrome bridge as a per-user LaunchAgent.
# Idempotent: boots out any previous copy before bootstrapping the new one.
set -euo pipefail

LABEL="com.hermes.hic-bridge"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST_SRC="$REPO/deploy/$LABEL.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"
LOGDIR="$HOME/.hermes/browser-bridge"

mkdir -p "$LOGDIR" "$HOME/Library/LaunchAgents"
touch "$LOGDIR/bridge.log" "$LOGDIR/bridge.err.log"

# Refuse to install a plist pointing at a missing interpreter or script.
PY="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$PLIST_SRC")"
SCRIPT="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$PLIST_SRC")"
[ -x "$PY" ] || { echo "interpreter missing: $PY"; exit 1; }
[ -f "$SCRIPT" ] || { echo "bridge script missing: $SCRIPT"; exit 1; }

launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
cp "$PLIST_SRC" "$PLIST_DST"
launchctl bootstrap "gui/$UID_NUM" "$PLIST_DST"
launchctl enable "gui/$UID_NUM/$LABEL"

sleep 2
launchctl print "gui/$UID_NUM/$LABEL" | grep -E "state|pid|program =|path =" || true
curl -s --max-time 3 "http://127.0.0.1:${HIC_PORT:-8787}/health" || echo "(health not up yet)"
