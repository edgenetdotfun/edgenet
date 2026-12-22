// Wallet Standard: any installed Solana wallet (Phantom, Solflare, Backpack …). Transactions are signed as bytes;
// the site never holds a key.
import { getWallets } from '@wallet-standard/app';

const CHAIN = 'solana:mainnet';
const { get, on } = getWallets();
const usable = (w) => w.chains?.some((c) => c.startsWith('solana:')) && w.features['standard:connect'] && w.features['solana:signTransaction'];

let current = null; // { wallet, account }
const listeners = new Set();
const emit = () => listeners.forEach((f) => f(state()));
export const onChange = (f) => { listeners.add(f); return () => listeners.delete(f); };
export const wallets = () => get().filter(usable);
on('register', emit);

export const state = () => (current ? { address: current.account.address, name: current.wallet.name, icon: current.wallet.icon } : null);

export async function connect(name) {
  const w = wallets().find((x) => x.name === name) || wallets()[0];
  if (!w) throw new Error('No Solana wallet found. Install Phantom, Solflare or Backpack and reload.');
  const { accounts } = await w.features['standard:connect'].connect();
  const account = accounts?.[0] || w.accounts?.[0];
  if (!account) throw new Error('The wallet shared no account.');
  current = { wallet: w, account };
  localStorage.setItem('wallet', w.name);
  w.features['standard:events']?.on('change', ({ accounts: a }) => { if (a) { current = a[0] ? { wallet: w, account: a[0] } : null; emit(); } });
  emit();
  return state();
}

export async function disconnect() {
  try { await current?.wallet.features['standard:disconnect']?.disconnect(); } catch {}
  current = null;
  localStorage.removeItem('wallet');
  emit();
}

export async function autoConnect() {
  const name = localStorage.getItem('wallet');
  if (!name) return;
  for (let i = 0; i < 20 && !wallets().some((w) => w.name === name); i++) await new Promise((r) => setTimeout(r, 150));
  const w = wallets().find((x) => x.name === name);
  if (!w) return;
  try {
    const { accounts } = await w.features['standard:connect'].connect({ silent: true });
    if (accounts?.[0]) { current = { wallet: w, account: accounts[0] }; emit(); }
  } catch {}
}

const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bytesToB64 = (b) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

/** Signs a base64 transaction (already signed by the coin's mint key) and returns it base64. */
export async function signTransaction(b64) {
  if (!current) throw new Error('Connect a wallet first.');
  const [out] = await current.wallet.features['solana:signTransaction'].signTransaction({ account: current.account, transaction: b64ToBytes(b64), chain: CHAIN });
  return bytesToB64(out.signedTransaction);
}

/** Signs several transactions in ONE wallet prompt (Wallet Standard: one call, several inputs), in order. */
export async function signTransactions(b64s) {
  if (!current) throw new Error('Connect a wallet first.');
  const inputs = b64s.map((b) => ({ account: current.account, transaction: b64ToBytes(b), chain: CHAIN }));
  const outs = await current.wallet.features['solana:signTransaction'].signTransaction(...inputs);
  if (outs.length !== b64s.length) throw new Error(`${current.wallet.name} signed ${outs.length} of ${b64s.length} transactions. Try again.`);
  return outs.map((o) => bytesToB64(o.signedTransaction));
}

/** Signs plain bytes with the wallet's own key (Wallet Standard solana:signMessage): returns the 64-byte ed25519 signature. */
export const canSignMessage = () => Boolean(current?.wallet.features['solana:signMessage']);
export async function signMessage(bytes) {
  if (!current) throw new Error('Connect a wallet first.');
  const f = current.wallet.features['solana:signMessage'];
  if (!f) throw new Error(`${current.wallet.name} cannot sign messages. Try Phantom, Solflare or Backpack.`);
  const [out] = await f.signMessage({ account: current.account, message: bytes });
  return out.signature;
}
