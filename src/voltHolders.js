const path = require('path');
const { normalizeDiscordId } = require('./accountStore');

const publicPath = path.join(__dirname, 'public');
const assets = ['holders.css', 'holders.js', 'logo.gif', 'favicon.png'];

// Registered by the Volt web server, where Volt's normal login token is available.
function registerVerifiedHolders(app, { authenticateToken, dbGet, dbAll, readHolders, readAccounts, authConfigured }) {
    function privateResponse(req, res, next) {
        res.set('Cache-Control', 'private, no-store');
        res.set('Referrer-Policy', 'no-referrer');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        next();
    }

    app.get('/verified-holders', privateResponse, (req, res) => {
        // NFT metadata and Arweave redirects can point to different HTTPS image hosts.
        res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; frame-ancestors 'none'");
        res.sendFile(path.join(publicPath, 'holders.html'));
    });

    for (const asset of assets) {
        app.get(`/verified-holders/assets/${asset}`, (req, res) => res.sendFile(path.join(publicPath, asset)));
    }

    app.get('/api/verified-holders', privateResponse, (req, res, next) => {
        res.vary('Authorization');
        if (!authConfigured) return res.status(503).json({ error: 'Volt authentication is unavailable.' });
        if (!/^Bearer \S+$/.test(req.headers.authorization || '')) {
            return res.status(401).json({ error: 'Volt login required.' });
        }
        next();
    }, authenticateToken, async (req, res) => {
        try {
            const userId = normalizeDiscordId(req.user?.userId);
            if (!userId || !await dbGet('SELECT 1 FROM economy WHERE userID = ?', [userId])) {
                return res.status(403).json({ error: 'Volt account required.' });
            }
            const accounts = readAccounts();
            const usernames = new Map((await dbAll('SELECT userID, username FROM economy WHERE username IS NOT NULL'))
                .map(row => [normalizeDiscordId(row.userID), String(row.username).trim()]));
            const holders = readHolders().map(holder => {
                const discordId = normalizeDiscordId(holder.discordId);
                const account = accounts.get(discordId);
                return {
                    discordId,
                    walletAddress: account?.walletAddress || holder.walletAddress || null,
                    twitterHandle: account?.twitterHandle || holder.twitterHandle || null,
                    voltUsername: usernames.get(discordId) || null,
                    tokens: holder.tokens || [],
                };
            });
            res.json(holders);
        } catch (error) {
            console.error('Error loading verified holders:', error.message);
            res.status(500).json({ error: 'Unable to load verified holders.' });
        }
    });
}

module.exports = { registerVerifiedHolders };
