# Change Control — 2.2.0 — Reboot webhook

**Version:** 2.1.9 → **2.2.0**
**Date:** 2026-10-11
**Type:** Feature addition. No schema change, no system-side change.
**Deployment:** Web interface only — **Update Web Interface (from zip)**. No SSH.

---

## 1. Requirement

The restart webhook added in 2.1.8/2.1.9 works. The wall remote has a second
button, so: one button restarts the app, the other reboots the whole Pi.

## 2. What already existed

No new privilege was needed. `sysmanage.rebootSystem()` already spawns
`sudo -n /sbin/reboot` detached, and `setup.sh` already installs the sudoers
rule `${RUN_USER} ALL=(root) NOPASSWD: /sbin/reboot`. The authenticated
`POST /api/reboot` has driven the Controls tab's **Reboot Pi** button since
before this change. 2.2.0 only adds a token-authenticated door to the same
capability.

This is why the patch stays web-updater-only: nothing system-side changes.

## 3. Changes

### 3.1 `src/main/webhook.js` — generalised to two actions

`decideRestart()` became `decide({ action, ... })`, where `action` is
`'restart'` or `'reboot'`. The authorisation logic is identical for both — only
the debounce window, the log prefix and the success body differ.

```js
const MIN_INTERVAL_MS = {
  restart: 10000,
  reboot:  60000,
};
```

**Reboot gets a 60-second window, not 10.** A Pi takes roughly a minute to come
back, during which the button is still live from the caller's point of view. A
10-second window would let an impatient second press stack another reboot onto a
machine that is already going down.

An unrecognised action **throws** rather than defaulting. A typo in a route must
not quietly authorise a different capability.

### 3.2 `src/main/webserver.js`

* `POST /api/webhook/reboot` added alongside `/api/webhook/restart`, matched by
  **exact path equality, not a prefix**. A `startsWith('/api/webhook/')` match
  would expose anything later added under that path; there is a test for this.
* Both routes share one handler, `handleWebhookAction(action, …)`.
* **Separate debounce timestamps per action.** A recent app restart must not
  throttle a reboot, and vice versa — they are different capabilities with
  different windows.
* Any method other than POST returns 405 with `Allow: POST`.

### 3.3 One token covers both

Deliberate. Anyone holding the token can already restart the app in a loop, so
the marginal exposure of adding reboot is small, and a second secret would mean
more Home Assistant configuration for no practical gain. The code path takes the
token per request, so splitting them later needs no redesign.

Say so if you would rather have separate tokens — it is a small change.

### 3.4 Controls tab

The **Restart Webhook** card's generated snippet now contains both
`rest_command` entries, annotated with what each costs:

```yaml
rest_command:
  restart_viewport1:
    url: "http://192.168.12.34:8088/api/webhook/restart"
    method: post
    timeout: 10
    headers:
      X-UPV-Token: "<token>"

  reboot_viewport1:
    url: "http://192.168.12.34:8088/api/webhook/reboot"
    method: post
    timeout: 10
    headers:
      X-UPV-Token: "<token>"

# Call from a script, automation or button:
#   service: rest_command.restart_viewport1   # app only, ~5s
#   service: rest_command.reboot_viewport1    # whole Pi, ~60s
```

Every backslash in that builder is **doubled in the source**. This code lives
inside the `PAGE_HTML` template literal, where a single `\n` is consumed by Node
at module load and emitted as a real newline — the defect that broke login in
2.1.8. The served page is now parsed by a test on every run.

## 4. Testing

**832 passed / 0 failed** (817 on 2.1.9).

* `test/main/webhook.test.js` — 49 tests (39 before). New reboot suite covers:
  correct token accepted; the success body distinguishing `rebooting` from
  `restarting`; the log line naming the action; fail-closed with no token;
  401 missing / 403 wrong; the 60-second window rejecting at 30s where restart
  would allow; acceptance at 60s; the token never logged; an unknown action
  throwing; and `ACTIONS` listing exactly the supported capabilities.
