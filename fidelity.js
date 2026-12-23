// ─── Fidelity sign fix ─────────────────────────────────────────────────────────
// Monarch already syncs this 401(k) through Plaid, which reports payroll
// contributions as negative. This tab finds those rows in Monarch and flips them
// to positive. It never contacts Fidelity, and nothing is written without a click.
//
// Loaded after popup.js and reuses its Monarch session and GraphQL helpers.

const FID_STORAGE_KEY  = 'fidelitySignFix';
const FID_LOOKBACK_DAYS = 30;
// "Since the last run" always covers at least FID_LOOKBACK_DAYS, and reaches back this
// much before the last run because Plaid can post a contribution days after its date.
// Looking at a day twice is harmless: rows that are already positive never match.
const FID_OVERLAP_DAYS = 14;
const FID_PAGE_SIZE    = 200;

const FID_DEFAULT_SETTINGS = {
  accountId: '',                    // empty = find the account by name
  accountName: 'Oracle 401(k)',
  suffix: ' - contribution',
  range: 'auto',                    // auto | last30 | custom
  from: '',
  to: '',
};

// Column order and format of Monarch's own export, which its import accepts back.
const FID_CSV_COLUMNS = [
  'Date', 'Merchant', 'Category', 'Account', 'Original Statement', 'Notes', 'Amount',
  'Tags', 'Owner', 'Reviewed', 'Reviewed At', 'Reviewed By', 'Pending', 'Id',
];

const FID_TX_FIELDS = `
  id date amount pending plaidName notes
  reviewedAt reviewedByUser { name }
  ownedByUser { name }
  category { name }
  merchant { name }
  account { id displayName }
  tags { name }
`;

// ─── Pure helpers ──────────────────────────────────────────────────────────────

