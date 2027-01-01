require('dotenv').config(); // Load environment variables
const oxen = process.env.COLLECTION === 'oxen';
const fees = oxen ? null : require('./solarianFees');
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { PublicKey } = require('@solana/web3.js');
const { createAdminAccess } = require('./adminAccess');
const { checkRoyalty, parseSalePrice } = require('./royalties');
const { MarketplaceInbox, marketplaceSignatures, marketplaceWebhookAuth, validWebhookAuth } = require('./marketplaceInbox');
const { featureEnabled, listFeatures, setFeature, marketplaceEnabled } = require('./featureSettings');
const { readState, setting, listSettings, validateSettings, saveSettings, recordAudit, updateAdminList, enqueueCommand } = require('./adminSettings');
const { discordOptions } = require('./adminDiscord');
const collectionMints = oxen
    ? require('./data/oxen-mintlist.json')
    : require('./data/solarians-mintlist.json').solariansMintList;
const { writeJsonAtomic, withFileLock } = require('./atomicJson');
const {
    dataDir,
    readHolders,
    readWalletHoldings,
    readVerifiedEntries,
    buildVerifiedAccountIndex,
    normalizeDiscordId,
    normalizeTwitterHandle,
    normalizeWalletAddress,
    getAccountByDiscordId,
    findAccountByWalletAddress,
    upsertVerifiedWallet,
    setPrimaryWallet,
    unlinkWallet,
    updateTwitterHandle,
} = require('./accountStore');

const app = express();
const PORT = process.env.PORT || 3000;

// Optional recipient for payment requests created before self-transfer verification.
const RECEIVING_ADDRESS = process.env.RECEIVING_ADDRESS || null;

const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || process.env.CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || process.env.CLIENT_SECRET;
const DISCORD_OAUTH_AUTHORIZE_URL = "https://discord.com/api/oauth2/authorize";
const DISCORD_OAUTH_TOKEN_URL = "https://discord.com/api/oauth2/token";
const DISCORD_BOT_TOKEN = process.env.TOKEN;
const ACCOUNT_TOKEN_SECRET =
    process.env.DISCORD_ACCOUNT_TOKEN_SECRET ||
    process.env.DISCORD_CLIENT_SECRET ||
    process.env.CLIENT_SECRET ||
    process.env.TOKEN;
if (!ACCOUNT_TOKEN_SECRET) throw new Error('An account token secret or Discord bot token is required.');
const ACCOUNT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const BOT_REQUEST_WINDOW_MS = 60 * 1000;
const ADMIN_COOKIE = 'roboCheckAdminSession';
const isAdmin = createAdminAccess({
    guildId: process.env.GUILD_ID, botToken: DISCORD_BOT_TOKEN, allowedIds: process.env.ADMIN_DISCORD_IDS,
});

