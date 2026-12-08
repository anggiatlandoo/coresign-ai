/* CoreSign AI — Faucet Claim (client-side only).
 *
 * Claims testnet FLOP from the Flop faucet from the user's OWN browser
 * (their own IP — shared-server IPs lose the race to the 20/day
 * IP-range budget), polling signed claims until a grant lands.
 *
 * Protocol (mirrors @flop-labs/sdk 0.14.0 `claimTestnetAgentFunds`):
 *   - GET /chain, check genesisHash against the D10 testnet genesis
 *     BEFORE signing anything.
 *   - Sign UTF-8 `flop-faucet-agent/v1|<genesis>|<address>|<nonce>`
 *     with the wallet's sr25519 key (nonce = canonical decimal string).
 *   - POST {address, nonce, signature} to /v1/testnet/agent-claims.
 *   - One claim = one nonce; an ambiguous outcome is reconciled by
 *     repeating the SAME nonce, never a new one. After 8 consecutive
 *     busy-refusals with one nonce, rotate to a fresh nonce once.
 *   - Attempts are at least 12 s apart (faucet rule: never faster
 *     than 10 s).
 *
 * CORS reality (verified live): the faucet's POST responses carry a
 * FIXED Access-Control-Allow-Origin: https://chat.flop.network, and an
 * OPTIONS preflight from any other origin gets a 404. So a normal JSON
 * POST from this site cannot be read. The DIRECT path therefore sends
 * the claim as a "simple" request (Content-Type: text/plain, no-cors)
 * — no preflight, the request reaches the faucet — and verifies the
 * grant by reading the wallet's free balance from the Flop RPC over
 * WebSocket (no CORS preflight for WebSocket). The PROXY path
 * (POST /api/faucet-claim, same origin) forwards the signed claim
 * server-side and returns the faucet's real verdict, but it LOSES the
 * own-IP advantage (Vercel egress IPs are shared) — it is a fallback.
 *
 * SECURITY — the seed and private key never leave this page:
 *   - The seed field is type=password with NO show/hide toggle.
 *   - The mnemonic string is used once to derive the keypair and is
 *     then dropped; only the keypair bytes are kept in memory.
 *   - The keypair bytes are zeroed and the field cleared the moment a
 *     grant lands, when Stop is pressed, on any final refusal, and on
 *     pagehide/unload. Nothing is persisted (no localStorage, no
 *     cookies, no URL params).
 *   - Only address, nonce and signature ever leave the page. The log
 *     never contains a seed, private key, or signature.
 *   - No DID is needed or used: the faucet claim has no DID field.
 */
