'use strict';
// Wallet tab: a new receive address with its QR code, encryption, unlock and the 12 words.
// Every change goes through /api/wallet/<action>. Passphrases and words live only in the
// fields and the open list; nothing is kept once they are cleared or hidden.
(function () {
  const $ = (id) => document.getElementById(id);
  // Longer than this is "until the node restarts" (the page asks for about three years)
  const UNTIL_RESTART = 50_000_000;
  const WORDS_SHOWN_MS = 120000;
  let state = null;
  let hideTimer = null;

  async function post(action, body = {}) {
    try {
      const res = await fetch(`api/wallet/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    } catch {
      return { error: 'The dashboard cannot reach its server.' };
    }
  }

  function say(el, text, kind = '') {
    el.className = kind ? `small ${kind}` : 'small';
    el.textContent = text;
  }

  // The form's buttons are disabled while its request runs, so a second press sends nothing
  async function busy(form, fn) {
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((b) => { b.disabled = true; });
    try { return await fn(); } finally { buttons.forEach((b) => { b.disabled = false; }); }
  }

  function update(w) {
    state = w;
    const on = w.enabled;
    $('words-nudge').hidden = !on || w.wordsNoted !== false || w.hasWords === false;
    $('new-address').disabled = !on;
    const enc = on ? w.encryption : null;
    const badge = $('enc-state');
    badge.className = `state ${enc === 'none' ? 'state-unknown' : enc ? 'state-available' : ''}`;
    badge.textContent = { none: 'Not encrypted', locked: 'Locked', unlocked: 'Unlocked' }[enc] || '';
    $('enc-none').hidden = enc !== 'none';
    $('enc-locked').hidden = enc !== 'locked';
    $('enc-unlocked').hidden = enc !== 'unlocked';
    $('change-pass').hidden = enc !== 'locked' && enc !== 'unlocked';
    if (enc === 'unlocked') {
      const left = w.unlockedUntil - Date.now() / 1000;
      $('unlocked-note').textContent = left > UNTIL_RESTART
        ? 'Unlocked until the node restarts. Anything with the RPC password can spend from it until then.'
        : `Unlocked until ${new Date(w.unlockedUntil * 1000).toLocaleString()}. Anything with the RPC password can spend from it until then.`;
    }
    $('words-pass-label').hidden = !enc || enc === 'none';
  }

  // Receive: a new address, or one from the list, with its QR code
  function showAddress(address) {
    $('receive-addr').textContent = address;
    $('receive-addr-row').hidden = false;
    const qr = $('receive-qr');
    qr.replaceChildren(window.qrSvg(address));
    qr.firstChild.setAttribute('role', 'img');
    qr.firstChild.setAttribute('aria-label', `QR code of ${address}`);
    qr.hidden = false;
  }

  $('new-address').addEventListener('click', async () => {
    const btn = $('new-address');
    btn.disabled = true;
    say($('receive-msg'), 'Asking the node…');
    const r = await post('address');
    btn.disabled = false;
    if (r.error) { say($('receive-msg'), r.error, 'bad'); return; }
    say($('receive-msg'), '');
    showAddress(r.address);
    pollWallet();
  });

  // Encryption
  $('encrypt-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    const pass = $('enc-pass').value;
    if (pass.length < 8) { say(msg, 'The passphrase needs at least 8 characters.', 'bad'); return; }
    if (pass !== $('enc-pass2').value) { say(msg, 'The two passphrases are not the same.', 'bad'); return; }
    busy(form, async () => {
      say(msg, 'Encrypting…');
      const r = await post('encrypt', { passphrase: pass });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      form.reset();
      say(msg, r.newSeed
        ? 'Encrypted. The node is restarting and will start locked. This wallet has no 12 words and its new keys are only in the wallet file: make a new backup of it.'
        : 'Encrypted. The node is restarting and will start locked; unlock it here once it is back. The 12 words stay the same.', 'ok');
      setTimeout(pollWallet, 15000);
    });
  });

  $('unlock-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    busy(form, async () => {
      say(msg, 'Unlocking…');
      const r = await post('unlock', { passphrase: $('unlock-pass').value, seconds: Number($('unlock-for').value) });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      $('unlock-pass').value = '';
      say(msg, 'Unlocked.', 'ok');
      pollWallet();
    });
  });

  $('lock-now').addEventListener('click', async () => {
    const r = await post('lock');
    say($('enc-msg'), r.error || 'Locked.', r.error ? 'bad' : 'ok');
    pollWallet();
  });

  $('change-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    const next = $('change-new').value;
    if (next.length < 8) { say(msg, 'The new passphrase needs at least 8 characters.', 'bad'); return; }
    if (next !== $('change-new2').value) { say(msg, 'The two new passphrases are not the same.', 'bad'); return; }
    busy(form, async () => {
      const r = await post('passphrase', { old: $('change-old').value, passphrase: next });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      form.reset();
      $('change-pass').open = false;
      say(msg, 'Passphrase changed.', 'ok');
    });
  });

  // Recovery words
  function hideWords() {
    clearTimeout(hideTimer);
    $('words-list').replaceChildren();
    $('words-extra').textContent = '';
    $('words-box').hidden = true;
    $('words-form').hidden = false;
  }

  $('words-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('words-msg');
    busy(form, async () => {
      say(msg, '');
      const encrypted = state && state.encryption && state.encryption !== 'none';
      const r = await post('words', encrypted ? { passphrase: $('words-pass').value } : {});
      $('words-pass').value = '';
      if (r.error) { say(msg, r.error, 'bad'); return; }
      $('words-list').replaceChildren(...r.words.map((word) => {
        const li = document.createElement('li');
        li.textContent = word;
        return li;
      }));
      const extra = $('words-extra');
      extra.hidden = !r.passphrase;
      extra.textContent = r.passphrase ? `This wallet also has a BIP39 passphrase, needed with the words: ${r.passphrase}` : '';
      $('words-box').hidden = false;
      form.hidden = true;
      hideTimer = setTimeout(hideWords, WORDS_SHOWN_MS);
    });
  });

  $('words-hide').addEventListener('click', hideWords);
  $('words-noted').addEventListener('click', async () => {
    const r = await post('noted');
    hideWords();
    say($('words-msg'), r.error || 'Thank you. The reminder is gone.', r.error ? 'bad' : 'ok');
    pollWallet();
  });

  $('nudge-show').addEventListener('click', () => {
    $('words-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
    (state && state.encryption !== 'none' ? $('words-pass') : $('words-show')).focus();
  });

  // The words never stay behind in a tab that is out of sight
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.tab !== 'wallet') hideWords();
  }));
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideWords(); });

  window.walletPanel = {
    update,
    showAddress(address) {
      showAddress(address);
      $('receive-addr-row').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
  };
})();
