# Automations and webhooks

The viewer exposes token-authenticated endpoints for restarting the app or rebooting the Raspberry Pi. These let a Home Assistant automation or wall button recover a display without signing into the management page.

## Configure the token

1. Open **Control → Restart Webhook**.
2. Select **Generate new token**, or enter a token and select **Save token**.
3. Select **Copy HA config** for an example using the current device address.

A saved token must be 16–256 printable ASCII characters with no spaces. One token grants both restart and reboot. Rotating it requires updating every caller.

The environment variable `UPV_WEBHOOK_SECRET` is used when no saved token is present. To disable webhooks, clear the saved token and remove any environment fallback.

## Endpoints

| Request | Action | Minimum interval between accepted calls |
| --- | --- | --- |
| `POST /api/webhook/restart` | Restart the viewer app | 10 seconds |
| `POST /api/webhook/reboot` | Reboot the whole Pi | 60 seconds |

Send the token in `X-UPV-Token` or `Authorization: Bearer <token>`. Query-string tokens are not supported. These endpoints use the token in place of a browser login session.

The minimum intervals apply independently to each action and are held in process memory. A restart clears that state. Avoid automation loops and allow the display time to recover.

## Home Assistant example

Replace the sample IP with your Pi's address. Store the token in Home Assistant's `secrets.yaml`.

~~~yaml
# configuration.yaml
rest_command:
  restart_protect_viewer:
    url: "http://192.0.2.20:8088/api/webhook/restart"
    method: post
    timeout: 10
    headers:
      X-UPV-Token: !secret protect_viewer_token

  reboot_protect_viewer:
    url: "http://192.0.2.20:8088/api/webhook/reboot"
    method: post
    timeout: 10
    headers:
      X-UPV-Token: !secret protect_viewer_token
~~~

~~~yaml
# secrets.yaml
protect_viewer_token: "replace-with-your-generated-token"
~~~

Call `rest_command.restart_protect_viewer` or `rest_command.reboot_protect_viewer` from a script, automation or dashboard button. Load the updated Home Assistant configuration before testing.

## Responses

| Status | Meaning |
| --- | --- |
| 200 | Request accepted |
| 401 | Token header missing |
| 403 | Token invalid |
| 429 | Too soon; inspect `Retry-After` |
| 503 | Webhook disabled because no token is configured |

Acceptance means the action was requested, not that the device has already recovered. Attempts are logged with the caller's address and outcome. Tokens are not written to those log entries.

The management server uses HTTP. Keep tokens and this endpoint on your trusted management network. Do not include a live token in screenshots, issue reports or public configuration examples.