function readCookie(req, name) {
    return String(req.headers.cookie || '').split(';').map(part => part.trim())
        .find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function adminCookieOptions() {
    return { httpOnly: true, sameSite: 'lax', secure: getServerOrigin().startsWith('https://'), path: '/api/admin' };
}

let ownerLookup;
let ownerExpiresAt = 0;

async function getOxenOwner() {
    const response = await fetch(`https://discord.com/api/v10/guilds/${process.env.GUILD_ID}`, {
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` }, signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('Cannot verify server owner.');
    const { owner_id: ownerId } = await response.json();
    if (!/^\d{17,20}$/.test(ownerId)) throw new Error('Invalid server owner.');
    return ownerId;
}

async function oxenAdminAccess(discordId) {
    const operatorId = process.env.OXEN_ADMIN_DISCORD_ID;
    if (!/^\d{17,20}$/.test(operatorId)) throw new Error('Invalid administrator configuration.');
    if (Date.now() >= ownerExpiresAt) {
        ownerExpiresAt = Date.now() + 30000;
        ownerLookup = getOxenOwner().catch(error => {
            ownerExpiresAt = 0;
            throw error;
        });
    }
    const ownerId = await ownerLookup;
    const managers = [...new Set([ownerId, operatorId])];
    const ids = (readState().adminIds || []).filter(id => !managers.includes(id));
    if (managers.includes(discordId)) return { managers, ids };
    return ids.includes(discordId) ? {} : null;
}

async function requireAdmin(req, res, next) {
    let payload;
    try {
        const authorization = String(req.headers.authorization || '');
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : readCookie(req, ADMIN_COOKIE);
        payload = verifyDiscordAccountToken(token);
    } catch {
        return res.status(401).json({ error: 'Discord login required.' });
    }
    try {
        const id = normalizeDiscordId(payload.discordId);
        const access = oxen ? await oxenAdminAccess(id) : await isAdmin(id);
        if (!access) return res.status(403).json({ error: 'Administrator access required.' });
        if (oxen) req.adminAccess = access;
        req.accountAuth = payload;
        next();
    } catch {
        return res.status(503).json({ error: 'Administrator permissions could not be verified.' });
    }
}

function getServerOrigin() {
    const raw = process.env.BASE_URL || `http://localhost:${PORT}`;
    try {
        const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
        if (!url.port && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) {
            url.port = String(PORT);
        }
        return url.origin;
    } catch (error) {
        return `http://localhost:${PORT}`;
    }
}

function getDiscordRedirectUri() {
    return `${getServerOrigin()}/auth/discord/callback`;
}

function encodeTokenPayload(payload) {
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function signTokenPayload(encodedPayload) {
    return crypto
        .createHmac('sha256', ACCOUNT_TOKEN_SECRET)
        .update(encodedPayload)
        .digest('base64url');
}

function issueDiscordAccountToken(discordId) {
    const payload = {
        discordId: normalizeDiscordId(discordId),
        exp: Date.now() + ACCOUNT_TOKEN_TTL_MS,
    };
    const encodedPayload = encodeTokenPayload(payload);
    return `${encodedPayload}.${signTokenPayload(encodedPayload)}`;
}

function verifyDiscordAccountToken(token) {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken || !normalizedToken.includes('.')) {
        throw new Error('Missing account token.');
    }

    const [encodedPayload, signature] = normalizedToken.split('.');
    const expectedSignature = signTokenPayload(encodedPayload);
    if (!signature || signature.length !== expectedSignature.length) {
        throw new Error('Invalid account token signature.');
    }
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
        throw new Error('Invalid account token signature.');
    }

    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (!payload?.discordId || !payload?.exp || Number(payload.exp) < Date.now()) {
        throw new Error('Account token expired.');
    }

    return payload;
}

function requireDiscordAccountAuth(req, res, next) {
    try {
        const authorization = String(req.headers.authorization || '');
        const token = authorization.startsWith('Bearer ')
            ? authorization.slice('Bearer '.length).trim()
            : '';
        const payload = verifyDiscordAccountToken(token);
        req.accountAuth = payload;
        next();
    } catch (error) {
        return res.status(401).json({ error: error.message || 'Unauthorized.' });
    }
}

function getHolderByDiscordId(discordId) {
    const normalizedDiscordId = normalizeDiscordId(discordId);
    if (!normalizedDiscordId) return null;
    return readHolders().find((entry) => normalizeDiscordId(entry?.discordId) === normalizedDiscordId) || null;
}

const feeDb = fees?.openFees();

function buildAccountResponse(discordId) {
    const normalizedDiscordId = normalizeDiscordId(discordId);
    const account = getAccountByDiscordId(normalizedDiscordId, readVerifiedEntries());
    const holder = getHolderByDiscordId(normalizedDiscordId);
    const scannedWallets = readWalletHoldings().find(entry => String(entry.discordId) === normalizedDiscordId)?.wallets || [];
    const wallets = Array.isArray(account?.wallets)
        ? account.wallets
        : (holder?.walletAddress ? [{ walletAddress: holder.walletAddress, isPrimary: true }] : []);
    return {
        discordId: normalizedDiscordId,
        twitterHandle: account?.twitterHandle || holder?.twitterHandle || null,
        walletAddress: account?.walletAddress || holder?.walletAddress || null,
        primaryWalletAddress: account?.primaryWalletAddress || holder?.walletAddress || null,
        wallets: wallets.map(wallet => {
            const scanned = scannedWallets.find(entry => entry.walletAddress === wallet.walletAddress && entry.verifiedAt === wallet.verifiedAt);
            return { ...wallet, solarians: Array.isArray(scanned?.solarians) ? scanned.solarians.map(token => oxen ? token : ({
                ...token, fees: fees.feeFor(feeDb, normalizedDiscordId, wallet.walletAddress, token.mint),
            })) : null };
        }),
        holderTokens: Array.isArray(holder?.tokens) ? holder.tokens.length : 0,
    };
}

// Helius pushes raw marketplace transactions here. Persist relevant signatures
// before acknowledging the batch; the Discord bot decodes and posts them.
const marketplaceInbox = new MarketplaceInbox(path.join(dataDir, 'marketplace-inbox.json'));
const webhookAuth = marketplaceWebhookAuth(ACCOUNT_TOKEN_SECRET);
if (oxen) {
    app.use(['/api/admin/royalty-check', '/api/marketplace', '/api/account/fees',
        '/tx', '/holders', '/holders.html', '/api/holders'], (req, res) => res.sendStatus(404));
}
app.post('/api/marketplace/webhook', (req, res, next) => {
    if (!validWebhookAuth(req.headers.authorization, webhookAuth)) return res.sendStatus(401);
    next();
}, express.json({ limit: '10mb' }), (req, res) => {
    if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected a transaction array.' });
    try {
        if (!marketplaceEnabled()) {
            res.setHeader('X-Robo-Check-Marketplace', 'disabled');
            return res.sendStatus(200);
        }
        marketplaceInbox.enqueue(marketplaceSignatures(req.body));
        res.setHeader('X-Robo-Check-Marketplace', 'ready');
        res.sendStatus(200);
    } catch (error) {
        console.error('❌ Marketplace webhook inbox failed:', error.message);
        res.sendStatus(503);
    }
});

// ✅ Middleware
app.use(express.json());
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});
app.use((req, res, next) => {
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: https://arweave.net https://cdn.helius-rpc.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'"
    );
    next();
});

