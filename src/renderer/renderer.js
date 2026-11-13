'use strict';

const api = window.microtrack;

const CHECK_PROBLEMS = {
  PRICE_HIDDEN: 'The store page is hiding the price.',
  STORE_MISMATCH: 'The site showed a different store.',
  STORE_UNCONFIRMED: 'Could not confirm the store on the page.',
  BOT_BLOCKED: 'Micro Center asked for verification.',
  NOT_FOUND: 'The product page is gone.',
  PARSE_ERROR: 'Could not read the product page.',
  NETWORK_ERROR: 'Could not reach Micro Center.',
  BROWSER_UNAVAILABLE: 'The page loader could not start.',
  INVALID_INPUT: 'The saved link is not valid.',
};

const $ = (id) => document.getElementById(id);
const storeSelect = $('store');
const dateInput = $('purchase-date');
const rowsBox = $('rows');
const formError = $('form-error');
const submitButton = $('submit');
const checkNow = $('check-now');
const runStatus = $('run-status');
const banner = $('banner');
const itemsBox = $('items');
const emptyNote = $('empty');

// State that must survive the item cards being rebuilt on every update.
let armedRemoveId = null;
let armedRemoveTimer = null;
let lastError = null;
let defaultDate = null;

const money = (cents) => `$${(cents / 100).toFixed(2)}`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function when(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? `today at ${time}` : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

// ---------- Add purchase form ----------

function addRow(url = '', price = '') {
  const row = el('div', 'row');

  const link = el('input');
  link.type = 'text';
  link.className = 'row-url';
  link.placeholder = 'https://www.microcenter.com/product/…';
  link.setAttribute('aria-label', 'Product link');
  link.spellcheck = false;
  link.autocomplete = 'off';
  link.value = url;

  const paid = el('input');
  paid.type = 'text';
  paid.className = 'row-price';
  paid.placeholder = '0.00';
  paid.inputMode = 'decimal';
  paid.setAttribute('aria-label', 'Price paid');
  paid.autocomplete = 'off';
  paid.value = price;

  const remove = el('button', 'icon', '×');
  remove.type = 'button';
  remove.title = 'Remove this row';
  remove.setAttribute('aria-label', 'Remove this row');
  remove.addEventListener('click', () => {
    row.remove();
    if (rowsBox.children.length === 0) addRow();
  });

  // Pasting several links fills one row per link. Every pasted link gets a
  // row, including ones that are not product pages, so a bad link is flagged
  // on submit instead of quietly disappearing.
  link.addEventListener('paste', (event) => {
    const text = event.clipboardData ? event.clipboardData.getData('text') : '';
    const links = text.split(/\s+/).filter((part) => /:\/\/|microcenter\.com/i.test(part));
    if (links.length < 2) return;
    event.preventDefault();
    // Keep whatever is already typed in this box; only fill it when it is empty.
    if (!link.value.trim()) link.value = links.shift();
    let after = row;
    for (const extra of links) {
      const created = addRow(extra);
      after.after(created);
      after = created;
    }
    (link.value.trim() && !paid.value.trim() ? paid : after.querySelector('.row-price')).focus();
  });

  const error = el('p', 'row-error');
  error.hidden = true;

  row.append(link, paid, remove, error);
  rowsBox.append(row);
  return row;
}

function resetRows() {
  rowsBox.replaceChildren();
  for (let i = 0; i < 3; i++) addRow();
}

function clearErrors() {
  formError.hidden = true;
  formError.textContent = '';
  for (const row of rowsBox.children) {
    row.classList.remove('invalid');
    const error = row.querySelector('.row-error');
    error.hidden = true;
    error.textContent = '';
  }
}

function showFormError(message) {
  formError.textContent = message;
  formError.hidden = false;
}

$('add-row').addEventListener('click', () => addRow().querySelector('.row-url').focus());

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearErrors();

  // Rows left completely blank are ignored; the rest keep their position for error messages.
  const filled = [...rowsBox.children].filter((row) => row.querySelector('.row-url').value.trim() || row.querySelector('.row-price').value.trim());
  if (filled.length === 0) {
    showFormError('Paste at least one product link and the price you paid.');
    return;
  }

  submitButton.disabled = true;
  try {
    const result = await api.addPurchase({
      storeId: storeSelect.value,
      purchaseDate: dateInput.value,
      items: filled.map((row) => ({
        url: row.querySelector('.row-url').value.trim(),
        price: row.querySelector('.row-price').value.trim(),
      })),
    });

    if (result.ok) {
      try {
        localStorage.setItem('storeId', storeSelect.value);
      } catch {
        // Remembering the store is a convenience only.
      }
      resetRows();
      await refresh();
      return;
    }

    if (result.error) showFormError(result.error);
    for (const { index, message } of result.rowErrors) {
      const row = filled[index];
      if (!row) continue;
      row.classList.add('invalid');
      const error = row.querySelector('.row-error');
      error.textContent = message;
      error.hidden = false;
    }
    if (!result.error && result.rowErrors.length > 0) showFormError('Nothing was added yet. Fix the highlighted rows and try again.');
  } catch (error) {
    showFormError(`Could not add the purchase: ${error && error.message ? error.message : error}`);
  } finally {
    submitButton.disabled = false;
  }
});

