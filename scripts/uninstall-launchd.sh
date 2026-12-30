#!/usr/bin/env bash
# Remove the bridge LaunchAgent. Keeps the token file and logs (they are not secrets to burn).
set -euo pipefail
LABEL="com.hermes.hic-bridge"
UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || echo "not loaded"
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 && echo "STILL loaded" || echo "gone"
pgrep -fl "bridge/hic.py serve" || echo "no process"