// ✅ Serve Static Files
const publicPath = path.resolve(__dirname, 'public');
app.get('/tx/:signature', require('./transactionPage'));
// The holders directory is served by Volt so its existing login can be used.
app.get(['/holders', '/holders.html'], (req, res) => {
    res.redirect('https://volt.solarians.world/verified-holders');
});
if (oxen) {
    const adminPage = fs.readFileSync(path.join(publicPath, 'admin.html'), 'utf8')
        .replace('<body>', '<body class="oxen">')
        .replace('Robo-Check | Administration', 'Oxen | Robo-Check Administration')
        .replace('ROBO-CHECK <small>', 'ROBO-CHECK <small>Oxen · ')
        .replace('<a href="/holders">Holders</a>', '')
        .replace(/<!-- solarians -->[\s\S]*?<!-- \/solarians -->/g, '')
        .replaceAll('Solarians', 'Oxen')
        .replace('Choose Discord channels and roles, and adjust polling and reconciliation intervals. Saved changes apply automatically. Changing a managed role removes its previous assignments during reconciliation.',
            'Adjust polling and reconciliation intervals. The bot manages the configured Oxen holder role.')
        .replace('<div id="settingsFields"', '<p id="holderRole"></p><div id="settingsFields"');
    app.get(['/admin', '/admin.html'], (req, res) => res.type('html').send(adminPage));
    const page = fs.readFileSync(path.join(publicPath, 'index.html'), 'utf8')
        .replace('<title>Robo-Check</title>', '<title>Oxen | Robo-Check</title>')
        .replace('<body>', '<body class="oxen">')
        .replace('<div class="brand-row">', `<div class="oxen-stamp" aria-label="Oxen">
    <span aria-hidden="true">OX</span>
  </div>
  <div class="brand-row">`)
        .replace(/<p class="top-link-row">.*<\/p>/, '<p class="top-link-row">Oxen verification by Solarians</p>')
        .replace('© 2025 Robo-Check Verify', '© 2027 Robo-Check Verify')
        .replace(/<p><a href="https:\/\/volt.*<\/p>/, '');
    app.get(['/', '/index.html'], (req, res) => res.type('html').send(page));
}
app.use(express.static(publicPath));

// ✅ Serve `index.html` as the default route
app.get('/', (req, res) => {
    res.sendFile(path.join(publicPath, 'index.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(publicPath, 'admin.html'));
});

app.get('/auth/discord', (req, res) => {
    if (oxen && (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET)) {
        return res.status(503).send("Oxen Discord login is awaiting setup.");
    }
    if (!DISCORD_CLIENT_ID) {
        return res.status(500).send("Discord client ID is not configured.");
    }

    const redirectUri = getDiscordRedirectUri();
    const state = `${req.query.admin === '1' ? 'admin.' : ''}${crypto.randomBytes(24).toString('base64url')}`;
    res.cookie('roboCheckOAuthState', state, {
        httpOnly: true,
        sameSite: 'lax',
        secure: getServerOrigin().startsWith('https://'),
        maxAge: 5 * 60 * 1000,
    });
    const params = new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "identify",
        prompt: "consent",
        state,
    });

    return res.redirect(`${DISCORD_OAUTH_AUTHORIZE_URL}?${params.toString()}`);
});

app.get('/auth/discord/callback', async (req, res) => {
    const { code, state } = req.query;

    const cookieState = readCookie(req, 'roboCheckOAuthState');
    res.clearCookie('roboCheckOAuthState');
    if (!state || !cookieState || String(state) !== cookieState) {
        return res.status(400).send('Discord login session expired. Please try again.');
    }

    if (!code) {
        return res.status(400).send("Missing Discord authorization code.");
    }

    if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET) {
        return res.status(500).send("Discord OAuth credentials are not configured.");
    }

    try {
        const redirectUri = getDiscordRedirectUri();
        const tokenResponse = await fetch(DISCORD_OAUTH_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: DISCORD_CLIENT_ID,
                client_secret: DISCORD_CLIENT_SECRET,
                grant_type: "authorization_code",
                code: String(code),
                redirect_uri: redirectUri
            })
        });

        if (!tokenResponse.ok) {
            const errorBody = await tokenResponse.text();
            console.error("❌ Discord token exchange failed:", errorBody);
            return res.status(500).send("Discord token exchange failed.");
        }

        const tokenData = await tokenResponse.json();
        const userResponse = await fetch("https://discord.com/api/users/@me", {
            headers: { Authorization: `Bearer ${tokenData.access_token}` }
        });

        if (!userResponse.ok) {
            const errorBody = await userResponse.text();
            console.error("❌ Failed to fetch Discord user:", errorBody);
            return res.status(500).send("Failed to fetch Discord user.");
        }

        const discordUser = await userResponse.json();
        const discordId = discordUser.id;
        if (String(state).startsWith('admin.')) {
            res.cookie(ADMIN_COOKIE, issueDiscordAccountToken(discordId), { ...adminCookieOptions(), maxAge: ACCOUNT_TOKEN_TTL_MS });
            return res.redirect('/admin');
        }

        const redirect = new URL("/", getServerOrigin());
        redirect.searchParams.set("discordId", discordId);
        redirect.searchParams.set("accountToken", issueDiscordAccountToken(discordId));
        return res.redirect(redirect.toString());
    } catch (error) {
        console.error("❌ Discord OAuth error:", error);
        return res.status(500).send("Discord login failed.");
    }
});