// ---------- Tracked items ----------

function windowBadge(item) {
  const w = item.window;
  if (item.status === 'EXPIRED' || w.expired) return ['Protection ended', 'ended'];
  if (w.daysLeft === 0) return [`Day ${w.day} of ${w.totalDays} — last day`, 'urgent'];
  const left = `${w.daysLeft} day${w.daysLeft === 1 ? '' : 's'} left`;
  return [`Day ${w.day} of ${w.totalDays} — ${left}`, w.daysLeft <= 3 ? 'urgent' : 'open'];
}

function priceCell(label, value) {
  const cell = el('div', 'price-cell');
  cell.append(el('span', 'price-label', label), el('span', 'price-value', value));
  return cell;
}

function itemCard(item) {
  const ended = item.status === 'EXPIRED' || item.window.expired;
  const card = el('article', `item${item.refundCents > 0 ? ' dropped' : ''}${ended ? ' ended' : ''}`);

  const head = el('div', 'item-head');
  const title = el('button', 'item-title', item.productName || `Product ${item.productId} (name appears after the first check)`);
  title.type = 'button';
  title.title = 'Open the product page in your browser';
  title.addEventListener('click', () => void api.openItem(item.id));
  const [badgeText, badgeTone] = windowBadge(item);
  head.append(title, el('span', `badge ${badgeTone}`, badgeText));
  card.append(head);

  const meta = [item.storeLabel, item.sku ? `SKU ${item.sku}` : null, `Bought ${item.purchaseDate}`];
  if (item.inStock === false && !ended) meta.push('Out of stock at this store');
  card.append(el('p', 'item-meta muted', meta.filter(Boolean).join(' · ')));

  const prices = el('div', 'prices');
  prices.append(priceCell('You paid', money(item.purchasePriceCents)));
  prices.append(priceCell(ended ? 'Last price seen' : 'Price now', item.currentPriceCents === null ? '—' : money(item.currentPriceCents)));
  prices.append(priceCell('Lowest seen', item.lowestPriceCents === null ? '—' : money(item.lowestPriceCents)));
  card.append(prices);

  if (item.refundCents > 0) {
    card.append(el('p', 'drop', `−${money(item.refundCents)} drop. You are eligible for a refund of the difference.`));
  }

  const footer = el('div', 'item-foot');
  const notes = [];
  const problem = item.lastCheckStatus && item.lastCheckStatus !== 'OK' ? CHECK_PROBLEMS[item.lastCheckStatus] || 'The last check did not work.' : null;
  if (ended) {
    notes.push('No longer checked.');
  } else if (problem) {
    const last = when(item.lastCheckedAt);
    notes.push(`${problem} ${last ? `Price shown is from ${last}.` : 'No price read yet.'}`);
  } else if (item.lastCheckedAt) {
    notes.push(`Checked ${when(item.lastCheckedAt)}.`);
  } else {
    notes.push('Waiting for the first check.');
  }
  footer.append(el('span', `muted small${problem && !ended ? ' problem' : ''}`, notes.join(' ')));

  // Which item is armed is kept outside the card, keyed by item id, because
  // cards are rebuilt (and may be re-sorted) whenever a result arrives.
  const armed = armedRemoveId === item.id;
  const remove = el('button', 'link', armed ? 'Click again to remove' : 'Remove');
  remove.type = 'button';
  remove.addEventListener('click', async () => {
    if (armedRemoveId !== item.id) {
      armedRemoveId = item.id;
      clearTimeout(armedRemoveTimer);
      armedRemoveTimer = setTimeout(() => {
        armedRemoveId = null;
        void refresh();
      }, 5000);
      remove.textContent = 'Click again to remove';
      return;
    }
    armedRemoveId = null;
    clearTimeout(armedRemoveTimer);
    await api.removeItem(item.id);
    await refresh();
  });
  footer.append(remove);
  card.append(footer);

  return card;
}

