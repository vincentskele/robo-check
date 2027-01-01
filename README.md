# Robo-Check for Oxen

The `oxen` branch tracks the deployment at [oxen.solarians.world](https://oxen.solarians.world). Use a separate checkout and runtime directory for Oxen. The production PM2 process is `robo-check-oxen`.

## Oxen configuration

Use Node.js 22.5 or newer and run `npm ci`. Create a private `.env` with the following settings before running `npm start`.

- Set `COLLECTION=oxen` and `OXEN_MINTLIST_COMPLETE=true` to enable ownership checks against `src/data/oxen-mintlist.json`. The scanner uses Helius DAS for Metaplex Core assets and refreshes ownership at least every five minutes by default.
- Set `SOLANA_RPC_URL` to the dedicated Helius endpoint. Use a separate random `DISCORD_ACCOUNT_TOKEN_SECRET` for this instance.
- Set `BASE_URL=https://oxen.solarians.world` and register `https://oxen.solarians.world/auth/discord/callback` with Discord. Supply `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `CLIENT_ID` and `TOKEN` for the Discord application.
- Configure `GUILD_ID`, `HOLDER_ROLE_ID` and `OXEN_ADMIN_DISCORD_ID` for the server, the holder role and the dashboard operator. The operator and current server owner manage access at `/admin`. The bot needs Manage Roles and a role above the holder role.
- Set `PORT=3015`, `LISTENER_PORT=4015`, `API_BASE_URL=http://127.0.0.1:3015` and `WEBSOCKET_URL=ws://127.0.0.1:4015` for the existing VPS layout.

## Updating Oxen

Run `npm test` before pushing to `origin/oxen`. Deploy the reviewed commit to the Oxen directory and restart `robo-check-oxen` when server code changes. Preserve the private environment and runtime records, including the admin list and role grants. Only the collection mint lists belong in Git under `src/data`.

## Solarians configuration

Robo-Check links a Solana wallet to a Discord account after a small, exact SOL transfer from the wallet to itself. The amount stays in the wallet and the user pays the network fee. It scans linked wallets for Solarians, publishes the holders page, and updates Discord roles.

## Setup

Use Node.js 22.5 or newer. Provide `src/data/metadata.json` for Solarian metadata; this generated file is intentionally not tracked by Git.

```sh
git clone https://github.com/vincentskele/robo-check.git
cd robo-check
cp .env.example .env
npm ci
npm test
npm start
```

Set the Discord and Solana RPC values in `.env`. New requests use the wallet being verified as the recipient. `RECEIVING_ADDRESS` is optional and supports older pending requests. The Discord OAuth redirect URL must be `${BASE_URL}/auth/discord/callback`. Website users connect their Discord account before requesting a payment. The `/verify` bot command also creates payment requests.

Runtime data lives in `src/data/verified.json`, `src/data/tokens.json`, and `src/data/holders.json`. Back up these files before moving the service. They are intentionally not tracked by Git. `ROBO_CHECK_DATA_DIR` can point to a different runtime data directory; `metadata.json` must be present there for holder generation.

## Verified holders

`/holders` redirects to the Volt website's `/verified-holders` page. The Volt web server registers `src/voltHolders.js` from the adjacent Robo-Check checkout and requires a valid Volt login and existing economy account for every holders API request. Volt must have its `JWT_SECRET` configured. Deploy the Robo-Check and Volt changes together and restart both web services to enable the directory. The old public holders and Discord username APIs return HTTP 401.

## Administration

Open `/admin` on the Robo-Check website and sign in with Discord. The server grants access to the configured guild's owner and administrators. Set `ADMIN_DISCORD_IDS` to a comma-separated list of Discord user IDs to restrict access to those accounts instead. The dashboard displays verification and holder counts, live monitoring status, linked wallets, and pending verifications.

The Settings section lets administrators select channels and managed Discord roles, and change the verification polling, role synchronization, holder scan, RPC pacing, and new verification expiration intervals. Changes are stored in `admin-settings.json` in the runtime data directory and take precedence over environment defaults. Role changes reconcile old assignments when role synchronization is enabled. The bot must be able to manage the selected roles, and newly selected roles cannot grant server management or moderation privileges.

Service health shows the worker reports and RPC connectivity. Administrators can request a full scan, role reconciliation, or individual wallet check, unlink a wallet, and cancel a pending verification. The dashboard shows the latest 100 administrator actions (up to 1,000 stored) and recent marketplace delivery status. Back up `admin-settings.json` with the runtime data to preserve these settings, queued operations, and the audit history.

The royalty audit accepts a finalized Solana transaction signature. Recognized Tensor sales use the decoded sale amount and creator fee automatically. Supply the sale price for other marketplaces to compare native SOL payments with the mint's current royalty settings. The checker reports ambiguous transfers for manual review.

The wallet view checks the latest incoming transfer to the current token account using finalized Solana data and the Helius marketplace decoder. Recognized single-Solarian SOL sales qualify when the full royalty is verified. Unsupported or ambiguous transfers require review. Pay fees creates a request for the remaining royalty in lamports. Set `ROYALTIES_WALLET` to override the sole positive-share creator address. A finalized, exact native SOL transfer signed by a linked wallet after the request settles one sale. Identical requests settle oldest first. The bot requires at least one qualifying Solarian for verified and holder roles and uses only qualifying tokens for title roles. Back up `solarian-fees.sqlite` with runtime data. The initial audit runs in batches, and subsequent checks refresh cached results hourly.

## Marketplace announcements

The Discord bot discovers the guild's uniquely named `sales` and `listings` text channels (including names with emoji prefixes). Configure `SOLARIAN_SALES_CHANNEL_ID` and `SOLARIAN_LISTINGS_CHANNEL_ID` to choose them explicitly. Both channels need View Channel, Send Messages and Embed Links permissions. The marketplace feed defaults to disabled (`SOLARIAN_MARKETPLACE_FEED_ENABLED=false`). Enable it in the administrator dashboard when ready.

The admin dashboard's Feature controls save settings in `src/data/feature-settings.json` (or the configured runtime data directory), overriding the corresponding environment defaults. Changes persist across restarts and take effect automatically. The marketplace feed can be paused globally or by announcement type, and the automatic royalty lookup can be switched off. Disabling the feed or both announcement types pauses its dedicated Helius webhook and discards incoming events during the disabled period. The dashboard also controls new wallet verification requests, confirmation DMs, Discord role synchronization, live holder subscriptions, and manual royalty audits.

With a public HTTPS `BASE_URL`, Robo-Check registers one authenticated Helius raw webhook for all 9,900 Solarian mints. It persists matching marketplace transactions before acknowledging delivery, batch-decodes them with Parsed Events, and sends deduplicated embeds for recognized Tensor and Magic Eden SOL listings and sales, including single-sale Magic Eden MMM pool fills with executed prices in their transaction logs. The Royalties field indicates whether the full configured royalty was paid when the payment can be verified. Delistings, bids, private listings, and unsupported payment currencies are excluded. Off-chain activity and other marketplace programs are outside this feed's coverage. Helius charges one credit per webhook event, with additional decoding credits for relevant marketplace batches and transaction lookup credits for MMM fills. Existing marketplace webhook registrations for unrelated endpoints are preserved.

Back up `marketplace-history.sqlite` in the runtime data directory with the metadata. The bot archives posted listings and sales indefinitely and imports existing posts from the seven-day outbox on startup. Use `npm start` to enable SQLite for the bot and web server.

On the Solarians server, the PM2 application is named `veri` and runs `npm start` from `/root/robo-check`. After pulling, run `npm ci --omit=dev` and restart it with `pm2 restart veri`. The metadata generation scratchpad uses a development dependency and needs a full `npm ci` when run manually.