// ✅ API Endpoint to Get the Public Address
app.get('/api/address', (req, res) => {
    res.json({ address: RECEIVING_ADDRESS });
    console.log(`📡 Served address: ${RECEIVING_ADDRESS}`);
});

app.get(['/api/holders', '/api/discord-username/:id'], (req, res) => {
    res.status(401).json({ error: 'Sign in to Volt to view verified holders.' });
});

// ✅ Path to `tokens.json` (inside `src/data/`)
const tokensFile = path.join(dataDir, 'tokens.json');

// ✅ Ensure the `data/` Directory Exists
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

// ✅ Ensure `tokens.json` Exists and is Valid
if (!fs.existsSync(tokensFile)) {
    writeJsonAtomic(tokensFile, []);
}

// Read active payment requests. Expired requests are removed on the next write.
const readTokens = () => {
    try {
        const fileContents = fs.readFileSync(tokensFile, 'utf8');
        const tokens = JSON.parse(fileContents);
        if (!Array.isArray(tokens)) throw new Error('Invalid token store.');
        const now = Date.now();

        return tokens.filter(entry => entry.expiresAt > now);
    } catch (error) {
        console.error("❌ Error reading tokens.json:", error);
        throw error;
    }
};


// Admin data is protected independently of the Volt holders page.
app.get('/api/admin/overview', requireAdmin, (req, res) => {
    try {
        const accounts = buildVerifiedAccountIndex(readVerifiedEntries());
        const holders = readHolders();
        const holderById = new Map(holders.map(holder => [normalizeDiscordId(holder.discordId), holder]));
        const users = [...accounts.values()].map(account => ({
            discordId: account.discordId,
            twitterHandle: account.twitterHandle,
            wallets: account.wallets,
            tokenCount: holderById.get(account.discordId)?.tokens?.length || 0,
        }));
        const pending = readTokens().filter(token => !token.verified).map(token => ({
            discordId: normalizeDiscordId(token.discordId), walletAddress: token.walletAddress,
            createdAt: token.createdAt, expiresAt: token.expiresAt,
        }));
        const statusFile = path.join(dataDir, 'holder-status.json');
        const monitoring = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : null;
        const marketplaceStatusFile = path.join(dataDir, 'marketplace-status.json');
        const marketplace = !oxen && fs.existsSync(marketplaceStatusFile) ? JSON.parse(fs.readFileSync(marketplaceStatusFile, 'utf8')) : null;
        res.json({
            counts: {
                accounts: users.length, wallets: new Set(users.flatMap(user => user.wallets.map(wallet => wallet.walletAddress))).size,
                holders: users.filter(user => user.tokenCount > 0).length,
                solarians: new Set(holders.filter(holder => accounts.has(normalizeDiscordId(holder.discordId)))
                    .flatMap(holder => (holder.tokens || []).map(token => token.mint))).size,
                collection: collectionMints.length, pending: pending.length,
            },
            monitoring, ...(!oxen && { marketplace }), adminAccess: req.adminAccess, features: listFeatures(), users, pending,
        });
    } catch (error) {
        console.error('❌ Admin overview failed:', error.message);
        res.status(500).json({ error: 'Unable to read the admin dashboard data.' });
    }
});

