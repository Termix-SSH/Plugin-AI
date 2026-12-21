---
title: ChatGPT plan preview
---

Use an eligible account with [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source). This provider uses your ChatGPT plan and potentially your credits, depending on [your usage settings](https://chatgpt.com/settings/usage). It never falls back to API billing. Availability depends on OpenAI, your workspace and regional policy.

## Connect from Windows

Use Termix 26.12.0 or later over trusted HTTPS in a current browser. Use a server you trust to store your renewable session. Enable AI Assistant globally and for your own user. You need assistant access and permission to manage providers. Applying a change requires proposal approval permission and access to the underlying operation. Command proposals also require shell permission.

1. In **Settings → AI Assistant → Providers**, add **ChatGPT plan (preview)**. Give this account or workspace a unique label and save.
2. Select **Download login helper**. The same standalone file is in `scripts/chatgpt-login.mjs` in the matching source. Review it before running. Install Node.js 24 on the computer with your browser.
3. Select **Continue with ChatGPT**. In PowerShell, from the download directory, run `node .\chatgpt-login.mjs`. Enter your trusted Termix HTTPS base URL, including any deployment prefix, and the pairing ticket shown in your own settings. For a CA trusted by Windows, Node 24 supports `node --use-system-ca .\chatgpt-login.mjs`.
4. The helper opens OpenAI in the default browser. Check the account and approve plan access. After the loopback redirect, enter the helper’s confirmation in that same settings panel and choose **Finish sign-in**. Complete pairing within five minutes. Never share either pairing code or paste OAuth tokens, API keys or callback URLs.
5. Choose a default model from the account catalog. In the **AI** tab or floating assistant, explicitly select the labeled provider. Look for **Using ChatGPT plan** before sending. Start a new conversation if you want to exclude an earlier conversation’s history.

Prompts, conversation history and tool results go to OpenAI. Termix retains conversation history. Read tools can send host details, snippets and automation definitions. Keep credentials out of these fields and prompts. The plan provider excludes the command history tool. Review each proposed action and its target before approving it. A failed or interrupted action may have had partial effects. Check the target before requesting another attempt. A message may use up to eight model turns. This provider excludes automatic compaction, direct CLI and shell execution, the separate terminal panel, remote coding agents and unattended tasks. Stop the run before closing the panel. The upstream sandbox can buffer streamed replies and delay cancellation of an in-flight call.

## Manage access

- Add a separate provider for each registration. To reconnect, use **Continue with ChatGPT** on the existing label and choose the same account. If plan permission is disabled, repeat sign-in to grant it. A declined attempt leaves the previous session unchanged.
- At a plan or app limit, use **Manage usage**. Check any credit spending options, then choose **Resume plan usage** in settings when ready. Temporary failures require a manual retry.
- **Sign out** attempts remote revocation, clears local tokens and keeps the account mapping for reauthorization. Removing the provider also removes the mapping. If revocation cannot be confirmed, disconnect in ChatGPT settings. Disconnect there too if you suspect exposure.
- The helper listens only on a temporary IPv4 loopback port. Its public relay accepts a time-limited ticket and callback. Completing the exchange also requires the signed-in user and the helper confirmation. Keep the settings panel open. A restart or an expired ticket requires a fresh pairing. Keep request bodies and callback URLs out of proxy logs. Preserve browser Fetch Metadata headers. Route pairing requests to one plugin process.
- Keep the plugin data directory persistent. It holds the opaque host ID and per-provider lock directories. Tokens live separately in Termix’s encrypted per-user secret store and do not sync. After a crash, an administrator may remove an abandoned empty `chatgpt-<id>.lock` directory only after stopping all plugin workers. Sign in again if rotation was interrupted.

## Test

Run `npm test -- tests/backend/chatgpt.test.ts tests/frontend/AiProviderSettings.test.tsx tests/frontend/assistant-provider.test.ts` with the development dependencies installed. These tests use synthetic signing keys, mock OpenAI responses and local HTTP listeners. For a manual acceptance check on an isolated instance, connect, check the model list and send a short greeting. Ask for a sample change, inspect and reject its proposal, then sign out and verify another send is blocked. Live requests may spend plan usage or credits.
