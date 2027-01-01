const { spawn } = require('child_process');
const path = require('path');

require('dotenv').config();
const services = ['server.js', 'listener.js'];
if (process.env.COLLECTION === 'oxen') {
  if (!process.env.SOLANA_RPC_URL) throw new Error('Oxen requires its own SOLANA_RPC_URL.');
  if (process.env.OXEN_MINTLIST_COMPLETE === 'true') services.push('generateHolders.js');
  if (process.env.HOLDER_ROLE_ID && services.includes('generateHolders.js')) services.push('bot.js');
} else {
  services.push('bot.js', 'generateHolders.js');
}
const children = new Map();
let stopping = false;

function start(service) {
  if (stopping) return;
  const flags = ['server.js', 'bot.js'].includes(service) ? ['--experimental-sqlite'] : [];
  const child = spawn(process.execPath, [...flags, path.join(__dirname, service)], {
    cwd: path.resolve(__dirname, '..'),
    env: process.env,
    stdio: 'inherit',
  });
  children.set(service, child);
  child.on('error', (error) => {
    console.error(`❌ ${service} failed to start:`, error);
  });
  child.on('exit', (code, signal) => {
    if (children.get(service) === child) children.delete(service);
    if (stopping) return;
    console.error(`❌ ${service} exited (${signal || code}); restarting in 5 seconds.`);
    setTimeout(() => start(service), 5000);
  });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const child of children.values()) child.kill(signal);
  const deadline = setTimeout(() => process.exit(0), 5000);
  deadline.unref();
  Promise.all([...children.values()].map(child => new Promise(resolve => child.once('exit', resolve))))
    .then(() => process.exit(0));
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
for (const service of services) start(service);
