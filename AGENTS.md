# Paseo Bots development guidelines

## Background chats

- Support foreground and background Bot chats by default. Only restrict background chats when the user explicitly requests it. Apply the same Bot ownership checks and user confirmation requirements in both contexts.

## Network requests

- Outbound requests during development, debugging, and runtime must use the proxy environment inherited from the launching terminal. Read `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and their lowercase equivalents, and honor `NO_PROXY` and `no_proxy`. Ordinary local loopback services connect directly through the exclusion rules.
- Bots must connect directly to a Paseo daemon verified to be on the same machine. Accept only loopback endpoints, supported local Unix sockets, and IP addresses confirmed to be assigned to a local network interface. This connection is independent of `NO_PROXY` and `no_proxy`. Keep local authentication credentials out of the proxy.
- These rules apply to HTTP APIs, WebSocket, IMAP, SMTP, and child processes. Pass proxy configuration explicitly to clients that cannot read it from the environment. Report proxy connection failures. Never fall back silently to a direct connection or hard-code proxy addresses or credentials.
- When adding or changing a network entry point, verify the proxy path and `NO_PROXY` exclusions.

## Design principles

**Treat an unattractive UI, awkward animation, or an interaction that feels unnatural as a bug.**

### Visual design

- Never use small text purely for decoration.
- Omit explanations that add no value.
- Keep slogans off task screens unless they serve a clear purpose.
- Leave enough space between elements to avoid crowding the screen.
- Avoid turning every section into a card or nesting containers unnecessarily.
- Use color, shadows, and gradients only when each serves a purpose.
- Dense layouts are welcome when the visual hierarchy is clear.

### Interaction design

- Keep complexity under the hood and the interface as simple as possible.
- Preserve spatial continuity in motion. Make it clear where an element comes from and where it goes.
- Give immediate feedback after every user action.
- Reveal secondary controls as needed.
- Keep routine interactions understated. Save expressive touches for meaningful moments.

### Product copy

- Write conversationally. Express one idea per sentence.
- Avoid the language of requirements documents, engineering jargon, and consulting reports.
- Leave internal architecture and implementation details out of user-facing copy.
- If you can cut 30% of the words without losing meaning, do it and look for more to cut.
- Show users the result. Keep background work unobtrusive.

### Product philosophy

- A working feature is the bare minimum.
- Use real product interactions in every demo whenever possible.
- Even onboarding that users see only once deserves four or five rounds of refinement.
- Use one consistent design language across the product.
- AI handles implementation. People lead product decisions and make the final aesthetic calls.

## UI baseline

- Read [DESIGN.md](DESIGN.md) before designing, implementing, or reviewing UI changes.
- When adding or changing shared components, reuse the existing components in `client/ui.tsx` first. If you need a new primitive, check the [React Native Reusables source](https://github.com/founded-labs/react-native-reusables/tree/main/packages/registry/src/nativewind/components/ui), and copy it to `client/rnr` as needed. Record the upstream commit and source file and retain the MIT license. Adapt it with React Native `style`, the Paseo theme, and `UiMetrics`. Keep the existing dependencies and plugin build workflow.
- When the host handles dialogs, keyboard avoidance, scrolling, navigation, or notifications, prefer Paseo SDK components and APIs. Preserve the names, calling conventions, and accessibility semantics of shared plugin components.
- Before changing the UI, compare it with the native sidebar Session, settings controls, or chat in the same Paseo version. Match the host theme colors, font weights, and icon sizes. Use `UiMetrics` from `client/ui.tsx` for text and touch target sizes. On desktop, follow Paseo's font size setting. On native mobile, follow system text scaling.
- Keep user-facing strings in `client/strings.ts` and maintain both English and Simplified Chinese. Use “Bot” for the English sidebar title and “个人助手” for Chinese. Give controls short labels and accessible names.

## Sidebar and chat

- Show the Bot list directly in the default Paseo sidebar. Selecting a Bot opens its native Agent chat. Keep the Bot section separate from Workspaces, and exclude Bot sessions from automatic Workspace session renaming.
- Place the top separator below Schedules with an 8 px top margin. Match the Workspaces font size, color, and spacing for the section title and the add and settings icons. Inset the Bot row highlight by 8 px on each side, render the avatar at 30 px, and align the avatar and name with native Session rows.
- Use the same themed background for hover and selection. The selected state follows the focused Paseo Agent, persists after the pointer leaves, and updates when focus moves between chats. On desktop, show the settings button on row hover or when it has focus. Keep it visible on narrow and mobile layouts.
- List every active Bot and let the host sidebar scroll when needed. Keep archived Bots behind the archive icon beside the add button, and show the icon only when there are archived Bots. Show the running status at the lower-right corner of the avatar. Show completion or failure after a run and clear the unread state when its chat is opened.

## Settings and dialogs

- Open Bot settings from the settings button on the sidebar row. Include role, memory, Skills, and scheduled tasks. Use native chat for session actions. Support managing memory, private Skills, and scheduled tasks both in chat and manually in settings.
- Use the same set of chibi avatar styles and consistent dimensions for all built-in presets. Wrap preset and uploaded avatars onto additional rows as needed. Ally defaults to a rounded-square mint avatar (#83CBAC). Give colors their own row, with presets and the custom picker in the same area.
- Leave 8 px between labels and controls for avatar, color, and form fields. Provide brief localized examples or prompts for blank name, role instruction, memory, Skill, and scheduled task fields. Use the host's secondary text color for placeholders.
- Reuse the forms, buttons, and footer from `client/ui.tsx` in dialogs. Give the footer 8 px of top padding and align Cancel and the primary action at the right. Where applicable, place Delete at the left. Use the same divider-free footer for creation, editing, importing, and deletion confirmation.
- In an empty state, show the current state and available actions, with one instance of each action. Show one progress indicator in a compact loading area. On failure, show an inline message and offer a retry when available.

## Testing and screenshots

- Start an isolated Paseo Web service for each plugin test session. Use a fresh temporary `PASEO_HOME`, an available loopback port, and a separate browser session. Disable relay and enable the plugin only in the temporary home. Install the current worktree for development tests or the candidate commit or tag for release tests. Before testing, confirm that the browser is connected to that port and `paseo plugin ls` reports the plugin as `running`. Point all CLI, RPC, and smoke tests at that instance.
- After testing, keep the Web instance, installed test version, and demo data available for manual review. Before delivery, confirm that the local URL opens and the plugin is still `running`. Include the URL and where to start verification in the delivery message. Stop the instance and clean up the data only after the user asks or confirms acceptance is complete.
- Enable plugins in the isolated instance with `paseo daemon config set --home "$test_home" pluginsEnabled true`. Start it with `PASEO_LISTEN=127.0.0.1:<port> PASEO_RELAY_ENABLED=false PASEO_WEB_UI_ENABLED=true paseo daemon run --home "$test_home"`. If the CLI does not bundle Web assets, set `PASEO_WEB_UI_DIST_DIR` to the Web build directory for the same Paseo version. Set the same `PASEO_HOME` for `tests/paseo-smoke.mjs`.
- For UI changes, walk through each affected flow in the isolated Web instance. For the sidebar, check hover, pointer exit, switching Bots, and leaving chat. For dialogs, check label spacing, empty states, loading, and footers. For styling changes, cover affected light and dark themes, font sizes, and narrow layouts. For copy changes, check both English and Simplified Chinese. Report the platforms and flows you actually verified.
- Capture full-page screenshots from the isolated Web instance for test evidence and product publicity. Use demo data and check that the screenshots contain no private chats, host details, or credentials.

## Host compatibility

- Build shared Bot features for every Paseo Agent provider, including providers added after the plugin ships. Use shared session APIs and detect the capabilities the host or session exposes. Avoid provider-name allowlists and defaults that assume one provider.
- For a capability-dependent feature, document the upstream API or adapter requirement, the behavior when support is absent or unknown, and what you actually verified. Cover a non-default provider and an unknown provider ID in controlled tests. Report which real providers and host versions you tested.
- Maintain `@getpaseo/plugin`, `@getpaseo/client`, `@getpaseo/protocol`, and `requirements.paseo` in `paseo-plugin.json` independently. Set the minimum host version based on actual compatibility. A dependency upgrade alone does not justify raising it.
- Before relying on APIs, protocols, or behavior absent from older hosts, prefer capability detection or a compatible fallback. Raise the minimum only if a specific dependency cannot support older hosts. In the pull request, identify that dependency, the first host version that supports it, and the results of an isolated smoke test on the oldest supported version.

## Documentation and repository language

- Write repository descriptions and documentation, pull request and issue titles and bodies, release notes, and marketplace submission descriptions in English. Maintain localized product UI strings as described in the UI baseline.
- Update the [Agent guide](docs/agent-guide.md) in the same change as every code change. Review and update the affected feature descriptions, Agent prompts, environment and permission prerequisites, approval requirements, and verification steps. For internal-only changes, update the relevant verification instructions and keep the description of public behavior accurate. Describe the final state. Keep change history out of the guide.

## Releases

1. On a dedicated release branch, update the version in both `package.json` and `package-lock.json`. Run type checks, automated tests, and isolated Web verification. Open a GitHub pull request against `main` in `zwmmm/paseo-bots-plugin`. All releases land in `main` through a pull request.
2. After the pull request merges, tag the release commit on `main` as `v<version>` and create a GitHub Release. Verify that the remote tag and release point to the same commit.
3. Publish every Beta as a GitHub prerelease and keep Beta tags and commits out of the plugin marketplace. For stable releases, open a marketplace update pull request in `getpaseo/plugins` for `zwmmm/personal-assistants`. If the plugin already has a pending update, bring that pull request up to the latest stable tag and commit. Check marketplace CI before reporting review status. Report the plugin as listed once the marketplace record has merged and points to that commit.
