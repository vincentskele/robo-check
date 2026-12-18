const WebSocket = require('ws');
const { PublicKey } = require('@solana/web3.js');

const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SUBSCRIPTIONS_PER_SOCKET = 1000;
const MAX_CONNECTIONS = 5;
const HEARTBEAT_MS = 15000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_PENDING = 25;

function associatedTokenAddress(wallet, mint) {
  return PublicKey.findProgramAddressSync([
    new PublicKey(wallet).toBuffer(), TOKEN_PROGRAM.toBuffer(), new PublicKey(mint).toBuffer(),
  ], ASSOCIATED_TOKEN_PROGRAM)[0].toBase58();
}

function websocketUrl(rpcUrl) {
  const url = new URL(rpcUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

// A socket tracks requests until the RPC acknowledges them. Reconnects discard
// server-side IDs and subscribe again to the current set of addresses.
class SubscriptionSocket {
  constructor(url, onNotification, onReady) {
    this.url = url;
    this.onNotification = onNotification;
    this.onReady = onReady;
    this.desired = new Map();
    this.active = new Map();
    this.pending = new Map();
    this.nextId = 1;
    this.retryMs = 1000;
    this.needsResync = true;
  }

  get healthy() {
    return this.socket?.readyState === WebSocket.OPEN && !this.needsResync &&
      this.pending.size === 0 && this.active.size === this.desired.size;
  }

  connect() {
    if (this.socket || this.retryTimer || !this.desired.size) return;
    const socket = new WebSocket(this.url, { handshakeTimeout: REQUEST_TIMEOUT_MS });
    this.socket = socket;
    this.needsResync = true;
    let alive = true;
    socket.on('open', () => {
      this.sync();
      this.heartbeat = setInterval(() => {
        const timedOut = [...this.pending.values()].some(request => Date.now() - request.sentAt > REQUEST_TIMEOUT_MS);
        if (!alive || timedOut) return socket.terminate();
        alive = false;
        socket.ping();
      }, HEARTBEAT_MS);
    });
    socket.on('pong', () => { alive = true; });
    socket.on('message', message => this.receive(message));
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearInterval(this.heartbeat);
      this.socket = null;
      this.active.clear();
      this.pending.clear();
      if (!this.desired.size) return;
      console.warn(`⚠️ Holder WebSocket disconnected; reconnecting in ${this.retryMs / 1000} second(s).`);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 60000);
    });
  }

  request(method, params, watch, unsubscribe = false) {
    const id = this.nextId++;
    this.pending.set(id, { watch, unsubscribe, sentAt: Date.now() });
    this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  }

  sync() {
    if (!this.desired.size) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.socket?.terminate();
      return;
    }
    this.connect();
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const pendingKeys = new Set([...this.pending.values()].map(request => request.watch.key));
    const activeKeys = new Set();
    for (const [id, watch] of this.active) {
      activeKeys.add(watch.key);
      if (!this.desired.has(watch.key) && !pendingKeys.has(watch.key) && this.pending.size < MAX_PENDING) {
        this.request(`${watch.type}Unsubscribe`, [id], watch, true);
      }
    }
    for (const watch of this.desired.values()) {
      if (this.pending.size >= MAX_PENDING || this.active.size + this.pending.size >= SUBSCRIPTIONS_PER_SOCKET) break;
      if (activeKeys.has(watch.key) || pendingKeys.has(watch.key)) continue;
      const config = { commitment: 'confirmed', encoding: 'base64' };
      const params = watch.type === 'program'
        ? [TOKEN_PROGRAM.toBase58(), { ...config, filters: [{ dataSize: 165 }, { memcmp: { offset: 32, bytes: watch.wallet } }] }]
        : [watch.address, config];
      this.request(`${watch.type}Subscribe`, params, watch);
    }
    if (this.needsResync && !this.pending.size && this.active.size === this.desired.size) {
      this.needsResync = false;
      this.retryMs = 1000;
      console.log(`✅ Holder WebSocket monitoring ${this.active.size} subscription(s).`);
      this.onReady();
    }
  }

  receive(message) {
    let response;
    try { response = JSON.parse(message); } catch { return; }
    if (!response || typeof response !== 'object') return;
    const request = this.pending.get(response.id);
    if (request) {
      this.pending.delete(response.id);
      const { watch, unsubscribe } = request;
      if (response.error || (unsubscribe ? response.result !== true : !Number.isInteger(response.result))) {
        console.warn('⚠️ Holder subscription rejected; reconnecting and retaining scheduled scans.');
        this.socket.terminate();
        return;
      }
      if (unsubscribe) {
        for (const [id, active] of this.active) if (active.key === watch.key) this.active.delete(id);
      } else {
        this.active.set(response.result, watch);
        // A newly linked wallet can change between its first scan and the ACK.
        if (!this.needsResync && watch.type === 'program' && this.desired.has(watch.key)) this.onNotification(watch);
      }
      this.sync();
      return;
    }
    const active = this.active.get(response.params?.subscription);
    const watch = active && this.desired.get(active.key);
    if (watch && response.method === `${watch.type}Notification`) {
      this.onNotification(watch, response.params.result?.value);
    }
  }
}

