# Contribute a Connect app

Connect apps are part of the Paseo Bots source repository. Submit a source pull request with a stable app ID and one repeatable read-only example.

## Register the app

Add an entry to [the app registry](../shared/connect.ts). A standard OAuth MCP app can reuse the existing provider. This example uses placeholder origins for a controlled test service.

```ts
"example-docs": {
  name: "Example Docs",
  icon: "example-docs",
  description: "connectExampleDocsDescription",
  provider: "remote-mcp",
  endpoint: "https://mcp.example.com/mcp",
  oauth: {
    kind: "discovery",
    origins: ["https://mcp.example.com", "https://accounts.example.com"],
    scopes: ["documents.read"],
  },
  readTools: ["search_documents", "read_document"],
},
```

Set the official MCP endpoint, permitted OAuth origins, and the minimum authorization scopes. Use the exact upstream tool names. Add the product icon to [the icon catalog](../shared/connect-icons.ts) and the English and Simplified Chinese descriptions to [the translations](../client/strings.ts). The registry supplies the app to settings, chat cards, and the server dispatcher.

The [remote MCP provider](../server/connect-mcp.ts) uses Streamable HTTP and discovers the upstream input schemas. When a registry entry declares `readTools`, the [connection service](../server/connect.ts) filters discovery and dispatch through that list. Composio filters direct tools against its server-side read allowlist at discovery and dispatch. The remote provider validates arguments against the current tool schema and preserves source links in results.

## Implement a provider when the protocol differs

Use the [provider contract](../server/connect-provider.ts). The [Feishu CLI adapter](../server/connect-lark.ts) illustrates an alternative authorization and transport.

- `inspect` reports host prerequisites. Keep it safe to call while rendering status.
- `authorize` supplies a verified OAuth URL through `onUrl` and passes the resulting server-side credential to `commit`. Honor the abort signal and clean up abandoned OAuth state. For an existing CLI login, `readSession` checks the host's active CLI identity and returns the account metadata for the connection.
- `tools` returns read tool metadata. `read` validates its arguments and performs the bounded read. Use a fixed CLI executable and argument array and verify that the CLI is still using the connected identity.
- Add `refresh` or `dispose` if the provider needs them. Emit only safe connection states and explicitly approved provider messages. Keep tokens, device codes, secrets, and unfiltered diagnostics server-side. Reuse [the HTTP proxy dispatcher](../server/http-proxy.ts) and honor the launching environment's proxy exclusions.

The host store isolates connection records by app. Disconnect invalidates the authorization revision and aborts active calls. The tool is available to verified Bot sessions, including delegated chats, scheduled runs and event tasks. Ordinary workspace sessions cannot use it. The app contract exposes tool discovery and invocation.

## Host setup

| App | Requirement | Authorization |
| --- | --- | --- |
| Obsidian | Desktop Obsidian with the official CLI enabled on the daemon host. | Reconnect existing vaults. Confirm each write in the original Bot chat. |
| Composio | A browser and access to Composio on the Paseo host | The CLI browser approval binds a user credential to the host. A consumer project scopes the shared Tool Router MCP. Manage individual apps, including Notion, in the Composio dashboard. |
| Feishu Docs | Install official `lark-cli` 1.0.101 or a compatible 1.x release on the host PATH. An absolute `PASEO_CONNECT_LARK_CLI` may point to the installed binary. | Configure the CLI on the Paseo daemon host. The plugin checks `lark-cli auth status --json` and uses its active user or app identity. Feishu evaluates permissions for each command. |
| Apple apps | Paseo daemon on macOS with Node.js 20 or later. The plugin includes `mcp-icloud` 2.1.4. | Select **Connect** to check the local MCP server. macOS manages Automation access per app. |
| Email | Use the existing account and provider requirements. | The **Email** row opens existing mailbox management. Sending and mail modifications keep their existing authorization and review behavior. |

Run browser OAuth from the desktop on the same machine as the Paseo daemon. The OAuth listener binds only to IPv4 loopback on an available port. Use a demo vault to verify Obsidian writes.

### Connect Obsidian