function renderState(state) {
  const { items, running, lastRun } = state;

  // The app stays open for days: keep "today" current in the date picker, and
  // move the pre-filled date forward unless the person has chosen another one.
  dateInput.max = state.today;
  if (defaultDate === null || dateInput.value === defaultDate || !dateInput.value) dateInput.value = state.today;
  defaultDate = state.today;

  itemsBox.replaceChildren(...items.map(itemCard));
  emptyNote.hidden = items.length > 0;

  checkNow.disabled = running || items.every((item) => item.status === 'EXPIRED' || item.window.expired);
  checkNow.textContent = running ? 'Checking…' : 'Check prices now';

  if (running) lastError = null;
  if (lastError && !running) {
    runStatus.textContent = lastError;
  } else if (running) {
    runStatus.textContent = 'Checking prices. A Micro Center window may appear if the site asks for verification.';
  } else if (lastRun) {
    runStatus.textContent = `Last check ${when(lastRun.finishedAt)}: ${lastRun.succeeded} of ${lastRun.attempted} price${lastRun.attempted === 1 ? '' : 's'} read.`;
  } else {
    runStatus.textContent = 'Prices are checked once a day while MicroTrack is open.';
  }

  const drops = items.filter((item) => item.refundCents > 0);
  const total = drops.reduce((sum, item) => sum + item.refundCents, 0);
  const blocked = !running && items.some((item) => item.lastCheckStatus === 'BOT_BLOCKED' && !item.window.expired);
  const messages = [];
  if (drops.length > 0) {
    messages.push(`${drops.length} item${drops.length === 1 ? ' has' : 's have'} dropped in price. You could claim back ${money(total)}.`);
  }
  if (blocked) {
    messages.push('Micro Center asked for verification, so some prices were not read today. Press "Check prices now" and complete the verification in the window that opens.');
  }
  banner.className = `banner ${blocked ? 'warn' : 'good'}`;
  banner.textContent = messages.join(' ');
  banner.hidden = messages.length === 0;
}

let refreshing = false;
let refreshAgain = false;
async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      renderState(await api.getState());
    } while (refreshAgain);
  } catch (error) {
    runStatus.textContent = `Could not load your items: ${error && error.message ? error.message : error}`;
    checkNow.disabled = false;
    checkNow.textContent = 'Check prices now';
  } finally {
    refreshing = false;
  }
}

checkNow.addEventListener('click', async () => {
  checkNow.disabled = true;
  lastError = null;
  try {
    await api.runChecks();
  } catch (error) {
    // Kept until the next run starts, so a re-render does not wipe it straight away.
    lastError = `The check could not run: ${error && error.message ? error.message : error}`;
  }
  await refresh();
});

// ---------- Settings ----------

const setDesktop = $('set-desktop');
const setDiscord = $('set-discord');
const setEmailTo = $('set-email-to');
const setResend = $('set-resend');
const setEmailFrom = $('set-email-from');
const setTray = $('set-tray');
const setLogin = $('set-login');
const settingsResult = $('settings-result');
const SETTING_ERROR_FIELDS = ['discordWebhook', 'emailTo', 'resendKey', 'emailFrom'];
let clearDiscord = false;
let clearResend = false;

function secretState(node, input, clearButton, configured, clearing) {
  node.textContent = clearing ? '(will be removed when you save)' : configured ? '(saved)' : '(not set)';
  input.placeholder = configured && !clearing ? 'Saved. Leave blank to keep it.' : input.dataset.hint;
  clearButton.hidden = !configured || clearing;
}

function showSettings(settings) {
  setDesktop.checked = settings.desktopAlerts;
  setEmailTo.value = settings.emailTo;
  setEmailFrom.value = settings.emailFrom;
  setTray.checked = settings.keepInTray;
  setLogin.checked = settings.startAtLogin;
  setLogin.disabled = !settings.canStartAtLogin;
  $('login-note').hidden = settings.canStartAtLogin;
  setDiscord.value = '';
  setResend.value = '';
  clearDiscord = false;
  clearResend = false;
  secretState($('discord-state'), setDiscord, $('clear-discord'), settings.discordConfigured, false);
  secretState($('email-state'), setResend, $('clear-resend'), settings.emailKeyConfigured, false);
  $('secrets-note').hidden = settings.secretsAvailable;
  showAlertError(settings.lastAlertError);
}

