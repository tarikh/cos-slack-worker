#!/usr/bin/env bash
# Deploy from your laptop: push main, then pull/build/restart on the box.
# Set DEPLOY_HOST to your ssh alias. -t because systemctl restart needs sudo.
set -euo pipefail

DEPLOY_HOST="${DEPLOY_HOST:?set DEPLOY_HOST to your box's ssh alias}"

git push origin main

ssh -t "$DEPLOY_HOST" '
  set -e
  cd ~/cos-slack-worker
  git pull --ff-only
  npm ci
  npm run build
  sudo systemctl restart cos-slack-worker
  sleep 2
  systemctl --no-pager --lines=3 status cos-slack-worker
'
