#!/bin/bash
# SportJunkie — start/stop/status
cd "$(dirname "$0")"
PORT=${SPORTJUNKIE_PORT:-9150}

case "$1" in
  start)
    fuser -k ${PORT}/tcp 2>/dev/null; sleep 1
    nohup node server.js > "$(dirname "$0")/sj.log" 2>&1 &
    sleep 4
    if curl -s --max-time 3 "http://127.0.0.1:${PORT}/" > /dev/null; then
      echo "🎯 SportJunkie running: http://$(hostname -I | awk '{print $1}'):${PORT}"
    else
      echo "❌ Failed to start — check sj.log"; exit 1
    fi
    ;;
  stop)
    fuser -k ${PORT}/tcp 2>/dev/null
    echo "SportJunkie stopped."
    ;;
  status)
    if curl -s --max-time 3 "http://127.0.0.1:${PORT}/" > /dev/null; then
      echo "🎯 SportJunkie: RUNNING on port ${PORT}"
      curl -s "http://127.0.0.1:${PORT}/api/board?password=<your-password>" | python3 -c "
import json,sys
try:
  d=json.load(sys.stdin)
  print(f'   {len(d[\"games\"])} games on the board')
  top=sorted(d['games'],key=lambda g:-g['lock']['score'])[:3]
  for g in top: print(f\"   {g['lock']['gradeEmoji']} {g['lock']['grade']} {g['lock']['score']:3d} {g['sport'].upper():4} {g['away']['abbr']} @ {g['home']['abbr']}\")
except Exception as e: print('   (no data yet)')"
    else
      echo "❌ SportJunkie: not running — ./sj.sh start"
    fi
    ;;
  *)
    echo "Usage: ./sj.sh {start|stop|status}"
    ;;
esac
