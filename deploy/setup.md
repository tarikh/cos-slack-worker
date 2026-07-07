# Box bootstrap (run once)

Gets the worker from zero to answering in Slack. All commands run on your box
(any small VPS works — 1GB RAM is plenty) unless marked **[laptop]** or
**[browser]**.

Prerequisite: a private brain repo on GitHub, built per
[founder-cos](https://github.com/tarikh/founder-cos). The worker is the Slack
surface for that brain; without one it has nothing to answer from.

## 1. Slack app **[browser, ~10 min]**

1. https://api.slack.com/apps → **Create New App** → **From a manifest** → pick
   the workspace → paste `slack-manifest.yml` → Create. (Double-check the
   workspace picker — creating in the wrong one costs you a token round-trip.)
2. **Basic Information → App-Level Tokens** → Generate token, name `socket`,
   scope `connections:write` → copy the `xapp-…` token.
3. **Install App** → Install to Workspace → copy the **Bot User OAuth Token**
   (`xoxb-…`).
4. Create a **private channel** for you and the bot, then `/invite @cos` there.
5. Your member ID: your profile → **⋮** → **Copy member ID** (`U…`).
6. The channel ID: channel name → scroll to the bottom of the About tab (`C…`).

## 2. Claude auth **[laptop]**

Option A — subscription OAuth token ($0 marginal on Pro/Max):

```bash
claude setup-token     # browser OAuth, prints a 1-year token — copy it
```

Option B — API key from console.anthropic.com. Pay-per-token; the worker's
`DAILY_USD_CAP` hard stop arms automatically when `ANTHROPIC_API_KEY` is set.

## 3. Node (Active LTS) on the box

NodeSource, not nvm — systemd needs a stable `/usr/bin/node` path.

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version
```

## 4. Repos on the box

```bash
# deploy key scoped to the brain repo only
ssh-keygen -t ed25519 -f ~/.ssh/brain_deploy -N "" -C "cos-worker@$(hostname)"
cat ~/.ssh/brain_deploy.pub
# [browser] github.com/you/your-brain → Settings → Deploy keys → Add key
#           (tick "Allow write access" if you'll enable AGENT_WRITES=1)

cat >> ~/.ssh/config <<'EOF'
Host github-brain
  HostName github.com
  User git
  IdentityFile ~/.ssh/brain_deploy
EOF

git clone git@github-brain:you/your-brain.git ~/your-brain
git clone https://github.com/tarikh/cos-slack-worker.git ~/cos-slack-worker
cd ~/cos-slack-worker && npm ci && npm run build
```

Set git identity in the brain clone (captures will read as the worker):

```bash
cd ~/your-brain
git config user.name  "CoS Worker"
git config user.email "cos-worker@$(hostname)"
```

## 5. Secrets

```bash
cp ~/cos-slack-worker/.env.example ~/.cos-slack-worker.env
chmod 600 ~/.cos-slack-worker.env
nano ~/.cos-slack-worker.env   # fill: xoxb, xapp, member ID, channel ID, token, BRAIN_DIR
```

Leave `WORKER_MODE=echo` for the first boot. Flip to `agent` once echo works;
set `AGENT_WRITES=1` only when you trust it to commit captures.

## 6. systemd

```bash
cd ~/cos-slack-worker/deploy
sed "s/YOURUSER/$(whoami)/g" cos-slack-worker.service        | sudo tee /etc/systemd/system/cos-slack-worker.service        >/dev/null
sed "s/YOURUSER/$(whoami)/g" cos-slack-worker-notify.service | sudo tee /etc/systemd/system/cos-slack-worker-notify.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now cos-slack-worker
journalctl -u cos-slack-worker -f    # expect: "cos-slack-worker up · mode=echo …"
```

## 7. Acceptance (from your phone)

- Message in the channel → 👀 within ~2s, `echo: …` reply in-thread, 👀 swaps to ✅.
- `sudo systemctl restart cos-slack-worker` → still answers.
- Kill the node process → auto-restarts within ~10s. (If you test this over
  ssh with `pgrep -f`, note the pattern also matches your own remote shell —
  kill by PID from `systemctl status` instead.)

Then flip `WORKER_MODE=agent`, restart, and ask it something only your brain
knows.

## Triage

| Symptom | Meaning / fix |
|---|---|
| `invalid_auth` in journal | bad `SLACK_BOT_TOKEN` (xoxb) |
| `not_authed` / connect failure at startup | bad `SLACK_APP_TOKEN` (xapp) |
| bot silent, no journal lines on message | bot not a member of the channel, wrong `CHANNEL_ID` / `OPERATOR_SLACK_USER_ID`, or the channel is private and the app lacks `groups:history` + `message.groups` (in the manifest here, but not in older apps) |
| service down, won't restart | restart-storm brake tripped (5 fails/10 min; a ⚠ was posted to the channel). Fix the cause, then `sudo systemctl reset-failed cos-slack-worker && sudo systemctl start cos-slack-worker` |
| brain writes failing | deploy key lacks write access; `cd ~/your-brain && git push origin HEAD:main` by hand to see the real error |

Logs: `journalctl -u cos-slack-worker -f` (rotation is journald's problem — no
logrotate needed). Hourly `healthz` lines carry RSS + spend.

## Deploys after setup

From your laptop: `DEPLOY_HOST=mybox ./deploy/deploy.sh`
(push → pull/build/restart on the box).