function showAlertError(message) {
  const alertError = $('alert-error');
  alertError.textContent = message ? `An alert could not be sent and will be retried. ${message}` : '';
  alertError.hidden = !message;
}

// Delivery problems can appear or clear at any time; this never touches the form fields being edited.
async function refreshAlertStatus() {
  try {
    showAlertError((await api.getAlertStatus()).lastAlertError);
  } catch {
    // Not worth interrupting anything for.
  }
}

function showSettingErrors(errors) {
  for (const field of SETTING_ERROR_FIELDS) {
    const node = $(`err-${field}`);
    node.textContent = errors[field] || '';
    node.hidden = !errors[field];
  }
}

$('clear-discord').addEventListener('click', () => {
  clearDiscord = true;
  setDiscord.value = '';
  secretState($('discord-state'), setDiscord, $('clear-discord'), true, true);
});
$('clear-resend').addEventListener('click', () => {
  clearResend = true;
  setResend.value = '';
  secretState($('email-state'), setResend, $('clear-resend'), true, true);
});

// Starting at sign-in opens no window, so it needs the tray.
setLogin.addEventListener('change', () => {
  if (setLogin.checked) setTray.checked = true;
});
setTray.addEventListener('change', () => {
  if (!setTray.checked) setLogin.checked = false;
});

/** @param applyRemovals False for a test: a pending "Remove" is only carried out by Save. */
async function saveSettings(applyRemovals = true) {
  showSettingErrors({});
  const pendingDiscord = clearDiscord;
  const pendingResend = clearResend;
  const result = await api.saveSettings({
    desktopAlerts: setDesktop.checked,
    discordWebhook: setDiscord.value,
    clearDiscord: applyRemovals && clearDiscord && !setDiscord.value.trim(),
    resendKey: setResend.value,
    clearEmailKey: applyRemovals && clearResend && !setResend.value.trim(),
    emailTo: setEmailTo.value,
    emailFrom: setEmailFrom.value,
    keepInTray: setTray.checked,
    startAtLogin: setLogin.checked,
  });
  if (!result.ok) {
    showSettingErrors(result.errors);
    settingsResult.textContent = 'Not saved. Fix the fields marked above.';
    return false;
  }
  showSettings(result.settings);
  if (!applyRemovals) {
    // Still waiting for Save: show the removal as pending again.
    if (pendingDiscord && result.settings.discordConfigured) $('clear-discord').click();
    if (pendingResend && result.settings.emailKeyConfigured) $('clear-resend').click();
  }
  settingsResult.textContent = 'Settings saved.';
  return true;
}

$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('save-settings');
  button.disabled = true;
  try {
    await saveSettings();
  } catch (error) {
    settingsResult.textContent = `Could not save: ${error && error.message ? error.message : error}`;
  } finally {
    button.disabled = false;
  }
});

$('test-alert').addEventListener('click', async () => {
  const button = $('test-alert');
  button.disabled = true;
  try {
    // Test what is on screen, not what was saved last time.
    if (!(await saveSettings(false))) return;
    settingsResult.textContent = 'Sending a test alert…';
    const result = await api.sendTestAlert();
    settingsResult.textContent = `Windows notification: ${result.desktop} Discord: ${result.discord} Email: ${result.email}`;
    void refreshAlertStatus();
  } catch (error) {
    settingsResult.textContent = `Could not send the test: ${error && error.message ? error.message : error}`;
  } finally {
    button.disabled = false;
  }
});

async function start() {
  for (const input of [setDiscord, setResend]) input.dataset.hint = input.placeholder;
  showSettings(await api.getSettings());

  const stores = await api.listStores();
  const sorted = [...stores].sort((a, b) => `${a.state} ${a.name}`.localeCompare(`${b.state} ${b.name}`));
  for (const store of sorted) {
    const option = el('option', null, `${store.state} - ${store.name}`);
    option.value = store.id;
    storeSelect.append(option);
  }
  let saved = null;
  try {
    saved = localStorage.getItem('storeId');
  } catch {
    saved = null;
  }
  if (saved && sorted.some((store) => store.id === saved)) storeSelect.value = saved;

  const state = await api.getState();
  resetRows();
  renderState(state);

  api.onStateChanged(() => {
    void refresh();
    void refreshAlertStatus();
  });
  // Countdown badges roll over at midnight even if nothing else changes.
  setInterval(() => void refresh(), 10 * 60 * 1000);
}

void start();