const fidCents = amount => Math.round(Number(amount) * 100);
const fidPlural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function fidMoney(amount) {
  const abs = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${amount < 0 ? '-' : ''}$${abs}`;
}

function fidSum(rows, key) {
  return rows.reduce((cents, row) => cents + fidCents(row[key]), 0) / 100;
}

function fidAddDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function fidShortDate(isoDate) {
  return new Date(isoDate + 'T00:00:00Z')
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function fidDateRange(settings, checkedThrough, today = localIsoDate()) {
  if (settings.range === 'custom') return { start: settings.from, end: settings.to };
  const lookback = fidAddDays(today, -FID_LOOKBACK_DAYS);
  if (settings.range === 'auto' && checkedThrough) {
    const sinceLastRun = fidAddDays(checkedThrough, -FID_OVERLAP_DAYS);
    return { start: sinceLastRun < lookback ? sinceLastRun : lookback, end: today };
  }
  return { start: lookback, end: today };
}

const fidIsContribution = (tx, suffix) => !!suffix && (tx.plaidName || '').trimEnd().endsWith(suffix);

/** The whole matching rule: statement ends with the suffix AND the amount is negative. */
function fidMatches(tx, suffix) {
  return fidIsContribution(tx, suffix) && fidCents(tx.amount) < 0;
}

function fidFundName(statement, suffix) {
  return statement.trimEnd().slice(0, -suffix.length) || statement;
}

function fidCsv(entries) {
  const lines = entries.map(({ tx, amount }) => [
    tx.date,
    tx.merchant?.name,
    tx.category?.name,
    tx.account?.displayName,
    tx.plaidName,
    tx.notes,
    amount.toFixed(2),
    (tx.tags || []).map(tag => tag.name).join(','),
    tx.ownedByUser?.name || 'Shared',
    tx.reviewedAt ? 'Reviewed' : '',
    tx.reviewedAt ? new Date(tx.reviewedAt).toISOString().slice(0, 19) + 'Z' : '',
    // Monarch's export names a rule as the reviewer when no person reviewed the row.
    tx.reviewedAt ? (tx.reviewedByUser?.name || 'Transaction Rule') : '',
    String(!!tx.pending),
    tx.id,
  ].map(balanceHistoryCsvCell).join(','));
  return [FID_CSV_COLUMNS.join(','), ...lines].join('\r\n') + '\r\n';
}

// ─── Monarch calls ─────────────────────────────────────────────────────────────

async function fidRequireToken() {
  const csrfToken = await getCsrfToken();
  if (!csrfToken) throw new Error('NOT_SIGNED_IN');
  return csrfToken;
}

async function fidResolveAccount(csrfToken, settings) {
  const accounts = await monarchFetchAccounts(csrfToken);
  if (settings.accountId) {
    const saved = accounts.find(acc => acc.id === settings.accountId);
    if (!saved) throw new Error(`"${settings.accountName}" is no longer in Monarch. Choose the account again in Settings.`);
    return saved;
  }
  const named = accounts.filter(acc => normalizeText(acc.displayName) === settings.accountName);
  if (named.length !== 1) {
    throw new Error(`${named.length ? 'More than one' : 'No'} Monarch account is named "${settings.accountName}". Choose the account in Settings.`);
  }
  return named[0];
}

async function fidFetchTransactions(csrfToken, accountId, { start, end }) {
  const byId = new Map();
  let total = 0;
  for (let offset = 0; ; offset += FID_PAGE_SIZE) {
    const data = await monarchGraphQL(csrfToken, `
      query GetTransactionsForSignFix($filters: TransactionFilterInput, $limit: Int, $offset: Int) {
        allTransactions(filters: $filters) {
          totalCount
          results(limit: $limit, offset: $offset) { ${FID_TX_FIELDS} }
        }
      }
    `, { filters: { accounts: [accountId], startDate: start, endDate: end }, limit: FID_PAGE_SIZE, offset });

    const results = data?.allTransactions?.results;
    if (!Array.isArray(results)) throw new Error('Monarch returned transactions in an unexpected format.');
    total = Number(data.allTransactions.totalCount) || 0;
    results.forEach(tx => byId.set(tx.id, tx));
    if (results.length < FID_PAGE_SIZE) break;
  }
  // An incomplete list could wrongly read as "nothing to flip".
  if (byId.size < total) throw new Error(`Monarch returned ${byId.size} of ${total} transactions. Try again.`);
  return [...byId.values()].filter(tx =>
    tx.account?.id === accountId && tx.date >= start && tx.date <= end
  );
}

async function fidFetchTransaction(csrfToken, id) {
  const data = await monarchGraphQL(csrfToken, `
    query GetTransactionForSignFix($id: UUID!) {
      getTransaction(id: $id) { ${FID_TX_FIELDS} }
    }
  `, { id });
  return data?.getTransaction || null;
}

async function fidUpdateAmount(csrfToken, id, amount) {
  const data = await monarchGraphQL(csrfToken, `
    mutation Web_TransactionDrawerUpdateTransaction($input: UpdateTransactionMutationInput!) {
      updateTransaction(input: $input) {
        transaction { id amount }
        errors { message code fieldErrors { field messages } }
      }
    }
  `, { input: { id, amount } });
  const errors = data?.updateTransaction?.errors;
  const hasError = Array.isArray(errors) ? errors.length > 0 : !!errors;
  if (hasError) throw new Error(errorValueToMessage(errors) || 'Monarch refused the change');
}

// ─── State ─────────────────────────────────────────────────────────────────────
// Stored: settings, last-run summary, and batches. A batch is one click of Confirm
// or Undo and doubles as the log: when it ran, and each Id with old and new amount.
//   batch.state  running → done, or running → awaiting-import → done
//   row.status   todo → sent → applied, or skipped

let fidStore = { settings: { ...FID_DEFAULT_SETTINGS }, batches: [] };
const fidUi = { found: null, reminder: 0, busy: false, status: '', result: '', tone: '' };

async function fidLoad() {
  const saved = (await chrome.storage.local.get(FID_STORAGE_KEY))[FID_STORAGE_KEY] || {};
  fidStore = {
    ...saved,
    settings: { ...FID_DEFAULT_SETTINGS, ...saved.settings },
    batches: saved.batches || [],
  };
}

const fidSave = () => chrome.storage.local.set({ [FID_STORAGE_KEY]: fidStore });
const fidAppliedRows = batch => batch.rows.filter(row => row.status === 'applied');
const fidOpenBatch = () => fidStore.batches.find(batch => batch.state !== 'done') || null;

function fidUndoableBatch() {
  const last = fidStore.batches[fidStore.batches.length - 1];
  return last && last.kind === 'fix' && last.state === 'done' ? last : null;
}

function fidErrorText(err) {
  const text = String(err?.message || err);
  if (/NOT_SIGNED_IN|HTTP 40[13]|Authentication credentials/i.test(text)) {
    return 'Not signed in to Monarch. Open Monarch, log in, then try again.';
  }
  return text.slice(0, 300);
}

// ─── Find rows ─────────────────────────────────────────────────────────────────

async function fidFind() {
  const { settings } = fidStore;
  const csrfToken = await fidRequireToken();
  const account = await fidResolveAccount(csrfToken, settings);
  const range = fidDateRange(settings, fidStore.checkedThrough);
  const transactions = await fidFetchTransactions(csrfToken, account.id, range);
  if (transactions.length && !transactions.some(tx => tx.plaidName)) {
    throw new Error('Monarch did not return the original statements, so contributions cannot be recognized.');
  }
  const contributions = transactions.filter(tx => fidIsContribution(tx, settings.suffix)).length;
  const rows = transactions
    .filter(tx => fidMatches(tx, settings.suffix))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
    .map(tx => ({
      id: tx.id,
      date: tx.date,
      fund: fidFundName(tx.plaidName, settings.suffix),
      oldAmount: fidCents(tx.amount) / 100,
      newAmount: -fidCents(tx.amount) / 100,
    }));
  return { accountName: account.displayName, range, auto: settings.range === 'auto', checked: transactions.length, contributions, rows };
}

function fidRecordFind(found) {
  fidStore.lastRunAt = new Date().toISOString();
  fidStore.lastFind = {
    accountName: found.accountName,
    range: found.range,
    checked: found.checked,
    contributions: found.contributions,
    count: found.rows.length,
    total: fidSum(found.rows, 'oldAmount'),
  };
  // Only move "since the last run" forward once nothing is left behind it.
  if (found.auto && !found.rows.length) fidStore.checkedThrough = found.range.end;
}

// ─── Apply a batch ─────────────────────────────────────────────────────────────

async function fidWaitForAmount(csrfToken, id, cents) {
  for (const delayMs of [0, 600, 1500]) {
    if (delayMs) await waitMs(delayMs);
    const tx = await fidFetchTransaction(csrfToken, id);
    if (tx && fidCents(tx.amount) === cents) return true;
  }
  return false;
}

/** Row by row: re-read, change, verify. Switches to the CSV if Monarch refuses an amount. */
async function fidRunBatch(batch) {
  const csrfToken = await fidRequireToken();
  fidStore.batches.push(batch);
  await fidSave();

  for (const [index, row] of batch.rows.entries()) {
    fidUi.result = `Updating ${index + 1} of ${batch.rows.length}…`;
    fidRender();

    const current = await fidFetchTransaction(csrfToken, row.id);
    if (!current || fidCents(current.amount) !== fidCents(row.oldAmount)) {
      row.status = 'skipped';       // already changed, or gone
      await fidSave();
      continue;
    }

    row.status = 'sent';            // saved first, so a closed popup can be reconciled
    await fidSave();
    let refusal = null;
    try {
      await fidUpdateAmount(csrfToken, row.id, row.newAmount);
    } catch (err) {
      refusal = err;
    }

    // Trust the re-read, not the reply. If this read fails the batch stays "running"
    // and the tab offers to check it, so a dropped connection never counts as refusal.
    const target = fidCents(row.newAmount);
    const changed = refusal
      ? fidCents((await fidFetchTransaction(csrfToken, row.id))?.amount) === target
      : await fidWaitForAmount(csrfToken, row.id, target);
    if (!changed) {
      console.warn('Monarch did not change the amount; using the CSV import instead:', refusal?.message || 'no error returned');
      row.status = 'todo';
      await fidStartCsv(csrfToken, batch);
      return;
    }
    row.status = 'applied';
    await fidSave();
  }
  await fidFinishBatch(batch);
}

async function fidStartCsv(csrfToken, batch) {
  const entries = [];
  for (const row of batch.rows.filter(r => r.status === 'todo')) {
    const tx = await fidFetchTransaction(csrfToken, row.id);
    if (!tx || fidCents(tx.amount) !== fidCents(row.oldAmount)) {
      row.status = 'skipped';
      continue;
    }
    entries.push({ tx, amount: row.newAmount });
  }
  if (!entries.length) {
    await fidFinishBatch(batch);
    return;
  }
  batch.state = 'awaiting-import';
  batch.fileName = `Oracle_401k_sign_${batch.kind}_${localIsoDate()}.csv`;
  await fidSave();
  fidDownload(fidCsv(entries), batch.fileName);
  fidUi.result = '';
}

function fidDownload(csv, fileName) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: fileName });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Re-read every unsettled row of an imported or interrupted batch. */
async function fidReconcile(batch, { giveUp = false } = {}) {
  const csrfToken = await fidRequireToken();
  const imported = batch.state === 'awaiting-import';
  for (const row of batch.rows) {
    if (row.status !== 'sent' && !(imported && row.status === 'todo')) continue;
    const tx = await fidFetchTransaction(csrfToken, row.id);
    if (tx && fidCents(tx.amount) === fidCents(row.newAmount)) row.status = 'applied';
  }
  const left = batch.rows.filter(row => row.status === 'todo' || row.status === 'sent');
  if (left.length && imported && !giveUp) {
    await fidSave();
    throw new Error(`${left.length} of ${fidPlural(batch.rows.length, 'row')} not updated in Monarch yet. Finish the import, then verify again.`);
  }
  left.forEach(row => { row.status = 'skipped'; });
  await fidFinishBatch(batch);
}

async function fidFinishBatch(batch) {
  const applied = fidAppliedRows(batch);
  const skipped = batch.rows.length - applied.length;
  batch.state = 'done';

  if (!applied.length) {
    fidStore.batches = fidStore.batches.filter(b => b !== batch);
  } else if (batch.kind === 'undo') {
    // The rows are negative again, so the next search has to reach back to them.
    fidStore.checkedThrough = applied.map(row => row.date).sort()[0];
  } else if (batch.auto && !skipped) {
    fidStore.checkedThrough = batch.rangeEnd;
  }
  await fidSave();

  const verb = batch.kind === 'undo' ? 'Undid' : 'Fixed';
  fidUi.found = null;
  fidUi.reminder = batch.kind === 'undo' ? applied.length : 0;
  fidUi.status = '';
  fidUi.result = applied.length
    ? `✅ ${verb} ${fidPlural(applied.length, 'row')}, ${fidMoney(Math.abs(fidSum(applied, 'newAmount')))} total. Verified in Monarch.`
    : 'No amounts were changed.';
  if (skipped) fidUi.result += ` ${skipped} skipped. Run Find rows to check again.`;
  fidUi.tone = applied.length ? 'ok' : '';
}

function fidNewBatch(kind, rows, extra = {}) {
  return {
    kind,
    ranAt: new Date().toISOString(),
    state: 'running',
    rows: rows.map(({ id, date, fund, oldAmount, newAmount }) => ({ id, date, fund, oldAmount, newAmount, status: 'todo' })),
    ...extra,
  };
}

// ─── Actions ───────────────────────────────────────────────────────────────────

/** Run one action at a time and show its error in the given line. */
async function fidAction(errorSlot, action) {
  if (fidUi.busy) return;
  Object.assign(fidUi, { busy: true, status: '', result: '', tone: '' });
  fidRender();
  try {
    await action();
  } catch (err) {
    console.warn('Fidelity sign fix:', err);
    Object.assign(fidUi, { status: '', result: '', [errorSlot]: `❌ ${fidErrorText(err)}`, tone: 'error' });
  }
  fidUi.busy = false;
  fidRender();
}

document.getElementById('fid-find').addEventListener('click', () => fidAction('status', async () => {
  fidUi.found = null;
  fidUi.status = 'Looking in Monarch…';
  fidRender();
  const found = await fidFind();
  fidRecordFind(found);
  await fidSave();
  fidUi.found = found.rows.length ? found : null;
  fidUi.reminder = 0;
  fidUi.status = found.rows.length ? '' : 'Nothing to flip.';
}));

document.getElementById('fid-confirm').addEventListener('click', () => fidAction('result', async () => {
  const found = fidUi.found;
  if (!found) return;
  await fidRunBatch(fidNewBatch('fix', found.rows, { auto: found.auto, rangeEnd: found.range.end }));
}));

document.getElementById('fid-undo').addEventListener('click', () => {
  const last = fidUndoableBatch();
  if (!last) return;
  const rows = fidAppliedRows(last);
  if (!confirm(`Undo the last fix?\n\nThis puts ${fidPlural(rows.length, 'row')} back to negative amounts in Monarch.`)) return;
  fidAction('result', async () => {
    fidUi.found = null;
    await fidRunBatch(fidNewBatch('undo', rows.map(row => ({
      ...row, oldAmount: row.newAmount, newAmount: row.oldAmount,
    }))));
  });
});

document.getElementById('fid-verify').addEventListener('click', () => fidAction('result', async () => {
  fidUi.result = 'Checking Monarch…';
  fidRender();
  await fidReconcile(fidOpenBatch());
}));

document.getElementById('fid-download').addEventListener('click', () => fidAction('result', async () => {
  await fidStartCsv(await fidRequireToken(), fidOpenBatch());
}));

document.getElementById('fid-cancel').addEventListener('click', () => {
  if (!confirm('Stop waiting for this import?\n\nMonarch is checked first, so any rows you already imported stay in the log.')) return;
  fidAction('result', () => fidReconcile(fidOpenBatch(), { giveUp: true }));
});

// ─── Rendering ─────────────────────────────────────────────────────────────────

function fidRender() {
  const { lastFind, lastRunAt } = fidStore;
  const { found, busy, tone } = fidUi;
  const byId = id => document.getElementById(id);
  const show = (id, visible) => { byId(id).style.display = visible ? '' : 'none'; };
  const batch = fidOpenBatch();
  const importing = batch?.state === 'awaiting-import';
  const interrupted = batch?.state === 'running' && !busy;

  // ── Summary card ───────────────────────────────────────────────────────────
  byId('fid-asof').textContent = formatWebsiteSyncAt(lastRunAt).replace('Last synced', 'Last run');
  byId('fid-summary').innerHTML = lastFind
    ? `<b>${escapeHtml(lastFind.accountName)}</b><br>
       Negative contributions found: <strong>${lastFind.count}</strong>${lastFind.count ? ` &nbsp;&middot;&nbsp; ${fidMoney(lastFind.total)}` : ''}
       <div style="color:#84827f;font-size:11px;">${lastFind.checked} checked, ${fidPlural(lastFind.contributions, 'contribution')}, ${fidShortDate(lastFind.range.start)} to ${fidShortDate(lastFind.range.end)}</div>`
    : '<span class="no-data">Not run yet. Click Find rows to look for negative contributions.</span>';

  // ── Preview ────────────────────────────────────────────────────────────────
  show('fid-preview', !!found);
  if (found) {
    byId('fid-preview-total').textContent =
      `${fidMoney(fidSum(found.rows, 'oldAmount'))} → ${fidMoney(fidSum(found.rows, 'newAmount'))}`;
    byId('fid-preview-count').textContent = `${fidPlural(found.rows.length, 'row')} to flip`;
    byId('fid-preview-rows').innerHTML = found.rows.map(row => `
      <tr>
        <td title="${escapeHtml(row.date)}">${escapeHtml(fidShortDate(row.date))}</td>
        <td title="${escapeHtml(row.fund)}">${escapeHtml(row.fund)}</td>
        <td class="fid-num">${row.oldAmount.toFixed(2)}</td>
        <td class="fid-num fid-new">${row.newAmount.toFixed(2)}</td>
        <td class="fid-num" title="${escapeHtml(row.id)}">…${escapeHtml(row.id.slice(-5))}</td>
      </tr>
    `).join('');
  }

  // ── Import steps ───────────────────────────────────────────────────────────
  show('fid-import', importing);
  if (importing) byId('fid-import-file').textContent = batch.fileName;

  // ── Buttons and messages ───────────────────────────────────────────────────
  const undoable = fidUndoableBatch();
  byId('fid-find').disabled = busy || !!batch;
  show('fid-confirm', !importing && !interrupted);
  byId('fid-confirm').disabled = busy || !found;
  byId('fid-confirm').textContent = found ? `✓ Confirm fix (${fidPlural(found.rows.length, 'row')})` : '✓ Confirm fix';
  show('fid-verify', importing || interrupted);
  byId('fid-verify').disabled = busy;
  byId('fid-verify').textContent = importing ? '✓ Verify import' : '✓ Check interrupted run';
  byId('fid-download').disabled = busy;
  byId('fid-cancel').disabled = busy;
  byId('fid-undo').disabled = busy || !!batch || !undoable;
  byId('fid-undo').textContent = undoable
    ? `↩ Undo last fix (${fidPlural(fidAppliedRows(undoable).length, 'row')}, ${fidShortDate(localIsoDate(new Date(undoable.ranAt)))})`
    : '↩ Undo last fix';

  const colors = { ok: '#30a46c', error: '#e5484d' };
  byId('fid-status').textContent = fidUi.status;
  byId('fid-status').style.color = colors[tone] || '#84827f';
  byId('fid-result').textContent = fidUi.result
    || (interrupted ? 'The last run stopped before it finished.' : '');
  byId('fid-result').style.color = colors[tone] || '#84827f';

  // ── Tab dot and reminder count ─────────────────────────────────────────────
  const waiting = found?.rows.length || fidUi.reminder || 0;
  const dot = byId('dot-fid');
  const [color, title] = waiting || batch
    ? ['#ff692d', batch ? 'A fix is waiting to be finished' : 'Negative contributions found']
    : lastFind ? ['#30a46c', 'No negative contributions waiting'] : ['#bebbb8', 'Not run yet'];
  dot.style.background = color;
  dot.title = title;
  byId('fid-tab-count').textContent = waiting || '';
  show('fid-tab-count', !!waiting);
  show('fid-reminder', !!fidUi.reminder && !found && !batch && !busy);
  byId('fid-reminder').textContent = `${fidPlural(fidUi.reminder || 0, 'negative contribution')} waiting. Click Find rows to review.`;
}

// ─── Settings ──────────────────────────────────────────────────────────────────

async function fidRenderSettings() {
  const { settings } = fidStore;
  const { monarchAccounts = [] } = await chrome.storage.local.get('monarchAccounts');
  const select = document.getElementById('fid-set-account');
  select.innerHTML = '';
  const add = (value, text) => select.appendChild(Object.assign(document.createElement('option'), { value, textContent: text }));
  add('', `${FID_DEFAULT_SETTINGS.accountName} (default)`);
  monarchAccounts.forEach(acc => add(acc.id, acc.displayName || acc.id));
  if (settings.accountId && !monarchAccounts.some(acc => acc.id === settings.accountId)) {
    add(settings.accountId, settings.accountName);
  }
  select.value = settings.accountId;
  document.getElementById('fid-set-suffix').value = settings.suffix;
  document.getElementById('fid-set-range').value = settings.range;
  document.getElementById('fid-set-from').value = settings.from;
  document.getElementById('fid-set-to').value = settings.to;
  fidToggleCustomDates();
}

function fidToggleCustomDates() {
  const custom = document.getElementById('fid-set-range').value === 'custom';
  document.getElementById('fid-custom-dates').style.display = custom ? '' : 'none';
}

document.getElementById('settings-toggle').addEventListener('click', fidRenderSettings);
document.getElementById('fid-set-range').addEventListener('change', fidToggleCustomDates);

document.getElementById('fid-save-settings').addEventListener('click', async () => {
  const value = id => document.getElementById(id).value;
  const statusEl = document.getElementById('fid-settings-status');
  const fail = text => { statusEl.textContent = text; statusEl.style.color = '#b36b00'; };

  const select = document.getElementById('fid-set-account');
  const next = {
    accountId: select.value,
    accountName: select.value ? select.selectedOptions[0].textContent : FID_DEFAULT_SETTINGS.accountName,
    suffix: value('fid-set-suffix').trimEnd(),
    range: value('fid-set-range'),
    from: value('fid-set-from'),
    to: value('fid-set-to'),
  };
  if (fidUi.busy) return fail('Wait for the current run to finish.');
  if (!next.suffix.trim()) return fail('Enter the text the statement must end with.');
  if (next.range === 'custom' && !(next.from && next.to && next.from <= next.to)) {
    return fail('Choose a start date and an end date after it.');
  }

  const previous = fidStore.settings;
  if (next.accountId !== previous.accountId || next.suffix !== previous.suffix) fidStore.checkedThrough = null;
  fidStore.settings = next;
  await fidSave();
  Object.assign(fidUi, { found: null, reminder: 0, status: '', result: '', tone: '' });
  fidRender();
  statusEl.textContent = 'Fidelity settings saved';
  statusEl.style.color = 'green';
});

// ─── Startup ───────────────────────────────────────────────────────────────────

/** Read-only look when the popup opens, so new rows show up as a reminder on the tab. */
async function fidRemind() {
  if (fidOpenBatch() || fidUi.busy) return;
  try {
    const found = await fidFind();
    if (fidUi.busy || fidUi.found || fidOpenBatch()) return;   // the user got there first
    fidUi.reminder = found.rows.length;
    fidRender();
  } catch (err) {
    console.log('Fidelity reminder check skipped:', fidErrorText(err));
  }
}

fidLoad().then(() => {
  fidRender();
  return fidRemind();
});