class HolderSubscriptions {
  constructor(rpcUrl, mints, onWalletChange, onReady) {
    this.url = websocketUrl(rpcUrl);
    this.mints = mints;
    this.onWalletChange = onWalletChange;
    this.onReady = onReady;
    this.wallets = new Set();
    this.tokenAccounts = new Map();
    this.sockets = [];
    this.uncovered = false;
    this.enabled = true;
  }

  get healthy() {
    return this.enabled && !this.uncovered && this.sockets.every(socket => !socket.desired.size || socket.healthy);
  }

  status() {
    return {
      healthy: this.healthy,
      enabled: this.enabled,
      watchedWallets: this.wallets.size,
      activeSubscriptions: this.sockets.reduce((sum, socket) => sum + socket.active.size, 0),
      connectedSockets: this.sockets.filter(socket => socket.socket?.readyState === WebSocket.OPEN).length,
      capacityExceeded: this.uncovered,
    };
  }

  setWallets(wallets) {
    this.wallets = new Set(wallets);
    for (const wallet of this.tokenAccounts.keys()) {
      if (!this.wallets.has(wallet)) this.tokenAccounts.delete(wallet);
    }
    this.sync();
  }

  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.sync();
  }

  setTokenAccounts(wallet, mints, accounts) {
    if (!this.wallets.has(wallet)) return;
    // DAS gives ownership by mint. Watch the canonical associated account when
    // the token account address isn't available from a wallet-specific read.
    const records = accounts || (this.tokenAccounts.get(wallet) || [])
      .filter(account => mints.includes(account.mint));
    const addresses = new Map(records.map(account => [account.address, account]));
    const knownMints = new Set(records.map(account => account.mint));
    for (const mint of mints) {
      if (!knownMints.has(mint)) {
        const address = associatedTokenAddress(wallet, mint);
        addresses.set(address, { address, mint });
      }
    }
    this.tokenAccounts.set(wallet, [...addresses.values()]);
  }

  sync() {
    const desired = new Map();
    for (const wallet of this.enabled ? this.wallets : []) {
      const watch = { key: `program:${wallet}`, type: 'program', wallet };
      desired.set(watch.key, watch);
    }
    for (const [wallet, accounts] of this.enabled ? this.tokenAccounts : []) {
      for (const { address } of accounts) {
        const key = `account:${address}`;
        if (!desired.has(key)) desired.set(key, { key, type: 'account', address, wallets: new Set() });
        desired.get(key).wallets.add(wallet);
      }
    }
    // Keep wallet filters ahead of individual NFT accounts when the free-tier
    // connection limit is reached. Uncovered watches fall back to polling.
    this.uncovered = desired.size > MAX_CONNECTIONS * SUBSCRIPTIONS_PER_SOCKET;
    const eligible = new Map([...desired].slice(0, MAX_CONNECTIONS * SUBSCRIPTIONS_PER_SOCKET));
    for (const socket of this.sockets) {
      for (const key of socket.desired.keys()) {
        if (!eligible.has(key)) socket.desired.delete(key);
        else {
          socket.desired.set(key, eligible.get(key));
          eligible.delete(key);
        }
      }
    }
    for (const [key, watch] of eligible) {
      let socket = this.sockets.find(socket => socket.desired.size < SUBSCRIPTIONS_PER_SOCKET);
      if (!socket) {
        socket = new SubscriptionSocket(this.url, (watch, value) => this.notify(watch, value), this.onReady);
        this.sockets.push(socket);
      }
      socket.desired.set(key, watch);
    }
    for (const socket of this.sockets) socket.sync();
  }

  notify(watch, value) {
    if (!this.enabled) return;
    if (watch.type === 'account') {
      for (const wallet of watch.wallets) {
        if (this.wallets.has(wallet)) this.onWalletChange(wallet);
      }
      return;
    }
    if (!this.wallets.has(watch.wallet)) return;
    if (value !== undefined) {
      const encoded = value?.account?.data;
      if (!Array.isArray(encoded) || encoded[1] !== 'base64') return;
      const data = Buffer.from(encoded[0], 'base64');
      if (data.length !== 165 || !this.mints.has(new PublicKey(data.subarray(0, 32)).toBase58())) return;
    }
    this.onWalletChange(watch.wallet);
  }
}

module.exports = { HolderSubscriptions, TOKEN_PROGRAM, associatedTokenAddress };