1. Install a compatible [Obsidian desktop build](https://obsidian.md/help/cli). Enable **Settings → General → Command line interface**. Follow the registration prompt if required. Run `obsidian help` as the daemon user. The connector looks for the executable in the daemon's trusted PATH and also checks the bundled macOS CLI. A first command can launch Obsidian and bring its window forward.
2. Verify that `obsidian vaults verbose` lists the intended vaults. Give each vault a unique name. The connector checks the vault name, base path and ID on every operation. Use an isolated desktop profile with a demo vault for testing.
3. Select **Connect** in the chat card or **Connect apps**. A single vault connects directly. With multiple vaults, check the ones to share with your Bots and choose **Connect selected**. The CLI uses the desktop user’s permissions. No API key is required. Reconnect to replace an old connection. Open **Details** to see the connected vaults, add more or disconnect one. Changing the vault list invalidates outstanding reviews.
4. In both foreground and background chats, search for a phrase across two vaults with the same Markdown path. Check the vault name in each result. Read one exact path using the vault name. Review the proposed vault, path and content before confirming a create, append or replacement. Cancel a separate draft. Edit a note between staging and confirmation and verify a conflict. Read again and review a new draft. Verify duplicate creates fail and disconnecting or reconnecting invalidates pending reviews.

The adapter calls the official CLI's `eval` command with a fixed program and encoded JSON data. The Bot cannot supply executable code. Local processes with permission to inspect command arguments can see the encoded data. Search checks Markdown text for a case-insensitive substring and returns up to 20 notes per vault. A large vault can exceed the CLI timeout.

Updates check the SHA-256 version and compare the exact text inside `Vault.process`. Creation checks for an existing path and calls `Vault.create`. External editors and sync clients can still race the final write, including between the existence check and creation. After a timeout or lost response, inspect the note before proposing another write. A running desktop operation can finish after the CLI exits.

### Connect Feishu Docs from a terminal

1. Use the same OS account that runs the Paseo daemon. If you use a non-default CLI configuration directory, set the same `LARKSUITE_CLI_CONFIG_DIR` and, if applicable, `LARKSUITE_CLI_DATA_DIR` in the daemon's launch environment.
2. If the CLI has no app configuration, run `lark-cli config init --new --brand feishu` and complete the CLI prompts.
3. Run `lark-cli auth status`. The CLI can use an app identity or a user identity. If you want to act as a user, sign in through the CLI with the scopes needed for your work. The following example requests document read and search scopes.

   ```sh
   lark-cli auth login --scope "docx:document:readonly wiki:node:read search:docs:read"
   lark-cli auth status
   ```

4. In **Connect apps**, select **Connect** or **Check again** for **Feishu Docs**. Select **Details** to see the active identity. Paseo displays the CLI name when available, or the identity type. The CLI manages its own credentials. **Disconnect** removes the connection from Paseo and leaves the terminal login available.

If Feishu reports that data security policy blocks the requested scope, ask your Feishu organization administrator to review the policy and the CLI app's document permissions. Give them the Feishu error from the terminal or **Connect apps**, depending on where the request failed. If the organization policy permits the app and Feishu still refuses the scope, contact Feishu support with the error and any request ID shown by the CLI.

### Connect Apple apps

Select **Connect** beside **Apple apps** on the Mac that runs the Paseo daemon. The [Apple apps provider](../server/connect-apple.ts) starts [mcp-icloud](https://github.com/MrGo2/icloud-mcp) in local mode over standard input and output. The connection record contains no Apple credentials. On the first read from an app, macOS can ask whether the Paseo host may control it. Manage that access under **System Settings → Privacy & Security → Automation**. Reading Messages additionally requires `imsg` on the host and macOS Full Disk Access.

The registry lists read tools for Calendar, Mail, Contacts, Reminders, Notes, Messages, and Safari. Tool results may go to the Bot's model provider. **Disconnect** removes the Paseo connection. System Settings manages the separate macOS grants.

## Verify and submit the PR

Run type checks and the connector tests.

```sh
npm run typecheck
npm test
node --experimental-strip-types --test tests/connect.test.mjs tests/connect-providers.test.mjs tests/connect-composio.test.mjs tests/agent-scope.test.mjs
```

In an isolated Paseo Web instance, open **Settings → Plugins → Paseo Bots → Connect apps**. Check the app's initial, pending, successful, cancelled, and disconnected states. In a foreground Bot chat, try “Summarize the project plan in Example Docs and include the source link.” Complete authorization only through the card and use **Continue query** or **Continue request**, as shown on the card. Verify that a second Bot can use the same host connection and that an ordinary workspace chat has no `bot_connect` tool. Check an old chat after disconnect. A controlled OAuth/MCP service can verify the protocol when provider accounts are unavailable.

Include the registry, localized assets, provider code if needed, and the read-only test and example prompt. Document permissions and any account or host versions that still need real-world verification. See [Composio consumer agents](https://docs.composio.dev/docs/consumer-agents), and the [official Feishu CLI](https://github.com/larksuite/cli).
