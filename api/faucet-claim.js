// SPDX-License-Identifier: MIT
// CoreSign AI — Faucet claim proxy (FALLBACK ONLY).
//
// The faucet's CORS policy only allows the chat.flop.network origin, so a
// browser on coresign.devs.surf cannot read the claim response. The
// primary path in faucet.js therefore posts the signed claim directly
// from the user's own browser (their own IP — that is the whole point:
// shared-server IPs lose the race to the 20/day IP-range budget) and
// verifies the grant via the on-chain balance.
//
// This proxy exists only for the case where the direct path cannot be
// verified: the page POSTs a SIGNED claim here, this function forwards
// it to the faucet with a normal application/json POST and returns the
// faucet's verdict (including the tx hash) so the page can classify it.
// It LOSES the own-IP advantage — Vercel's egress IPs are shared — so
// the UI labels it "fallback" and defaults to the direct path.
//
// SECURITY: this endpoint NEVER receives a seed, mnemonic, or private
// key — only address, nonce, and the one-time signature (the signature
// is useless without the exact same address+nonce, and the faucet
// rejects a replayed nonce). Nothing is logged here except the HTTP
// status of a failed upstream call; the request body is never logged.
const FAUCET_URL = 'https://faucet.flop.network';
const CLAIM_PATH = '/v1/testnet/agent-claims';
const CHAIN_PATH = '/chain';
const GENESIS_HASH = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const UPSTREAM_TIMEOUT_MS = 30000;

const NONCE_RE = /^(0|[1-9][0-9]{0,18})$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{128,132}$/;
const ADDRESS_RE = /^5[1-9A-HJ-NP-Za-km-z]{47}$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { address, nonce, signature } = req.body || {};
    if (!address || typeof address !== 'string' || !ADDRESS_RE.test(address)) {
      return res.status(400).json({ error: 'A valid SS58 wallet address is required' });
    }
    if (!nonce || typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
      return res.status(400).json({ error: 'Nonce must be a canonical decimal of 1-19 digits' });
    }
    if (!signature || typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
      return res.status(400).json({ error: 'Signature must be 0x-hex of a 64-byte signature' });
    }

    // Same genesis check the SDK performs before any claim is forwarded.
    try {
      const chainRes = await fetch(`${FAUCET_URL}${CHAIN_PATH}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!chainRes.ok) {
        return res.status(502).json({ error: `Faucet chain query failed: HTTP ${chainRes.status}` });
      }
      const chain = await chainRes.json();
      if (!chain.genesisHash || chain.genesisHash.toLowerCase() !== GENESIS_HASH) {
        return res.status(502).json({ error: 'Faucet is not bound to the D10 testnet genesis; refusing to forward' });
      }
    } catch (e) {
      return res.status(502).json({ error: `Faucet chain query failed: ${String(e?.message ?? e).slice(0, 120)}` });
    }

    // Forward the signed claim exactly as the SDK does.
    let upstream;
    try {
      upstream = await fetch(`${FAUCET_URL}${CLAIM_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, nonce, signature }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (e) {
      return res.status(502).json({ success: false, outcome: 'unknown', error: `Faucet request outcome unknown: ${String(e?.message ?? e).slice(0, 120)}` });
    }

    const retryAfter = upstream.headers.get('retry-after');
    const text = await upstream.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* keep the raw text below */ }
    const body = data && typeof data === 'object' && !Array.isArray(data)
      ? data
      : { success: false, error: text.slice(0, 300) || `Faucet responded with HTTP ${upstream.status}` };
    if (retryAfter) body.retryAfterSeconds = /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000));
    body.status = upstream.status;
    return res.status(200).json(body);
  } catch (error) {
    console.error('Faucet proxy error:', error?.message ?? error);
    return res.status(500).json({ error: 'Failed to forward the claim' });
  }
}