app.patch('/api/admin/features/:key', requireAdmin, (req, res) => {
    if (req.headers.origin && req.headers.origin !== getServerOrigin()) return res.status(403).json({ error: 'Invalid request origin.' });
    if (!req.is('application/json') || typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'A boolean enabled value is required.' });
    try {
        if (!listFeatures().some(feature => feature.key === req.params.key)) return res.status(400).json({ error: 'Unknown feature.' });
        const features = setFeature(req.params.key, req.body.enabled, req.accountAuth.discordId);
        recordAudit(req.accountAuth.discordId, 'Feature changed', { key: req.params.key, enabled: req.body.enabled });
        res.json({ features });
    } catch (error) {
        console.error('❌ Feature settings update failed:', error.message);
        res.status(500).json({ error: 'Unable to save feature settings.' });
    }
});

function adminWrite(req, res, next) {
    if (req.headers.origin && req.headers.origin !== getServerOrigin()) return res.status(403).json({ error: 'Invalid request origin.' });
    if (!req.is('application/json')) return res.status(400).json({ error: 'JSON body required.' });
    next();
}

if (oxen) {
    app.patch('/api/admin/administrators', requireAdmin, adminWrite, (req, res) => {
        const { managers } = req.adminAccess;
        if (!managers) return res.status(403).json({ error: 'Only the owner and operator can change access.' });
        const { discordId, enabled } = req.body;
        if (typeof discordId !== 'string' || !/^\d{17,20}$/.test(discordId) || typeof enabled !== 'boolean') {
            return res.status(400).json({ error: 'Enter a valid Discord user ID.' });
        }
        if (managers.includes(discordId)) return res.status(400).json({ error: 'This administrator has permanent access.' });
        try {
            const ids = updateAdminList(discordId, enabled, req.accountAuth.discordId);
            res.json({ managers, ids: ids.filter(id => !managers.includes(id)) });
        } catch {
            res.status(500).json({ error: 'Unable to save administrator access.' });
        }
    });
}

function runtimeFile(name, fallback) {
    const file = path.join(dataDir, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
    try {
        const settings = listSettings();
        let choices = null;
        try { choices = await discordOptions(); } catch { /* Numeric settings remain available. */ }
        if (oxen) {
            const id = process.env.HOLDER_ROLE_ID;
            const role = choices?.roles.find(item => item.id === id);
            return res.json({ settings, holderRole: { id, name: role?.name, selectable: role?.selectable } });
        }
        res.json({ settings, choices });
    } catch { res.status(500).json({ error: 'Unable to read settings.' }); }
});

