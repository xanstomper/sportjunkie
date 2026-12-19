#!/usr/bin/env python3
"""Push SportJunkie data from local radar to the Zynema VPS relay over SSH.

Secrets are NOT in this file:
  - push key   : ~/.config/sj-push.key   (chmod 600)
  - api password: env ACCESS_PASSWORD or ~/.config/sj-access-password (chmod 600)
"""
import json, os, subprocess, urllib.request
from pathlib import Path

LOCAL = os.environ.get("SJ_LOCAL", "http://127.0.0.1:9150")
VPS_HOST = os.environ.get("SJ_VPS", "vermes")

def _secret(env_name, file_name, default=""):
    v = os.environ.get(env_name)
    if v:
        return v
    p = Path.home() / ".config" / file_name
    if p.exists():
        return p.read_text().strip()
    return default

PUSH_KEY = _secret("SJ_PUSH_KEY", "sj-push.key")
PASSWORD = _secret("ACCESS_PASSWORD", "sj-access-password")

PUSH_CMD = ["ssh", VPS_HOST,
    "curl -s --max-time 20 -X POST --data-binary @- 'http://127.0.0.1:9160/push?key=" + PUSH_KEY + "'"]

def fetch(path):
    with urllib.request.urlopen(f"{LOCAL}{path}?password={PASSWORD}", timeout=10) as r:
        return json.load(r)

def main():
    if not PUSH_KEY:
        print("push failed: no push key (~/.config/sj-push.key)")
        return 1
    try:
        payload = json.dumps({
            "board": fetch("/api/board"),
            "betmaps": fetch("/api/betmaps"),
            "injuries": fetch("/api/injuries"),
        }).encode()
    except Exception as e:
        print(f"fetch failed: {e}")
        return 1
    try:
        proc = subprocess.run(PUSH_CMD, input=payload, capture_output=True, timeout=30)
        out = proc.stdout.decode().strip()[:60]
        err = proc.stderr.decode().strip()[:100]
        print(f"push: {out} {err}")
        return 0 if b"ok" in proc.stdout else 1
    except Exception as e:
        print(f"push failed: {e}")
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
