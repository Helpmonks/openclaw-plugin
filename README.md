# Helpmonks OpenClaw plugin

Start an OpenClaw agent turn when a [Helpmonks event](https://docs.helpmonks.com/guide/extensions/mailbox-events#event-types) matches your subscription. The Gateway connects to Helpmonks over [server-sent events (SSE)](https://docs.helpmonks.com/guide/extensions/mailbox-events#stream-with-sse).

The agent receives event IDs, routing IDs, the event type and a timestamp. It uses the [Helpmonks MCP server](https://docs.helpmonks.com/mcp/setup) to look up the conversation. If lookup fails, the agent is instructed to report the failure and stop. The plugin does not send email.

## Upgrade from helpmonks-events

If you installed an earlier GitHub build, disable it with `openclaw plugins disable helpmonks-events`. Stop the Gateway. Back up the configuration and the entire `<stateDir>/plugins/helpmonks-events/` folder before installing the new build.

Follow the installation steps below. Copy your old plugin settings to `plugins.entries.openclaw-plugin.config` and update any plugin allowlist. Keep the old plugin disabled. Use the same Gateway state directory, credentials, agent and filters. Enable only `openclaw-plugin` and start the Gateway.

On first start, the plugin moves the old state folder to `<stateDir>/plugins/openclaw-plugin/`. Pending deliveries keep their original retry keys. If both folders contain state, startup stops to protect your checkpoints. Back up both folders and reconcile their saved positions before retrying. Do not delete queued events.

## Install from a registry

Use OpenClaw 2026.12.13 or later. Choose one installation method. Review the [source](https://github.com/Helpmonks/openclaw-plugin) and permissions before accepting them.

**[ClawHub](https://clawhub.ai/helpmonks/plugins/openclaw-plugin)**

```sh
openclaw plugins install @helpmonks/openclaw-plugin --accept-capabilities
```

**[npm](https://www.npmjs.com/package/@helpmonks/openclaw-plugin)**

```sh
openclaw plugins install npm:@helpmonks/openclaw-plugin --force --accept-capabilities
```

The npm command confirms that you trust the package and can replace an existing installation. Continue with [Gateway configuration](#configure-the-gateway).

## Install from GitHub

Clone the repository. Review the source and requested permissions before installing. The `--force` option confirms that you trust this local source and can replace an existing installation.

```sh
git clone https://github.com/Helpmonks/openclaw-plugin.git
cd openclaw-plugin
npm pack --ignore-scripts
openclaw plugins install --force --accept-capabilities ./helpmonks-openclaw-plugin-0.1.0.tgz
```

Use the archive name printed by `npm pack` if the version changes. The package name is `@helpmonks/openclaw-plugin`. OpenClaw uses the plugin ID `openclaw-plugin` for configuration. The plugin stays disabled until you configure it.

## Configure the Gateway

Follow the [Helpmonks setup guide for OpenClaw](https://docs.helpmonks.com/guide/extensions/mailbox-events#openclaw) to connect your mailbox and test the first event.

1. [Create a personal access token](https://docs.helpmonks.com/integrations/access-tokens) in **Profile settings → Access Tokens**. Set `HELPMONKS_EVENT_TOKEN` in the Gateway process environment.
2. Set `HELPMONKS_MCP_TOKEN` to a separate [Helpmonks MCP credential](https://docs.helpmonks.com/mcp/authentication#personal-access-token) for the same account and region. Limit access to the mailboxes the agent needs.
3. Keep both values out of the repository, agent instructions and chat. Use only a trusted API origin. The plugin sends the event token to that origin.

The example below uses the US region. Merge these settings into your OpenClaw configuration and replace `triage` with an existing agent ID. For EU accounts, use `https://api.helpmonks.eu` and `https://mcp.helpmonks.eu/mcp`.

```json
{
    "plugins": {
        "entries": {
            "openclaw-plugin": {
                "config": {
                    "baseUrl": "https://api.helpmonks.com",
                    "agentId": "triage"
                }
            }
        }
    },
    "mcp": {
        "servers": {
            "helpmonks": {
                "transport": "streamable-http",
                "url": "https://mcp.helpmonks.com/mcp",
                "headers": { "Authorization": "Bearer ${HELPMONKS_MCP_TOKEN}" },
                "toolFilter": { "include": ["get_conversation"] }
            }
        }
    }
}
```

Allow the agent to use `get_conversation` and give it instructions for the events you select. Treat conversation content as untrusted. Keep the integration read-only and require human approval before sending messages.

Enable the plugin and restart the Gateway.

```sh
openclaw plugins enable openclaw-plugin --accept-capabilities
openclaw gateway restart
```

Send a test email to an accessible mailbox and look for the arrival event in the agent's sessions. Other events, such as an automatic assignment, can start additional turns. The plugin queues an agent turn without posting to a chat channel. Check the turn to verify that the MCP lookup also succeeded.

## Choose events and mailboxes

By default, the plugin subscribes to all seven events across all mailboxes your token can access. Set `mailboxes` to an array of mailbox IDs to narrow the subscription. Set `tokenEnv` to use a different environment variable for the event token.

| Event | When it happens |
| --- | --- |
| `email.received` | All incoming emails, including replies |
| `email.reply.received` | Incoming replies only |
| `conversation.assigned` | A conversation is assigned to the token owner |
| `note.mentioned` | Someone mentions the token owner in a shared note |
| `reminder.due` | Due reminders for the token owner |
| `conversation.status.changed` | Conversation status changes |
| `email.action.required` | Triage moves a conversation with incoming mail to Act |

### Turn off individual events

In `plugins.entries.openclaw-plugin.config`, add `types` alongside `agentId`. Copy this list and [remove the events you want to turn off](https://docs.helpmonks.com/guide/extensions/mailbox-events#turn-off-individual-events). For example, remove `"conversation.status.changed"` to skip status changes. Keep at least one event and restart the Gateway with `openclaw gateway restart`.

```json
{
  "agentId": "triage",
  "types": [
    "email.received",
    "email.reply.received",
    "conversation.assigned",
    "note.mentioned",
    "reminder.due",
    "conversation.status.changed",
    "email.action.required"
  ]
}
```

- **Restore all seven events** by removing the `types` setting.
- **Receive only replies** by setting `"types": ["email.reply.received"]`.
- **Stop all email arrival alerts** by removing both `email.received` and `email.reply.received`. The first includes replies. With both enabled, the plugin combines the two arrival alerts into one agent turn.
- **Pause all events** by disabling the plugin. An empty `types` list is invalid.

## Update the plugin or change filters

For a GitHub installation, run `git pull --ff-only` in the plugin checkout. Review the changes, repeat the pack and install commands, and restart the Gateway. Preserve the existing plugin ID and state directory.

After you install the updated plugin, an existing `types` list stays in effect. If you previously omitted `types`, the updated plugin subscribes to all seven events. To keep the previous behavior, set `"types": ["email.received"]` before restarting.

**Keep the Gateway state directory** and use the same agent, API region, token, token environment variable and mailbox selection during the upgrade. If you manage your own Helpmonks server, update it before updating the plugin.

When you switch from `email.received` to all seven events, the plugin first resumes your email subscription. It retries pending deliveries with their original IDs and catches up on incoming mail you can still access. The seven-event stream starts at the same point where the email replay ends. Mail that arrives during the switch stays available.

### Recover queued mail after an earlier upgrade

If an earlier version started the seven-event stream before finishing the email queue, restart the Gateway with the updated plugin. Keep both subscription files. The plugin replays all accessible queued emails in order through the saved seven-event position. It then resumes the seven-event stream from that position, so newer events stay in order.

The plugin saves progress after the Gateway accepts each email. If the Gateway restarts between emails, recovery continues with the next one. If a delivery failed, the plugin retries it with the same delivery ID. For example, if the Gateway accepted email A and stopped while accepting B, the plugin retries B before moving on to C.

Earlier versions used different delivery IDs for the two subscriptions. An email already processed on the seven-event stream can start another turn during recovery. Check the email ID in the agent’s sessions before repeating an action.

Other filter combinations keep separate positions and start with future events on first use.

### Check for missed emails after an upgrade

If the Gateway log says **“An earlier upgrade may have skipped queued emails”**, check the mail that arrived around the upgrade. An older plugin could save its place past waiting emails if the first email became unavailable. A successful upgrade could leave the same record. The warning appears once per affected subscription. New events continue to arrive.

If a newer email is waiting for a retry, the Gateway logs the warning before retrying that email with its original delivery ID. Even if the retry succeeds, check for earlier missed emails using the steps below.

1. Keep both subscription files in place. Check the affected mailboxes from the last email you know the agent handled through the upgrade.
2. For the last seven days, request `GET /api/v1/events?types=email.received` with the same token, region and mailbox filters. Start without `after`. Use `next_cursor` as `after` for each following page. For older mail or gaps in the history, check the conversations in Helpmonks.
3. Match each `email_id` with the agent’s sessions. The same email can have different event IDs across subscriptions.
4. Open each unmatched conversation and check what your team already did. Handle any outstanding email manually. Leave the saved positions unchanged to avoid repeating completed work.

## Recover a subscription

A new subscription starts with future events. The plugin saves the initial and periodic checkpoints and advances past an event after the Gateway accepts its turn. Reconnects use the saved cursor. If an interrupted handoff is replayed, the plugin retries with the same idempotency key. Keep the Gateway state directory across restarts.

[On HTTP 410](https://docs.helpmonks.com/guide/extensions/mailbox-events#recover-an-expired-subscription), the plugin stops the subscription. Check the token owner, filters, and mailbox access. Reconcile missed events with [the event history](https://docs.helpmonks.com/guide/extensions/mailbox-events#poll-for-events) and relevant mailbox activity. Events expire after seven days. Stop the Gateway. Back up and move only the state file named in the error out of `<stateDir>/plugins/openclaw-plugin/`. Restart the Gateway to start a fresh subscription.

## Troubleshooting

- **No events**. Check the Gateway logs, agent ID, token environment variable, API region and mailbox access. Check that the Gateway can reach the event stream over HTTPS. Send a new test message after the subscription connects.
- **The agent cannot read the conversation**. [Check the MCP server URL](https://docs.helpmonks.com/mcp/tips#troubleshoot-a-connection), credential and permission to call [`get_conversation`](https://docs.helpmonks.com/mcp/tools#conversations). A saved event position means the Gateway accepted the turn. It does not confirm that lookup succeeded.
- **Pause processing**. Run `openclaw plugins disable openclaw-plugin` and restart the Gateway. Keep the state directory for recovery. Revoke unused credentials if you retire the integration.

## Development and support

Run `pnpm test` from a source checkout. The tests use a local event server and synthetic mail. They need no Helpmonks credentials. See the [release checklist](https://github.com/Helpmonks/openclaw-plugin/blob/develop/docs/releasing.md) for package verification.

[Report issues](https://github.com/Helpmonks/openclaw-plugin/issues) with the OpenClaw and plugin versions. Remove tokens, customer data, event IDs and state files from reports.

[Helpmonks](https://helpmonks.com/) · [Documentation](https://docs.helpmonks.com/) · [Privacy policy](https://helpmonks.com/privacy-policy/) · [Terms of service](https://helpmonks.com/terms-of-service/) · [AGPL-3.0-only](https://github.com/Helpmonks/openclaw-plugin/blob/develop/LICENSE)