app.patch('/api/admin/settings', requireAdmin, adminWrite, async (req, res) => {
    try {
        const state = readState();
        const expected = JSON.stringify(listSettings(state));
        if (req.body.expected !== expected) throw new Error('Settings changed. Reload and try again.');
        const changes = req.body.changes;
        const defs = validateSettings(changes, state);
        const discordChanges = Object.entries(changes).filter(([key, value]) => defs.get(key).type !== 'number' && value && value !== setting(key, state));
        if (discordChanges.length) {
            const choices = await discordOptions();
            for (const [key, value] of discordChanges) {
                const options = defs.get(key).type === 'role' ? choices.roles : choices.channels;
                if (!options.some(option => option.id === value && option.selectable)) throw new Error('Discord cannot safely use the selected ' + defs.get(key).label + '.');
            }
        }
        res.json({ settings: saveSettings(changes, req.accountAuth.discordId, expected) });
    } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/admin/operations', requireAdmin, (req, res) => {
    try {
        const state = readState();
        const outbox = oxen ? [] : runtimeFile('marketplace-outbox.json', []);
        const inbox = oxen ? [] : runtimeFile('marketplace-inbox.json', []);
        res.json({
            services: { server: { updatedAt: Date.now(), healthy: true }, listener: runtimeFile('listener-status.json', null), bot: runtimeFile('bot-status.json', null), holders: runtimeFile('holder-status.json', null), ...(!oxen && { marketplace: runtimeFile('marketplace-status.json', null) }) },
            configuration: { rpcConfigured: Boolean(process.env.SOLANA_RPC_URL), discordConfigured: Boolean(DISCORD_BOT_TOKEN && DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET), publicHttps: getServerOrigin().startsWith('https://'), explicitAdminAllowlist: Boolean(process.env.ADMIN_DISCORD_IDS) },
            commands: state.commands.slice(-30).reverse(), audit: state.audit.slice(-100).reverse(),
            ...(!oxen && { marketplace: { pendingDecode: inbox.filter(entry => !entry.processedAt).length, retryingDecode: inbox.filter(entry => !entry.processedAt && entry.attempts).length, pendingDelivery: outbox.filter(entry => !entry.sentAt).length, entries: outbox.slice(-100).reverse().map(({event, sentAt, retryAt, delivery}) => ({ type: event.type, marketplace: event.marketplace, signature: event.signature, mint: event.mint, receivedAt: event.receivedAt, sentAt, retryAt, delivery })) } }),
        });
    } catch { res.status(500).json({ error: 'Unable to read operations.' }); }
});

app.post('/api/admin/operations', requireAdmin, adminWrite, (req, res) => {
    const { type, discordId, walletAddress, createdAt, expiresAt, linkedAt } = req.body;
    const actor = req.accountAuth.discordId;
    try {
        if (type === 'holderScan' || type === 'roleSync') {
            if (type === 'roleSync' && !featureEnabled('discordRoleSync')) throw new Error('Enable Discord role synchronization first.');
            return res.json({ command: enqueueCommand(type, null, actor) });
        }
        if (!/^\d{17,20}$/.test(discordId || '') || !walletAddress || new PublicKey(walletAddress).toBase58() !== walletAddress) throw new Error('Invalid account or wallet.');
        if (type === 'walletCheck') {
            if (!getAccountByDiscordId(discordId)?.wallets.some(wallet => wallet.walletAddress === walletAddress)) throw new Error('Wallet is no longer linked.');
            return res.json({ command: enqueueCommand(type, walletAddress, actor) });
        }
        if (type === 'unlinkWallet') {
            withFileLock(tokensFile, () => {
                const wallet = getAccountByDiscordId(discordId)?.wallets.find(entry => entry.walletAddress === walletAddress);
                if (!wallet || (linkedAt !== undefined && wallet.linkedAt !== linkedAt)) throw new Error('Wallet link changed. Refresh the dashboard.');
                unlinkWallet(discordId, walletAddress);
                const requests = readTokens();
                writeTokens(requests.filter(entry => !(normalizeDiscordId(entry.discordId) === discordId && entry.walletAddress === walletAddress)));
            });
        } else if (type === 'cancelVerification') {
            withFileLock(tokensFile, () => {
                const requests = readTokens();
                const pending = requests.find(entry => !entry.verified && normalizeDiscordId(entry.discordId) === discordId && entry.walletAddress === walletAddress && entry.createdAt === createdAt && (expiresAt === undefined || entry.expiresAt === expiresAt));
                if (!pending) throw new Error('Verification is no longer pending.');
                writeTokens(requests.filter(entry => entry !== pending));
            });
        } else throw new Error('Unknown operation.');
        recordAudit(actor, type, { discordId, walletAddress });
        res.json({ success: true });
    } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/admin/royalty-check', requireAdmin, adminWrite, async (req, res) => {
    if (!featureEnabled('royaltyAudit')) return res.status(503).json({ error: 'Manual royalty audits are disabled.' });
    const signature = String(req.body?.signature || '').trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return res.status(400).json({ error: 'Enter a Solana transaction signature.' });
    let salePrice;
    try { salePrice = parseSalePrice(req.body?.salePrice); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    if (!process.env.SOLANA_RPC_URL) return res.status(503).json({ error: 'Solana RPC is not configured.' });
    try {
        const result = await checkRoyalty(process.env.SOLANA_RPC_URL, signature, salePrice);
        recordAudit(req.accountAuth.discordId, 'Royalty checked', { signature });
        res.json(result);
    } catch {
        res.status(502).json({ error: 'Unable to obtain the finalized transaction or current royalty metadata from RPC.' });
    }
});

app.post('/api/admin/logout', (req, res) => {
    res.clearCookie(ADMIN_COOKIE, adminCookieOptions());
    res.sendStatus(204);
});

// ✅ Helper Function to Write Tokens Safely
const writeTokens = (tokens) => {
    writeJsonAtomic(tokensFile, tokens);
};

// ✅ Function to Generate a Small Random SOL Amount
const generateRandomAmount = () => {
    return (crypto.randomInt(1, 1001) / 100000000).toFixed(8);
};

function authenticatedPaymentDiscordId(req) {
    const authorization = String(req.headers.authorization || '');
    if (authorization.startsWith('Bearer ')) {
        return verifyDiscordAccountToken(authorization.slice(7).trim()).discordId;
    }

    const timestamp = Number(req.headers['x-robo-check-timestamp']);
    const signature = String(req.headers['x-robo-check-signature'] || '');
    if (!DISCORD_BOT_TOKEN || !Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > BOT_REQUEST_WINDOW_MS) {
        throw new Error('Discord login required.');
    }
    const discordId = normalizeDiscordId(req.body?.discordId);
    const walletAddress = normalizeWalletAddress(req.body?.walletAddress);
    const expected = crypto.createHmac('sha256', DISCORD_BOT_TOKEN)
        .update(`${timestamp}:${discordId}:${walletAddress}`)
        .digest('hex');
    if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
        throw new Error('Invalid bot request signature.');
    }
    return discordId;
}