(function () {
  'use strict';

  /* ---------------- constants ---------------- */
  var FAUCET_URL = 'https://faucet.flop.network';
  var RPC_URL = 'wss://testnet.flop.network/';
  var GENESIS_HASH = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
  var POLL_MS = 12000;            /* >= 10 s per the faucet rule */
  var BUSY_ROTATE_AFTER = 8;      /* busy-refusals with one nonce, then rotate */
  var MAX_ATTEMPTS = 300;         /* ~60 min session cap */
  var BALANCE_SKIP_FLOP = 10;     /* already-funded guard */
  var LAND_DELTA_FLOP = 9;        /* balance jump that proves a grant landed */
  var QUEUE_GATE = 25;            /* queue below this = dip open, worth trying */
  var QUEUE_REFRESH_MS = 30000;   /* live queue status refresh interval */
  var WS_TIMEOUT_MS = 15000;
  var PLANCK_PER_FLOP = 1e18;

  /* ---------------- in-memory state (never persisted) ---------------- */
  var keypair = null;             /* sr25519 {publicKey, secretKey} or null */
  var address = '';
  var confirmed = false;          /* user confirmed the derived address */
  var useProxy = false;           /* claim path: false = direct, true = proxy */
  var nonce = '';
  var busyRefusals = 0;
  var attempts = 0;
  var polling = false;
  var pollGen = 0;
  var queueTimer = null;          /* live queue status refresh interval */
  var baselineFree = null;        /* BigInt planck or null when unreadable */
  var ws = null;
  var wsId = 0;
  var wsPending = {};
  var polkadotReady = null;       /* promise for the lazy-loaded bundles */

  /* ---------------- tiny DOM helpers (textContent only, never innerHTML) ---------------- */
  function el(id) { return document.getElementById(id); }
  function fcShow(id, message, type) {
    var n = el(id);
    n.textContent = message;
    n.className = 'output show' + (type ? ' ' + type : '');
  }
  function fcHide(id) {
    var n = el(id);
    n.textContent = '';
    n.className = 'output';
  }
  function fcLog(line) {
    var n = el('fcLog');
    var time = new Date().toLocaleTimeString();
    var text = n.textContent;
    var lines = text ? text.split('\n') : [];
    lines.push('[' + time + '] ' + line);
    if (lines.length > 200) lines = lines.slice(-200);
    n.textContent = lines.join('\n');
    n.classList.add('show');
    n.scrollTop = n.scrollHeight;
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function flopOf(planck) { return Number(planck) / PLANCK_PER_FLOP; }

  /* ---------------- address confirmation (button, not checkbox) ---------- */
  /* Checkboxes did not respond to taps on some Android browsers, so the
     confirmation is a big button instead. Same gate, easier target. */
  function setConfirmed(v) {
    confirmed = v;
    var b = el('fcConfirmBtn');
    if (b) {
      b.textContent = v ? '✓ Address confirmed' : '✓ This address matches my Flop wallet';
      b.classList.toggle('btn-success', v);
      b.classList.toggle('btn-secondary', !v);
    }
    el('fcStartBtn').disabled = !v || !keypair;
  }

  /* Claim path is also buttons (same tap problem as the checkbox). */
  function setPath(proxy) {
    useProxy = proxy;
    var d = el('fcPathDirectBtn'), p = el('fcPathProxyBtn');
    if (d) { d.classList.toggle('btn-success', !proxy); d.classList.toggle('btn-secondary', proxy); }
    if (p) { p.classList.toggle('btn-success', proxy); p.classList.toggle('btn-secondary', !proxy); }
  }

  /* ---------------- wipe: seed + keypair must not survive ---------------- */
  function wipeSecrets(reason) {
    if (keypair) {
      try { keypair.secretKey.fill(0); } catch (e) { /* already gone */ }
      try { keypair.publicKey.fill(0); } catch (e) { /* already gone */ }
    }
    keypair = null;
    address = '';
    nonce = '';
    var seed = el('fcSeed');
    if (seed) seed.value = '';
    var addr = el('fcAddress');
    if (addr) { addr.textContent = ''; addr.className = 'output'; }
    setConfirmed(false);
    el('fcStartBtn').disabled = true;
    el('fcDryBtn').disabled = true;
    if (reason) fcLog('Secrets wiped (' + reason + ').');
  }

  /* ---------------- lazy-load the sr25519 bundles ---------------- */
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('Failed to load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function loadPolkadot() {
    if (!polkadotReady) {
      polkadotReady = (async function () {
        if (window.polkadotUtilCrypto && window.polkadotUtilCrypto.cryptoIsReady()) return;
        /* util first: the crypto bundle needs window.polkadotUtil. */
        if (!window.polkadotUtil) await loadScript('polkadot-util.js');
        if (!window.polkadotUtilCrypto) await loadScript('polkadot-util-crypto.js');
        await window.polkadotUtilCrypto.cryptoWaitReady();
      })().catch(function (e) {
        polkadotReady = null;
        throw e;
      });
    }
    return polkadotReady;
  }
  function P() { return window.polkadotUtilCrypto; }
  function U() { return window.polkadotUtil; }

  /* ---------------- pure protocol helpers (also exposed for tests) ---------------- */
  function claimMessage(addr, n) {
    return 'flop-faucet-agent/v1|' + GENESIS_HASH + '|' + addr + '|' + n;
  }
  function storageKeyFor(addr) {
    var enc = new TextEncoder();
    var pub = P().decodeAddress(addr);
    var key = U().u8aConcat(
      P().xxhashAsU8a(enc.encode('System'), 128),
      P().xxhashAsU8a(enc.encode('Account'), 128),
      P().blake2AsU8a(pub, 128),
      pub
    );
    return U().u8aToHex(key);
  }
  function decodeFreeBalance(hex) {
    /* SCALE AccountInfo: nonce u32, consumers u32, providers u32,
       sufficients u32, then data.free as u128 LE at offset 16. */
    if (!hex || typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) return 0n;
    var bytes = U().hexToU8a(hex);
    if (bytes.length < 32) return 0n;
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return view.getBigUint64(16, true) | (view.getBigUint64(24, true) << 64n);
  }
  /* Mirror the SDK/script classifier for proxy (readable) responses. */
  var DEFINITIVE_REFUSALS = { faucet_busy: 1, signing_held: 1, transfer_failed: 1, transfer_preparation_failed: 1 };
  function classifyResult(r) {
    var hay = ((r && r.reason) || '') + ' ' + ((r && r.error) || '');
    if (r && r.success) return 'landed';
    if (r && r.outcome === 'proxy-error') return 'stop-definite'; /* the proxy itself failed — not a faucet verdict */
    if (r && (r.status === 429 || /429|1015|ip_range_daily_budget/i.test(hay))) return 'stop-rate-limited';
    if (r && r.outcome === 'refused') {
      if (r.reason === 'agent_daily_cap') return 'stop-definite';
      if (/busy|queue/i.test(hay)) return 'retry';
      if (r.action === 'fix_request' || r.action === 'report_to_operator') return 'stop-definite';
      return 'stop-definite';
    }
    if (r && r.status !== undefined && (r.status >= 500 || r.status === 408)) {
      return (r.reason && DEFINITIVE_REFUSALS[r.reason]) ? 'stop-definite' : 'retry';
    }
    return 'retry'; /* 'unavailable' | 'unknown' | transport errors */
  }

  /* ---------------- faucet reads ---------------- */
  async function getChain() {
    var res = await fetch(FAUCET_URL + '/chain', { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('Faucet /chain answered HTTP ' + res.status);
    var data = await res.json();
    if (!data.genesisHash || !data.network) throw new Error('Faucet /chain returned incomplete identity');
    return data;
  }
  async function getLimits() {
    var res = await fetch(FAUCET_URL + '/limits', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('Faucet /limits answered HTTP ' + res.status);
    return res.json();
  }
  function limitsText(d) {
    var f = (d && d.faucet) || {};
    var agent = f.agent || {};
    var refill = (agent.pools && agent.pools.refill) || {};
    var starter = (agent.pools && agent.pools.ordinaryStarter) || {};
    return 'Faucet: ' + (f.status || 'unknown')
      + '  ·  Queue (pending grants): ' + (typeof f.pendingGrants === 'number' ? f.pendingGrants : '?')
      + '\nRefill pool remaining: ' + (refill.remainingFlop !== undefined ? refill.remainingFlop + ' FLOP' : '?')
      + '  ·  Starter pool remaining: ' + (starter.remainingFlop !== undefined ? starter.remainingFlop + ' FLOP' : '?')
      + '\nRefill grant: ' + (agent.refillFlop !== undefined ? agent.refillFlop : 10) + ' FLOP'
      + '  ·  Wallet cap: ' + (agent.rolling24HourCapFlop !== undefined ? agent.rolling24HourCapFlop : 10) + ' FLOP / 24 h'
      + '  ·  Cooldown: 24 h'
      + '\nPer-IP caps: 3 claims/day per IP, 20/day per IP range.'
      + '\nRefill needs at least ' + (agent.minimumRefillSpendFlop || '0.5') + ' FLOP already spent on inference.';
  }

  /* ---------------- live queue status ---------------- */
  /* One prominent line so nobody tries while the queue is full and
     wonders why nothing lands. Same 25 gate the auto-claim uses:
     below 25 the dip is open. Pure function — tested, no DOM inside. */
  function queueVerdict(pendingGrants) {
    if (typeof pendingGrants !== 'number') {
      return { text: 'Queue status unavailable right now — press Refresh Limits to retry.', type: 'error' };
    }
    if (pendingGrants === 0) {
      return { text: '🎉 Queue is EMPTY (0 waiting) — now is the best time to try.', type: 'success' };
    }
    if (pendingGrants < QUEUE_GATE) {
      return { text: '🟢 Dip open! Only ' + pendingGrants + ' waiting (under ' + QUEUE_GATE + ') — a good time to try.', type: 'success' };
    }
    return { text: '🔴 Queue is full (' + pendingGrants + ' waiting) — wait until it drops below ' + QUEUE_GATE + ' before trying.', type: 'error' };
  }
  /* Refreshes the queue line AND the limits block from one /limits
     fetch. Runs on load, every 30 s, and on Refresh Limits. */
  function refreshQueue() {
    return getLimits().then(function (limits) {
      var v = queueVerdict(limits.faucet && limits.faucet.pendingGrants);
      var time = new Date().toLocaleTimeString();
      fcShow('fcQueue', v.text + ' (Updated ' + time + ')', v.type);
      fcShow('fcLimits', limitsText(limits), '');
    }).catch(function (e) {
      fcShow('fcQueue', 'Queue status unavailable right now: ' + e.message, 'error');
      fcShow('fcLimits', 'Could not read the faucet limits right now: ' + e.message + '\nPress Refresh Limits to retry.', 'error');
    });
  }

  /* ---------------- balance over raw WebSocket JSON-RPC ---------------- */
  function wsConnect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return Promise.resolve(ws);
    return new Promise(function (resolve, reject) {
      var sock;
      try { sock = new WebSocket(RPC_URL); } catch (e) { reject(e); return; }
      var to = setTimeout(function () { try { sock.close(); } catch (e) {} reject(new Error('RPC connect timed out')); }, WS_TIMEOUT_MS);
      sock.onopen = function () { clearTimeout(to); ws = sock; resolve(sock); };
      sock.onerror = function () { clearTimeout(to); reject(new Error('RPC connection failed')); };
      sock.onmessage = function (ev) {
        var data;
        try { data = JSON.parse(ev.data); } catch (e) { return; }
        var p = wsPending[data.id];
        if (!p) return;
        delete wsPending[data.id];
        clearTimeout(p.timer);
        if (data.error) p.reject(new Error(data.error.message || 'RPC error'));
        else p.resolve(data.result);
      };
      sock.onclose = function () { if (ws === sock) ws = null; };
    });
  }
  function wsCall(method, params) {
    return wsConnect().then(function (sock) {
      return new Promise(function (resolve, reject) {
        var id = ++wsId;
        var timer = setTimeout(function () {
          delete wsPending[id];
          reject(new Error('RPC request timed out'));
        }, WS_TIMEOUT_MS);
        wsPending[id] = { resolve: resolve, reject: reject, timer: timer };
        try {
          sock.send(JSON.stringify({ jsonrpc: '2.0', id: id, method: method, params: params }));
        } catch (e) {
          clearTimeout(timer);
          delete wsPending[id];
          reject(e);
        }
      });
    });
  }
  async function readFreeBalance(addr) {
    try {
      var hex = await wsCall('state_getStorage', [storageKeyFor(addr)]);
      if (!hex) return 0n; /* account does not exist on chain yet */
      return decodeFreeBalance(hex);
    } catch (e) {
      return null; /* unreachable — never blocks, the faucet's own cap is the backstop */
    }
  }

  /* ---------------- signing ---------------- */
  function signClaim(n) {
    var msg = new TextEncoder().encode(claimMessage(address, n));
    var sig = P().sr25519Sign(msg, keypair);
    return U().u8aToHex(sig);
  }

  /* ---------------- the two claim paths ---------------- */
  /* DIRECT (primary): simple request from the user's own browser. The
     response cannot be read from this origin (faucet ACAO is fixed to
     chat.flop.network), so this resolves on network success and the
     grant is verified via the on-chain balance. */
  async function claimDirect(n, signature) {
    await fetch(FAUCET_URL + '/v1/testnet/agent-claims', {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ address: address, nonce: n, signature: signature })
    });
    return { sent: true };
  }
  /* PROXY (fallback): same-origin POST, the server forwards the signed
     claim and returns the faucet's real verdict. Loses the own-IP
     advantage (shared Vercel egress IPs). */
  async function claimViaProxy(n, signature) {
    var res = await fetch('/api/faucet-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: address, nonce: n, signature: signature })
    });
    var data;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      /* The proxy itself answered (validation, genesis check, or not
         deployed) — this is not a faucet verdict, so stop instead of
         retrying a broken path 300 times. */
      return { success: false, outcome: 'proxy-error', error: (data && data.error) || ('Proxy answered HTTP ' + res.status), status: res.status };
    }
    return data || { success: false, outcome: 'unknown', error: 'Proxy returned an unreadable response' };
  }

  /* ---------------- UI state ---------------- */
  function setRunning(running) {
    polling = running;
    el('fcStartBtn').disabled = running || !keypair || !confirmed;
    el('fcConfirmBtn').disabled = running;
    el('fcStopBtn').disabled = !running;
    el('fcDeriveBtn').disabled = running;
    el('fcSeed').disabled = running;
    el('fcDryBtn').disabled = running || !keypair;
    el('fcPathDirectBtn').disabled = running;
    el('fcPathProxyBtn').disabled = running;
  }
  function refreshBalanceLine() {
    var n = el('fcBalance');
    n.textContent = 'Balance: ' + (baselineFree === null ? 'unreadable (RPC unreachable)' : flopOf(baselineFree).toFixed(4) + ' FLOP');
  }

  /* ---------------- derive ---------------- */
  async function derive() {
    var seed = el('fcSeed').value.trim();
    if (!seed) { fcShow('fcStatus', '⚠️ Enter your 12-word wallet seed first (the words, not a hex key).', 'error'); return; }
    var words = seed.split(/\s+/);
    if ([12, 15, 18, 21, 24].indexOf(words.length) === -1) {
      fcShow('fcStatus', '⚠️ A wallet seed is 12, 15, 18, 21 or 24 words — yours has ' + words.length + '.', 'error');
      return;
    }
    fcShow('fcStatus', 'Loading the sr25519 signing library…', '');
    try { await loadPolkadot(); } catch (e) {
      fcShow('fcStatus', '❌ Could not load the signing library: ' + e.message, 'error');
      return;
    }
    var mini;
    try {
      if (!P().mnemonicValidate(seed)) throw new Error('not a valid BIP39 mnemonic');
      mini = P().mnemonicToMiniSecret(seed);
    } catch (e) {
      fcShow('fcStatus', '❌ That does not look like a valid wallet seed: ' + e.message, 'error');
      return;
    }
    /* The mnemonic string is dropped here — only the keypair is kept. */
    seed = null;
    var kp = P().sr25519PairFromSeed(mini);
    try { mini.fill(0); } catch (e) {}
    keypair = kp;
    address = P().encodeAddress(kp.publicKey, 42);
    fcShow('fcAddress', 'Derived wallet address:\n' + address + '\n\nCheck it matches your Flop wallet, then tap the button below.', 'success');
    fcHide('fcStatus');
    setConfirmed(false);
    el('fcStartBtn').disabled = true;
    el('fcDryBtn').disabled = false;
    fcLog('Address derived (sr25519). Waiting for your confirmation.');
  }

  /* ---------------- dry-run: everything except signing + POST ---------------- */
  async function dryRun() {
    if (!keypair || !address) { fcShow('fcStatus', '⚠️ Derive your address first.', 'error'); return; }
    fcShow('fcStatus', 'Dry-run: checking the faucet and your balance (no signing, no claim)…', '');
    try {
      var chain = await getChain();
      if (chain.network !== 'testnet' || chain.genesisHash.toLowerCase() !== GENESIS_HASH) {
        fcShow('fcStatus', '❌ The faucet is not bound to the D10 testnet genesis. Refusing to continue.', 'error');
        return;
      }
      var limits = await getLimits();
      fcShow('fcLimits', limitsText(limits), '');
      var bal = await readFreeBalance(address);
      baselineFree = bal;
      refreshBalanceLine();
      fcShow('fcStatus',
        '✅ Dry-run OK — no signing, no claim sent.\n\nAddress: ' + address
        + '\nFaucet chain: testnet, genesis matches D10.'
        + '\nBalance: ' + (bal === null ? 'unreadable (RPC unreachable)' : flopOf(bal).toFixed(4) + ' FLOP')
        + (bal !== null && bal >= BigInt(Math.round(BALANCE_SKIP_FLOP * 1e18)) ? '\nYour balance is already ≥ 10 FLOP — no refill is needed.' : ''),
        'success');
      fcLog('Dry-run OK: chain + limits + balance checked, nothing sent.');
    } catch (e) {
      fcShow('fcStatus', '❌ Dry-run failed: ' + e.message, 'error');
    }
  }

  /* ---------------- polling ---------------- */
  async function startPolling() {
    if (!keypair || !address) { fcShow('fcStatus', '⚠️ Derive your address first.', 'error'); return; }
    if (!confirmed) {
      fcShow('fcStatus', '⚠️ Tap the button confirming the derived address matches your Flop wallet.', 'error');
      return;
    }
    /* claim path comes from setPath() (useProxy state), not a radio. */
    var gen = ++pollGen;
    setRunning(true);
    fcShow('fcStatus', 'Pre-flight checks…', '');
    try {
      var chain = await getChain();
      if (chain.network !== 'testnet' || chain.genesisHash.toLowerCase() !== GENESIS_HASH) {
        fcShow('fcStatus', '❌ The faucet is not bound to the D10 testnet genesis. Refusing to sign.', 'error');
        setRunning(false);
        return;
      }
      var limits = await getLimits();
      fcShow('fcLimits', limitsText(limits), '');
      if (limits.faucet && limits.faucet.status && limits.faucet.status !== 'open') {
        fcShow('fcStatus', '⚠️ The faucet reports status "' + limits.faucet.status + '". Polling anyway — stop any time.', '');
      }
      baselineFree = await readFreeBalance(address);
      refreshBalanceLine();
      if (baselineFree !== null && baselineFree >= BigInt(Math.round(BALANCE_SKIP_FLOP * 1e18))) {
        fcShow('fcStatus', '✅ Your balance is already ' + flopOf(baselineFree).toFixed(4) + ' FLOP (≥ 10) — no refill is needed. Nothing was sent.', 'success');
        setRunning(false);
        return;
      }
    } catch (e) {
      fcShow('fcStatus', '❌ Pre-flight failed: ' + e.message + '\n\nNothing was signed or sent.', 'error');
      setRunning(false);
      return;
    }

    nonce = String(Date.now());
    busyRefusals = 0;
    attempts = 0;
    var transportErrors = 0;
    fcLog('Polling started (' + (useProxy ? 'proxy path — shared IP, fallback' : 'direct path — this browser, your own IP') + '). One attempt every 12 s. Nonce ' + nonce + '.');
    fcShow('fcStatus', 'Polling… attempt 0 · balance ' + (baselineFree === null ? 'unreadable' : flopOf(baselineFree).toFixed(4) + ' FLOP') + '. Leave this tab open.', '');

    while (pollGen === gen) {
      attempts++;
      var outcome = '';
      var landed = false;
      var verdict = 'retry';
      var retryAfter = 0;
      try {
        var signature = signClaim(nonce);
        if (useProxy) {
          var r = await claimViaProxy(nonce, signature);
          verdict = classifyResult(r);
          if (verdict === 'landed') {
            landed = true;
            outcome = 'proxy: grant accepted' + (r.txHash ? ', tx ' + r.txHash : '') + (r.amount ? ' (' + r.amount + ' FLOP)' : '');
          } else if (verdict === 'stop-rate-limited') {
            outcome = 'proxy: rate-limited' + (r.retryAfterSeconds ? ' (retry after ' + r.retryAfterSeconds + ' s)' : '') + ' — stopping';
          } else if (verdict === 'stop-definite') {
            outcome = r.outcome === 'proxy-error'
              ? 'proxy error: ' + (r.error || 'the CoreSign proxy failed') + ' — stopping (switch to the Direct path)'
              : 'proxy: refused (' + (r.reason || r.error || 'no reason given') + ') — stopping';
          } else {
            outcome = 'proxy: ' + (r.reason || r.outcome || 'unknown') + ' — will retry with the same nonce';
            if (r.reason === 'faucet_busy' || /busy|queue/i.test((r.reason || '') + ' ' + (r.error || ''))) {
              busyRefusals++;
              if (busyRefusals >= BUSY_ROTATE_AFTER) {
                nonce = String(Date.now());
                busyRefusals = 0;
                fcLog('Nonce rotated after 8 busy-refusals (new nonce ' + nonce + ').');
              }
            } else busyRefusals = 0;
            retryAfter = r.retryAfterSeconds || 0;
          }
        } else {
          /* Direct path: the faucet's reply cannot be read from this
             origin, so "sent" is all we know — the balance decides. */
          await claimDirect(nonce, signature);
          outcome = 'direct: claim sent (reply unreadable from this site — verifying via balance)';
          verdict = 'retry';
        }
        transportErrors = 0;
      } catch (e) {
        transportErrors++;
        outcome = 'network error: ' + String(e && e.message || e).slice(0, 120) + ' — will verify via balance';
        verdict = 'retry';
        if (transportErrors >= 3) {
          fcLog('Attempt ' + attempts + ': ' + outcome);
          fcShow('fcStatus', '❌ Stopped after 3 consecutive network errors. Your balance was checked — no grant was seen. Try again later.', 'error');
          break;
        }
      }
      /* The signature is never logged; the log holds only outcomes. */
      fcLog('Attempt ' + attempts + ': ' + outcome);

      /* Reconcile via balance after every attempt (direct path) or
         after an ambiguous proxy outcome. */
      var now = null;
      var deltaFlop = null;
      try { now = await readFreeBalance(address); } catch (e) { now = null; }
      if (now !== null && baselineFree !== null) {
        deltaFlop = flopOf(now - baselineFree);
        if (deltaFlop >= LAND_DELTA_FLOP) landed = true;
        if (now !== baselineFree) {
          baselineFree = now;
          refreshBalanceLine();
        }
      }
      if (landed) {
        fcShow('fcStatus', '✅ GRANT LANDED — your balance rose' + (deltaFlop !== null ? ' by ' + deltaFlop.toFixed(4) + ' FLOP' : ' by at least ' + LAND_DELTA_FLOP + ' FLOP') + '.'
          + (now !== null ? '\nBalance now: ' + flopOf(now).toFixed(4) + ' FLOP.' : '')
          + '\nSpend it on inference with an independent miner to earn Agent vouchers.', 'success');
        fcLog('Grant landed (verified by on-chain balance). Stopping.');
        break;
      }
      if (verdict === 'stop-rate-limited' || verdict === 'stop-definite') {
        fcShow('fcStatus', '⛔ Stopped: ' + outcome + '.\n\nNo further attempts were sent.', 'error');
        break;
      }
      if (attempts >= MAX_ATTEMPTS) {
        fcShow('fcStatus', '⏱️ Session limit reached (' + MAX_ATTEMPTS + ' attempts, ~60 min). Press Start again to continue polling.', '');
        break;
      }
      /* Direct path: rotate the nonce after 8 attempts with no balance
         movement — same idea as the proxy busy-rotation, since the
         reply (and therefore the refusal reason) cannot be read. */
      if (!useProxy && attempts % BUSY_ROTATE_AFTER === 0) {
        nonce = String(Date.now());
        fcLog('Nonce rotated after 8 attempts without a balance change (new nonce ' + nonce + ').');
      }
      var waitMs = Math.min(Math.max(POLL_MS, retryAfter * 1000), 300000);
      fcShow('fcStatus', 'Polling… attempt ' + attempts + ' · next try in ' + Math.round(waitMs / 1000) + ' s · balance ' + (baselineFree === null ? 'unreadable' : flopOf(baselineFree).toFixed(4) + ' FLOP') + '. Leave this tab open.', '');
      await sleep(waitMs);
    }

    setRunning(false);
    if (pollGen === gen) wipeSecrets('polling ended');
  }

  function stopPolling(manual) {
    pollGen++; /* invalidates the loop */
    setRunning(false);
    if (manual) {
      fcShow('fcStatus', '⏹️ Stopped. Nothing further will be sent.', '');
      wipeSecrets('stopped by user');
    }
    try { if (ws) ws.close(); } catch (e) {}
    ws = null;
  }

  /* ---------------- wire up ---------------- */
  el('fcDeriveBtn').addEventListener('click', derive);
  el('fcDryBtn').addEventListener('click', dryRun);
  el('fcStartBtn').addEventListener('click', startPolling);
  el('fcStopBtn').addEventListener('click', function () { stopPolling(true); });
  el('fcRefreshLimits').addEventListener('click', function () { refreshQueue(); });
  el('fcConfirmBtn').addEventListener('click', function () {
    if (!keypair) { fcShow('fcStatus', '⚠️ Derive your address first.', 'error'); return; }
    setConfirmed(!confirmed);
  });
  el('fcPathDirectBtn').addEventListener('click', function () { setPath(false); });
  el('fcPathProxyBtn').addEventListener('click', function () { setPath(true); });
  /* Editing the seed after deriving invalidates the derived address. */
  el('fcSeed').addEventListener('input', function () {
    if (keypair) {
      wipeSecrets('seed changed');
      fcHide('fcStatus');
      fcLog('Seed edited — derived address cleared. Press "Derive Address" again.');
    }
  });
  /* The seed must not survive a tab close or navigation — stop any
     polling loop too, so a hidden page never keeps signing. */
  window.addEventListener('pagehide', function () { stopPolling(false); wipeSecrets('page hidden'); if (queueTimer) { clearInterval(queueTimer); queueTimer = null; } });
  window.addEventListener('beforeunload', function () { stopPolling(false); wipeSecrets('page unloading'); if (queueTimer) { clearInterval(queueTimer); queueTimer = null; } });
  /* Live queue status: refresh on load and every 30 s, so the user
     sees whether the dip is open before deciding to try. */
  refreshQueue();
  queueTimer = setInterval(refreshQueue, QUEUE_REFRESH_MS);

  /* Test hooks: pure protocol helpers, no secrets involved. */
  window.__coresignFaucet = {
    claimMessage: claimMessage,
    storageKeyFor: storageKeyFor,
    decodeFreeBalance: decodeFreeBalance,
    classifyResult: classifyResult,
    queueVerdict: queueVerdict,
    genesisHash: GENESIS_HASH,
    pollMs: POLL_MS
  };
})();
