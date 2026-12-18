# Robo-Check

Robo-Check links a Solana wallet to a Discord account after a small, exact SOL transfer from the wallet to itself. The amount stays in the wallet and the user pays the network fee. It scans linked wallets for Solarians, publishes the holders page, and updates Discord roles.

## Setup

Use Node.js 22 or newer. Install `sqlite3` if the holders page needs Volt usernames. Provide `src/data/metadata.json` for Solarian metadata; this generated file is intentionally not tracked by Git.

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

## Administration

Open `/admin` on the Robo-Check website and sign in with Discord. The server grants access to the configured guild's owner and administrators. Set `ADMIN_DISCORD_IDS` to a comma-separated list of Discord user IDs to restrict access to those accounts instead. The dashboard displays verification and holder counts, live monitoring status, linked wallets, and pending verifications.

The royalty audit accepts a finalized Solana transaction signature. Recognized Tensor sales use the decoded sale amount and creator fee automatically. Supply the sale price for other marketplaces to compare native SOL payments with the mint's current royalty settings. The checker reports ambiguous transfers for manual review and leaves holder eligibility decisions independent of royalty evidence.

On the Solarians server, the PM2 application is named `veri` and runs `npm start` from `/root/robo-check`. After pulling, run `npm ci --omit=dev` and restart it with `pm2 restart veri`. The metadata generation scratchpad uses a development dependency and needs a full `npm ci` when run manually.