// ✅ POST Endpoint to Generate a Payment Request
app.post('/payment-request', (req, res) => {
    const { discordId, twitterHandle, walletAddress } = req.body || {};

    let authenticatedDiscordId;
    try {
        authenticatedDiscordId = authenticatedPaymentDiscordId(req);
    } catch (error) {
        return res.status(401).json({ error: error.message });
    }

    if (normalizeDiscordId(discordId) !== authenticatedDiscordId) {
        return res.status(403).json({ error: 'Discord account does not match login.' });
    }

    const normalizedDiscordId = normalizeDiscordId(discordId);
    const normalizedWalletAddress = normalizeWalletAddress(walletAddress);
    if (!/^\d{17,20}$/.test(normalizedDiscordId) || !/^[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{32,44}$/.test(normalizedWalletAddress)) {
        return res.status(400).json({ error: 'Invalid Discord ID or Solana wallet address.' });
    }
    try {
        if (new PublicKey(normalizedWalletAddress).toBase58() !== normalizedWalletAddress) throw new Error('Invalid wallet.');
    } catch (error) {
        return res.status(400).json({ error: 'Invalid Solana wallet address.' });
    }
    const normalizedTwitter = normalizeTwitterHandle(twitterHandle);
    if (normalizedTwitter && !/^[A-Za-z0-9_]{1,15}$/.test(normalizedTwitter)) {
        return res.status(400).json({ error: 'Invalid X username.' });
    }

    try {
    return withFileLock(tokensFile, () => {
        const requests = readTokens();
        const existingRequest = requests.find((entry) => normalizeWalletAddress(entry?.walletAddress) === normalizedWalletAddress);
        const existingAccount = findAccountByWalletAddress(normalizedWalletAddress, readVerifiedEntries());

    if (existingRequest && normalizeDiscordId(existingRequest.discordId) !== normalizedDiscordId) {
        const ownerLabel = existingRequest.twitterHandle
            ? `@${existingRequest.twitterHandle}`
            : existingRequest.discordId || "another Discord user";
        return res.status(409).json({
            error: `That wallet already has a pending verification for ${ownerLabel}. Ask them to finish or wait for it to expire before using it on a new account.`,
        });
    }

    if (existingAccount && normalizeDiscordId(existingAccount.discordId) !== normalizedDiscordId) {
        const ownerLabel = existingAccount.twitterHandle
            ? `@${existingAccount.twitterHandle}`
            : existingAccount.discordId || "another Discord user";
        return res.status(409).json({
            error: `That wallet is already linked to ${ownerLabel}. Ask them to unlink it before using it on a new account.`,
        });
    }

    if (existingAccount && normalizeDiscordId(existingAccount.discordId) === normalizedDiscordId) {
        return res.status(409).json({
            error: "That wallet is already linked to your Robo-Check account.",
        });
    }

    if (existingRequest) {
        return res.json({
            expiresAt: existingRequest.expiresAt,
            amount: existingRequest.amount,
            receivingAddress: existingRequest.receivingAddress || RECEIVING_ADDRESS || normalizedWalletAddress,
        });
    }

    if (!featureEnabled('verificationRequests')) return res.status(503).json({ error: 'New wallet verifications are temporarily paused.' });

    // ✅ Create a unique token (stored internally)
    const token = crypto.randomUUID();
    const expiresAt = Date.now() + setting('VERIFICATION_EXPIRATION_MS');

    // ✅ Generate random amount to send
    const amount = generateRandomAmount();

    // ✅ Store request internally
    const requestEntry = {
        discordId: normalizedDiscordId,
        twitterHandle: normalizedTwitter || null,
        walletAddress: normalizedWalletAddress,
        token, // Stored internally
        createdAt: Date.now(),
        expiresAt,
        amount,
        receivingAddress: normalizedWalletAddress
    };

    // ✅ Read existing data
    // ✅ Add new request
    requests.push(requestEntry);

    // ✅ Save updated list
    writeTokens(requests);

    // ✅ Respond with only necessary info
    res.json({
        expiresAt,
        amount,
        receivingAddress: normalizedWalletAddress
    });
    });
    } catch (error) {
        console.error('❌ Failed to create payment request:', error);
        return res.status(500).json({ error: 'Failed to create payment request.' });
    }
});

app.post('/api/account/fees/:mint', requireDiscordAccountAuth, async (req, res) => {
    try {
        const discord = req.accountAuth.discordId;
        const slot = await fees.rpc('getSlot', [{ commitment: 'finalized' }]);
        const accounts = buildVerifiedAccountIndex(readVerifiedEntries());
        const holding = fees.holdings(accounts).find(item => item.discord === discord && item.mint === req.params.mint);
        if (!holding) return res.status(404).json({ error: 'Solarian unavailable.' });
        const fee = fees.requestPayment(feeDb, holding, slot);
        if (fee.status !== 'pending') return res.status(409).json({ error: 'Refresh your wallet to see the current fee status.' });
        res.json(fee);
    } catch {
        res.status(503).json({ error: 'Unable to start payment. Try again later.' });
    }
});

app.get('/api/account', requireDiscordAccountAuth, (req, res) => {
    try {
        return res.json(buildAccountResponse(req.accountAuth.discordId));
    } catch (error) {
        console.error('❌ Error loading account:', error);
        return res.status(500).json({ error: 'Failed to load account.' });
    }
});

app.put('/api/account/twitter', requireDiscordAccountAuth, (req, res) => {
    try {
        const twitterHandle = normalizeTwitterHandle(req.body?.twitterHandle);
        if (twitterHandle && !/^[A-Za-z0-9_]{1,15}$/.test(twitterHandle)) {
            return res.status(400).json({ error: 'Invalid X username.' });
        }

        const account = updateTwitterHandle(req.accountAuth.discordId, twitterHandle);
        return res.json({
            message: 'X username updated.',
            account: buildAccountResponse(account?.discordId || req.accountAuth.discordId),
        });
    } catch (error) {
        console.error('❌ Error updating twitter handle:', error);
        return res.status(400).json({ error: error.message || 'Failed to update X username.' });
    }
});

app.put('/api/account/primary-wallet', requireDiscordAccountAuth, (req, res) => {
    try {
        const walletAddress = String(req.body?.walletAddress || '').trim();
        const account = setPrimaryWallet(req.accountAuth.discordId, walletAddress);
        return res.json({
            message: 'Primary wallet updated.',
            account: buildAccountResponse(account?.discordId || req.accountAuth.discordId),
        });
    } catch (error) {
        console.error('❌ Error setting primary wallet:', error);
        return res.status(400).json({ error: error.message || 'Failed to set primary wallet.' });
    }
});

app.delete('/api/account/wallet/:walletAddress', requireDiscordAccountAuth, (req, res) => {
    try {
        const account = unlinkWallet(req.accountAuth.discordId, req.params.walletAddress);
        return res.json({
            message: 'Wallet unlinked.',
            account: buildAccountResponse(account?.discordId || req.accountAuth.discordId),
        });
    } catch (error) {
        console.error('❌ Error unlinking wallet:', error);
        return res.status(400).json({ error: error.message || 'Failed to unlink wallet.' });
    }
});

// ✅ Start the Server
app.listen(PORT, oxen ? '127.0.0.1' : undefined, () => {
    fees?.startFees(feeDb);
    console.log(`🚀 Server running on http://localhost:${PORT}`);
});
