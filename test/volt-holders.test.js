const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const express = require('express');
const { registerVerifiedHolders } = require('../src/voltHolders');

test('Volt holders API requires a valid Volt session and an existing account', async () => {
    const app = express();
    let dataReads = 0;
    const holder = { discordId: '123', walletAddress: 'primary', wallets: ['private-secondary'], tokens: [] };
    registerVerifiedHolders(app, {
        authConfigured: true,
        authenticateToken(req, res, next) {
            const token = req.headers.authorization;
            if (token !== 'Bearer valid' && token !== 'Bearer deleted') return res.sendStatus(401);
            req.user = { userId: token === 'Bearer valid' ? '123' : '456' };
            next();
        },
        dbGet: async (sql, [id]) => id === '123' ? { userID: id } : undefined,
        dbAll: async () => [{ userID: '123', username: 'Volt user' }],
        readHolders: () => { dataReads++; return [holder]; },
        readAccounts: () => new Map([['123', { walletAddress: 'current-primary', twitterHandle: 'current' }]]),
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = token => fetch(`${base}/api/verified-holders`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    try {
        assert.equal((await fetch(`${base}/verified-holders`)).status, 200);
        assert.equal((await fetch(`${base}/verified-holders/assets/holders.js`)).status, 200);
        for (const token of [undefined, 'invalid', 'expired', 'deleted']) {
            const response = await request(token);
            assert.ok([401, 403].includes(response.status));
            assert.match(response.headers.get('cache-control'), /no-store/);
        }
        assert.equal(dataReads, 0);
        const response = await request('valid');
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.deepEqual(await response.json(), [{ discordId: '123', walletAddress: 'current-primary', twitterHandle: 'current', voltUsername: 'Volt user', tokens: [] }]);
        assert.equal(dataReads, 1);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