* `test/main/webserver-login.test.js` — 23 tests (18 before). Adds the reboot
  route's refusal paths, the exact-path-match guard, and an **end-to-end
  debounce test**: an accepted restart followed immediately by another returns
  429 with `Retry-After`.

### 4.1 Safety constraint in the tests

The reboot **accept** path is never exercised over HTTP. A valid token on
`/api/webhook/reboot` would spawn `sudo -n /sbin/reboot` on whatever machine is
running the suite. Acceptance is covered by the pure `decide()` tests, which
have no side effects. The restart accept path *is* exercised, because
`restartApp()` honours `UPV_UNDER_LAUNCHER` and the test's electron stub makes
`app.exit()` a no-op.

### 4.2 Regression verification

Each guarantee was confirmed to fail when broken, then restored and checked
byte-identical:

| Re-introduced bug | Caught by |
|---|---|
| Reboot sharing the restart 10s window | `webhook.test.js` (1 failure) |
| Unknown action defaulting instead of throwing | `webhook.test.js` (1 failure) |
| Route match loosened to `startsWith` | `webserver-login.test.js` (1 failure) |
| Accepted timestamp never recorded | `webserver-login.test.js` (1 failure) |

Honest note: the first attempt at that last check targeted the wrong
indentation, so the patch silently did not apply and the suite passed. A
regression test that "passes" after an edit you believe you made is worthless —
the edit must be asserted, not assumed. It was redone with the replacement
verified before the run.

A fifth case — a *shared* debounce timestamp across both actions — is **not**
caught end-to-end, because that would require an accepted reboot. It is covered
by the pure `decide()` tests and by the separate-state design.

## 5. Risk assessment

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Accidental press of a wall button | **Medium** — it is a physical button | ~60 s with the display down | 60 s debounce stops repeats; add a confirmation or a hold-to-activate in the Home Assistant script if the button is somewhere easy to brush |
| Token leaks and someone reboots the kiosk | Low | ~60 s outage, repeatable at 1/min | Every attempt logged with source IP; *Generate new token* rotates instantly; port 8088 should be on a trusted VLAN |
| Reboot fires while an update is mid-build | Low | Build lost; install untouched (the updater only swaps on success) | Re-run the update |
| Rollback | — | None | Additive route and settings key; 2.1.9 and 2.1.7 ignore both |

**Reboot is more disruptive than restart**: the display is dark for about a
minute, and anything mid-flight is lost. Worth putting the two buttons somewhere
they cannot be confused.

## 6. Deployment

1. Update tab → **Update Web Interface (from zip)** → upload → wait for the build.
2. Press **Restart**. Badge reads **2.2.0**.
3. Controls tab → **Restart Webhook** → *Copy HA config* — it now contains both
   commands. The existing token keeps working; no need to regenerate.
4. Add the `reboot_*` command and point the remote's second button at it.

Test from a shell before wiring the button, so a mistake does not reboot
something unexpected:

```bash
curl -i -X POST -H "X-UPV-Token: <token>" http://<pi>:8088/api/webhook/restart
```

Expect `200` and `{"ok":true,"restarting":true}`. The reboot endpoint answers
the same way with `{"ok":true,"rebooting":true}` — and then reboots, so only
run that one when you mean it.

Rollback, which needs no web UI:

```bash
sudo /opt/unifi-protect-viewer/upv-swap-install.sh rollback
pkill -f "^/opt/unifi-protect-viewer/unifi-protect-viewer --fullscreen"
```

## 7. Follow-up

1. **Stuck-display watchdog** — still the better answer than pressing anything.
2. **Rotate the `viewport` Protect account password.** Still outstanding.
3. Reconcile `package.json` 1.1.3 vs `WEBCONFIG_VERSION` 2.2.0.
4. Move `PAGE_HTML` to a real `.html` file on disk — removes the escaping hazard
   permanently rather than testing for it.
5. The updater invokes the swap helper with no `cwd`, so it inherits the app's.
   After a rollback that directory no longer exists and every spawned shell logs
   `getcwd: cannot access parent directories`. Harmless, but it looks alarming
   and could mask a real error. Setting `cwd: '/'` would fix it.
