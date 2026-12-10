const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;
const APPS_SCRIPT_SECRET = process.env.APPS_SCRIPT_SECRET;

const DEVIS_SHEET = 'Devis UV';
const PL_SHEET = 'Profits & Pertes';
const PL_FIRST_ROW = 5;
// P&L column E: "Oui" = paid, "Non" = still owed (credit), blank = not tracked (counted as paid).
const paidCell = (paid) => (paid ? 'Oui' : 'Non');
const isUnpaid = (v) => /^non$/i.test(String(v || '').trim());
const parseNum = (v) => parseFloat((v || '').toString().replace(/\s/g, '').replace(',', '.')) || 0;

// Price table on the Devis UV tab: code (M), description (N), DA/m² (O), from row 5 down to the first blank code.
const TARIFF_FIRST_ROW = 5;
const DEVIS_FIRST_ROW = 4;

const TYPE_ALIASES = {
  'w':    'W',
  'wv':   'W-V',
  'wcv':  'W-C-V',
  'eco':  'ecosolvent simple',
  'ecod': 'ecosolvent + decoupe',
};

async function callScript(action, params) {
  if (!APPS_SCRIPT_URL) throw new Error('APPS_SCRIPT_URL not configured');
  // Apps Script runs doPost on the POST, then 302-redirects to the result, which must be fetched with GET (fetch's default).
  // Connections to Google occasionally drop (e.g. TLS reset), so network failures are retried.
  // Safe for writes too: every update targets a fixed range, so sending it twice writes the same cells.
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: APPS_SCRIPT_SECRET, action, ...params }),
      });
      break;
    } catch (err) {
      if (attempt >= 3) throw new Error(`Apps Script injoignable: ${err.cause?.message || err.message}`);
      console.warn(`Apps Script attempt ${attempt} failed: ${err.cause?.message || err.message}`);
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Apps Script HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  if (data.error) throw new Error(data.error);
  return data;
}

async function getTariffs() {
  const range = `M${TARIFF_FIRST_ROW}:O${TARIFF_FIRST_ROW + 19}`;
  const rows = (await callScript('get', { sheet: DEVIS_SHEET, range })).values || [];
  const tariffs = [];
  for (const [i, r] of rows.entries()) {
    const code = String(r[0] || '').trim();
    if (!code) break;
    tariffs.push({ row: TARIFF_FIRST_ROW + i, code, label: String(r[1] || '').trim(), rate: parseNum(r[2]) });
  }
  return tariffs;
}

// Existing quotes look their price up from the table, so they are pinned at today's price before the table changes.
async function setTariffs(updates) {
  const tariffs = await getTariffs();
  const changed = tariffs.filter((t) => Object.hasOwn(updates, t.code) && updates[t.code] !== t.rate);
  if (!changed.length) return { changed: 0, pinned: 0 };

  const codes = new Set(changed.map((t) => t.code.toLowerCase()));
  const quotes = (await callScript('get', { sheet: DEVIS_SHEET, range: `A${DEVIS_FIRST_ROW}:I` })).values || [];
  const pins = [];
  quotes.forEach((r, i) => {
    const isQuote = String(r[0] || '').trim() && codes.has(String(r[4] || '').trim().toLowerCase());
    if (isQuote && String(r[8] || '').trim() !== '') pins.push({ row: DEVIS_FIRST_ROW + i, rate: parseNum(r[8]) });
  });
  await Promise.all(pins.map((p) => callScript('update', { sheet: DEVIS_SHEET, range: `I${p.row}:I${p.row}`, values: [[p.rate]] })));

  const first = tariffs[0].row;
  const last = tariffs[tariffs.length - 1].row;
  await callScript('update', {
    sheet: DEVIS_SHEET,
    range: `O${first}:O${last}`,
    values: tariffs.map((t) => [Object.hasOwn(updates, t.code) ? updates[t.code] : t.rate]),
  });
  return { changed: changed.length, pinned: pins.length };
}

// ─── Matériaux (plaques) ─────────────────────────────────
const MAT_SHEET = 'Matériaux';
const MAT_FIRST_ROW = 4;
const MAT_LAST_ROW = 60;

// Column E is the sheet's own price-per-m² formula, F an optional laser cutting price for this material.
const matM2Formula = (r) => `=IF(OR(B${r}="",C${r}="",D${r}=""),"",ROUND(D${r}/(B${r}*C${r}/10000),2))`;

async function getMaterials() {
  let rows;
  try {
    rows = (await callScript('get', { sheet: MAT_SHEET, range: `A${MAT_FIRST_ROW}:F${MAT_LAST_ROW}` })).values || [];
  } catch (err) {
    if (/sheet not found/i.test(err.message)) return [];
    throw err;
  }
  return rows
    .map((r, i) => ({
      row: MAT_FIRST_ROW + i,
      name: String(r[0] || '').trim(),
      width: parseNum(r[1]),
      height: parseNum(r[2]),
      price: parseNum(r[3]),
      cutRate: parseNum(r[5]),
    }))
    .filter((m) => m.name);
}

async function saveMaterial({ row, name, width, height, price, cutRate = null }) {
  let target = Number(row) || 0;
  if (!target) {
    const names = (await callScript('get', { sheet: MAT_SHEET, range: `A${MAT_FIRST_ROW}:A${MAT_LAST_ROW}` })).values || [];
    const free = names.findIndex((r) => !String(r[0] || '').trim());
    target = MAT_FIRST_ROW + (free === -1 ? names.length : free);
  }
  if (!Number.isInteger(target) || target < MAT_FIRST_ROW || target > MAT_LAST_ROW) return null;
  await callScript('update', {
    sheet: MAT_SHEET,
    range: `A${target}:F${target}`,
    values: [[name, width, height, price, matM2Formula(target), cutRate ?? '']],
  });
  return { row: target, name, width, height, price, cutRate };
}

async function deleteMaterial(row) {
  const r = Number(row);
  if (!Number.isInteger(r) || r < MAT_FIRST_ROW || r > MAT_LAST_ROW) return null;
  await callScript('update', { sheet: MAT_SHEET, range: `A${r}:F${r}`, values: [['', '', '', '', matM2Formula(r), '']] });
  return { row: r };
}

// ─── Découpe laser ───────────────────────────────────────────────
// Rates live on the "Laser" tab (label, value, unit, key); each saved job copies the rates it used
// onto its "Devis Laser" row, where the price per piece and the total are formulas over them.
const LASER_SHEET = 'Laser';
const LASER_QUOTES_SHEET = 'Devis Laser';
const LASER_FIRST_ROW = 4;
const LASER_DEFAULTS = [
  { key: 'cut_rate', label: 'Prix de découpe', unit: 'DA / mètre de coupe', value: 60 },
  { key: 'engrave_rate', label: 'Prix de gravure', unit: 'DA / cm² gravé', value: 2 },
  { key: 'pierce_rate', label: 'Prix par perçage', unit: 'DA / perçage', value: 5 },
  { key: 'setup_fee', label: 'Frais de lancement', unit: 'DA / commande', value: 500 },
  { key: 'min_job', label: 'Prix minimum', unit: 'DA / commande', value: 1000 },
  { key: 'spacing_mm', label: 'Espacement entre pièces', unit: 'mm', value: 2 },
  { key: 'material_markup', label: 'Majoration matériau', unit: '%', value: 0 },
];

async function getLaserSettings() {
  let rows = [];
  try {
    rows = (await callScript('get', { sheet: LASER_SHEET, range: `A${LASER_FIRST_ROW}:D30` })).values || [];
  } catch (err) {
    if (!/sheet not found/i.test(err.message)) throw err;
  }
  const found = new Map();
  rows.forEach((r, i) => {
    const key = String(r[3] || '').trim();
    if (key) found.set(key, { row: LASER_FIRST_ROW + i, label: String(r[0] || '').trim(), unit: String(r[2] || '').trim(), value: parseNum(r[1]) });
  });
  const items = LASER_DEFAULTS.map((d) => ({ ...d, row: null, ...(found.get(d.key) || {}) }));
  return { items, values: Object.fromEntries(items.map((i) => [i.key, i.value])) };
}

async function setLaserSettings(updates) {
  const { items } = await getLaserSettings();
  const changed = items.filter((i) => Object.hasOwn(updates, i.key) && updates[i.key] !== i.value);
  if (changed.some((i) => !i.row)) throw new Error(`Onglet « ${LASER_SHEET} » introuvable ou incomplet dans le Google Sheet`);
  await Promise.all(changed.map((i) => callScript('update', { sheet: LASER_SHEET, range: `B${i.row}:B${i.row}`, values: [[updates[i.key]]] })));
  return { changed: changed.length };
}

const round2 = (n) => Math.round(n * 100) / 100;

// Pieces per plaque, best of both orientations, keeping a gap between pieces.
function laserFit(m, w, h, gapCm) {
  const one = (a, b) => Math.floor((m.width + gapCm) / (a + gapCm)) * Math.floor((m.height + gapCm) / (b + gapCm));
  return Math.max(one(w, h), one(h, w));
}

// Same arithmetic as the "Devis Laser" row formulas (and as the Mini App preview).
function laserPrice(job, s, material) {
  const markup = 1 + (s.material_markup || 0) / 100;
  let fit = null;
  let sheetsNeeded = 0;
  let materialPer = 0;
  if (material) {
    fit = laserFit(material, job.width, job.height, (s.spacing_mm || 0) / 10);
    if (!fit) return { error: `La pièce est plus grande que la plaque (${material.width} × ${material.height} cm)` };
    materialPer = round2((material.price / fit) * markup);
    sheetsNeeded = Math.ceil(job.qty / fit);
  } else if (job.materialCost > 0) {
    materialPer = round2(job.materialCost * markup);
  }
  const cutRate = material && material.cutRate > 0 ? material.cutRate : s.cut_rate;
  const cutPer = (job.cutCm / 100) * cutRate;
  const engravePer = job.engraveCm2 * s.engrave_rate;
  const piercePer = job.pierces * s.pierce_rate;
  const perPiece = materialPer + cutPer + engravePer + piercePer;
  const subtotal = perPiece * job.qty + s.setup_fee;
  const total = Math.max(subtotal, s.min_job);
  return {
    fit, sheetsNeeded, cutRate,
    materialPer, cutPer: round2(cutPer), engravePer: round2(engravePer), piercePer: round2(piercePer),
    perPiece: round2(perPiece), setup: s.setup_fee, subtotal: round2(subtotal), total: round2(total),
    minApplied: subtotal < s.min_job,
  };
}

// target = { quoteRow, plRow } rewrites an existing quote and its order line instead of adding new ones.
async function addLaserQuote(client, job, settings, material, materialName, price, paid = false, finalPrice = null, target = null) {
  let row;
  try {
    row = target ? target.quoteRow : await nextRow(LASER_QUOTES_SHEET, 'A');
  } catch (err) {
    if (/sheet not found/i.test(err.message)) throw new Error(`Onglet « ${LASER_QUOTES_SHEET} » introuvable dans le Google Sheet`);
    throw err;
  }
  const s = settings;
  await callScript('update', {
    sheet: LASER_QUOTES_SHEET,
    range: `A${row}:P${row}`,
    values: [[
      client, job.width, job.height, job.qty, materialName,
      price.materialPer, job.cutCm, price.cutRate, job.engraveCm2, s.engrave_rate, job.pierces, s.pierce_rate,
      s.setup_fee, s.min_job,
      `=F${row}+G${row}/100*H${row}+I${row}*J${row}+K${row}*L${row}`,
      `=MAX(O${row}*D${row}+M${row},N${row})`,
    ]],
  });

  const plRow = target ? target.plRow : await nextRow(PL_SHEET, 'A');
  await callScript('update', {
    sheet: PL_SHEET,
    range: `A${plRow}:E${plRow}`,
    values: [[client, `='${LASER_QUOTES_SHEET}'!P${row}`, finalPrice ?? '', `=IF(C${plRow}="",B${plRow},C${plRow})`, paidCell(paid)]],
  });
  return { client, ...price, finalPrice, laserRow: row };
}

function resolvePrintType(input, tariffs) {
  const lower = String(input || '').toLowerCase().trim();
  const code = (TYPE_ALIASES[lower] || lower).toLowerCase();
  return tariffs.find((t) => t.code.toLowerCase() === code) || null;
}

function fmtDA(n) {
  return Number(n).toLocaleString('fr-DZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' DA';
}

function paymentMessage(client, amount, reference) {
  const date = new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
  const line = '━'.repeat(22);
  return (
    `${line}\n  CONFIRMATION DE PAIEMENT\n${line}\n\n` +
    `Destinataire : ${client}\n` +
    `Montant : ${fmtDA(amount)}\n` +
    `Ref : ${reference}\n` +
    `Date : ${date}\n\n` +
    `Merci de confirmer la reception.\n${line}`
  );
}

async function nextRow(sheet, col) {
  const res = await callScript('get', { sheet, range: `${col}1:${col}` });
  return (res.values || []).length + 1;
}

// ─── Devis UV ────────────────────────────────────────────

async function addQuote(client, widthCm, heightCm, qty, printTariff, isComplete, materialCost, paid = false, finalPrice = null, target = null) {
  const printType = printTariff.code;
  const tariff = printTariff.rate;
  const surface = (widthCm * heightCm) / 10000;
  const articlePrice = isComplete
    ? materialCost + surface * tariff
    : surface * tariff;
  const total = articlePrice * qty;

  const row = target ? target.quoteRow : await nextRow(DEVIS_SHEET, 'A');

  await callScript('update', {
    sheet: DEVIS_SHEET,
    range: `A${row}:K${row}`,
    values: [[
      client,
      widthCm,
      heightCm,
      qty,
      printType,
      isComplete ? 'Oui' : 'Non',
      isComplete ? materialCost : '',
      surface,
      tariff,
      Math.round(articlePrice * 100) / 100,
      Math.round(total * 100) / 100,
    ]],
  });

  const plRow = target ? target.plRow : await nextRow(PL_SHEET, 'A');
  await callScript('update', {
    sheet: PL_SHEET,
    range: `A${plRow}:E${plRow}`,
    values: [[
      client,
      `='Devis UV'!K${row}`,
      finalPrice ?? '',
      `=IF(C${plRow}="",B${plRow},C${plRow})`,
      paidCell(paid),
    ]],
  });

  return { client, widthCm, heightCm, qty, printType, surface, tariff, articlePrice, total, finalPrice, devisRow: row };
}

async function getQuotes(limit) {
  const res = await callScript('get', { sheet: DEVIS_SHEET, range: 'A4:K' });
  const rows = (res.values || [])
    .filter(r => r[0] && r[0].trim())
    .map(r => ({
      client: r[0] || '',
      width: r[1] || '',
      height: r[2] || '',
      qty: r[3] || '',
      type: r[4] || '',
      total: r[10] || '',
    }));
  return rows.slice(-(limit || 10)).reverse();
}

// ─── Profits & Pertes ────────────────────────────────────

async function addProfit(client, amount, paid = true) {
  const row = await nextRow(PL_SHEET, 'A');
  await callScript('update', {
    sheet: PL_SHEET,
    range: `A${row}:E${row}`,
    values: [[client, amount, '', amount, paidCell(paid)]],
  });
  return { client, amount, row };
}

async function setPaid(rows, paid) {
  const targets = new Set(rows.map(Number).filter((r) => Number.isInteger(r) && r >= PL_FIRST_ROW && r < 100000));
  if (!targets.size) return { updated: 0 };
  const last = Math.max(...targets);
  const range = `E${PL_FIRST_ROW}:E${last}`;
  const current = (await callScript('get', { sheet: PL_SHEET, range })).values || [];
  const values = [];
  for (let r = PL_FIRST_ROW; r <= last; r++) {
    const existing = current[r - PL_FIRST_ROW] ? current[r - PL_FIRST_ROW][0] : '';
    values.push([targets.has(r) ? paidCell(paid) : existing]);
  }
  await callScript('update', { sheet: PL_SHEET, range, values });
  return { updated: targets.size };
}

// Writes the agreed amount into "Ajusté" (C) for one P&L row; null clears it so the devis price applies again.
async function setOrderAmount(row, amount) {
  const r = Number(row);
  if (!Number.isInteger(r) || r < PL_FIRST_ROW) return null;
  const current = (await callScript('get', { sheet: PL_SHEET, range: `A${r}:A${r}` })).values || [];
  if (!current[0] || !String(current[0][0] || '').trim()) return null;
  await callScript('update', {
    sheet: PL_SHEET,
    range: `C${r}:D${r}`,
    values: [[amount ?? '', `=IF(C${r}="",B${r},C${r})`]],
  });
  return { row: r, client: current[0][0], amount };
}

// Rows are cleared, never removed, so the row numbers the app holds stay valid.
const validRow = (row) => {
  const r = Number(row);
  return Number.isInteger(r) && r >= PL_FIRST_ROW && r < 100000 ? r : null;
};

// Orders and profits: column A holds the label shown in the app.
async function renameOrder(row, label) {
  const r = validRow(row);
  if (!r) return null;
  const current = (await callScript('get', { sheet: PL_SHEET, range: `A${r}:A${r}` })).values || [];
  if (!current[0] || !String(current[0][0] || '').trim()) return null;
  await callScript('update', { sheet: PL_SHEET, range: `A${r}:A${r}`, values: [[label]] });
  // Keep the order name in the Versements tab in step (it is only there for reading the sheet).
  const payments = (await readPayments()).filter((p) => p.plRow === r);
  await Promise.all(payments.map((p) => callScript('update', { sheet: PAY_SHEET, range: `B${p.row}:B${p.row}`, values: [[label]] })));
  return { row: r, client: label };
}

// Clears the order's line in Profits & Pertes and, when it came from a quote, that quote's row too.
async function deleteOrder(row) {
  const r = validRow(row);
  if (!r) return null;
  const { profitRows } = await getPLDetails(true);
  const order = profitRows.find((o) => o.row === r);
  if (!order) return null;
  if (order.quote) {
    const uv = order.quote.sheet === 'uv';
    await callScript('update', {
      sheet: uv ? DEVIS_SHEET : LASER_QUOTES_SHEET,
      range: uv ? `A${order.quote.row}:K${order.quote.row}` : `A${order.quote.row}:P${order.quote.row}`,
      values: [Array(uv ? 11 : 16).fill('')],
    });
  }
  await callScript('update', { sheet: PL_SHEET, range: `A${r}:E${r}`, values: [['', '', '', '', '']] });
  // Its payments go too, so a later order written on this cleared row does not inherit them.
  await clearPayments(r, await readPayments());
  return { row: r, client: order.client, quote: order.quote ? order.quote.sheet : null };
}

async function expenseExists(r) {
  const cur = (await callScript('get', { sheet: PL_SHEET, range: `F${r}:G${r}` })).values || [];
  return Boolean(cur[0] && (String(cur[0][0] || '').trim() || String(cur[0][1] || '').trim()));
}

async function updateLoss(row, description, amount) {
  const r = validRow(row);
  if (!r || !(await expenseExists(r))) return null;
  await callScript('update', { sheet: PL_SHEET, range: `F${r}:G${r}`, values: [[description, amount]] });
  return { row: r, description, amount };
}

async function deleteLoss(row) {
  const r = validRow(row);
  if (!r || !(await expenseExists(r))) return null;
  await callScript('update', { sheet: PL_SHEET, range: `F${r}:G${r}`, values: [['', '']] });
  return { row: r };
}

async function addLoss(description, amount) {
  const res = await callScript('get', { sheet: PL_SHEET, range: 'G5:G' });
  const vals = res.values || [];
  let offset = vals.length;
  for (let i = 0; i < vals.length; i++) {
    if (!vals[i] || !vals[i][0] || !vals[i][0].trim()) {
      offset = i;
      break;
    }
  }
  const row = 5 + offset;

  await callScript('update', {
    sheet: PL_SHEET,
    range: `F${row}:G${row}`,
    values: [[description, amount]],
  });
  return { description, amount, row };
}

async function adjustPayment(clientSearch, amount) {
  const res = await callScript('get', { sheet: PL_SHEET, range: 'A5:D' });
  const rows = res.values || [];
  const search = clientSearch.toLowerCase().trim();
  let matchIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if ((rows[i][0] || '').toLowerCase().trim().includes(search)) {
      matchIdx = i;
      break;
    }
  }
  if (matchIdx === -1) return null;

  const sheetRow = 5 + matchIdx;
  await callScript('update', {
    sheet: PL_SHEET,
    range: `C${sheetRow}:D${sheetRow}`,
    values: [[amount, amount]],
  });

  return { client: rows[matchIdx][0], originalAmount: rows[matchIdx][1], adjusted: amount, row: sheetRow };
}

// ─── Versements (paiements partiels) ─────────────────────
// Tab "Versements": one row per payment received on an order, from row 4:
// A date (text), B order label (for reading the sheet), C its row in Profits & Pertes, D amount.
// What a client still owes on an unpaid order ("reste") is its profit (D) minus everything paid on that row.
const PAY_SHEET = 'Versements';
const PAY_FIRST_ROW = 4;

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function todayText() {
  return new Date().toLocaleDateString('fr-FR', { timeZone: 'Africa/Algiers', day: '2-digit', month: '2-digit', year: 'numeric' });
}

async function readPayments() {
  const rows = await getOrEmpty(PAY_SHEET, `A${PAY_FIRST_ROW}:D`);
  return rows
    .map((r, i) => ({
      row: PAY_FIRST_ROW + i,
      date: String(r[0] || '').trim(),
      label: String(r[1] || '').trim(),
      plRow: validRow(r[2]),
      amount: parseNum(r[3]),
    }))
    .filter((p) => p.plRow && p.amount > 0);
}

// Total paid per P&L row.
function paidByRow(payments) {
  const map = new Map();
  for (const p of payments) map.set(p.plRow, round2((map.get(p.plRow) || 0) + p.amount));
  return map;
}

// What is still owed on an order: nothing once it is marked paid, otherwise its amount minus the payments.
const resteOf = (total, versed, unpaid) => (unpaid ? round2(Math.max(0, total - versed)) : 0);

async function orderLine(r) {
  const line = ((await callScript('get', { sheet: PL_SHEET, range: `A${r}:E${r}` })).values || [])[0] || [];
  const label = String(line[0] || '').trim();
  return label ? { label, total: parseNum(line[3]), unpaid: isUnpaid(line[4]) } : null;
}

// Payments decide the "Payé" cell: Oui once they cover the order, Non while something is left.
async function settle(r, total) {
  const versed = paidByRow(await readPayments()).get(r) || 0;
  const paid = total > 0 && versed >= total - 0.005;
  await callScript('update', { sheet: PL_SHEET, range: `E${r}:E${r}`, values: [[paidCell(paid)]] });
  return { row: r, total: round2(total), versed, reste: resteOf(total, versed, !paid), paid };
}

async function addPayment(plRow, amount) {
  const r = validRow(plRow);
  const order = r && (await orderLine(r));
  if (!order) return null;
  if (!order.unpaid) throw badRequest('Cette commande est déjà marquée payée');
  const versed = paidByRow(await readPayments()).get(r) || 0;
  const left = round2(Math.max(0, order.total - versed));
  if (amount > left + 0.005) {
    throw badRequest(left > 0 ? `Le versement dépasse le reste à payer (${fmtDA(left)})` : 'Cette commande est déjà entièrement versée');
  }
  let row;
  try {
    row = Math.max(PAY_FIRST_ROW, await nextRow(PAY_SHEET, 'A'));
  } catch (err) {
    if (/sheet not found/i.test(err.message)) throw badRequest('Onglet « Versements » introuvable dans le Google Sheet');
    throw err;
  }
  // The apostrophe keeps the date as text, so it reads back exactly as written.
  await callScript('update', { sheet: PAY_SHEET, range: `A${row}:D${row}`, values: [[`'${todayText()}`, order.label, r, amount]] });
  return { ...(await settle(r, order.total)), client: order.label, amount, paymentRow: row };
}

async function deletePayment(row) {
  const pr = Number(row);
  const payment = (await readPayments()).find((p) => p.row === pr);
  if (!payment) return null;
  await callScript('update', { sheet: PAY_SHEET, range: `A${pr}:D${pr}`, values: [['', '', '', '']] });
  const order = await orderLine(payment.plRow);
  if (!order) return { row: pr, amount: payment.amount };
  return { ...(await settle(payment.plRow, order.total)), client: order.label, amount: payment.amount, paymentRow: pr };
}

async function clearPayments(plRow, payments) {
  await Promise.all(payments.filter((p) => p.plRow === plRow).map((p) =>
    callScript('update', { sheet: PAY_SHEET, range: `A${p.row}:D${p.row}`, values: [['', '', '', '']] })));
}

async function getBalance() {
  const [profitRes, lossRes, payments, personal] = await Promise.all([
    callScript('get', { sheet: PL_SHEET, range: 'B5:E' }),
    callScript('get', { sheet: PL_SHEET, range: 'G5:G' }),
    readPayments(),
    readPersonal(),
  ]);

  const paid = paidByRow(payments);
  const profitRows = profitRes.values || [];
  const profits = profitRows.reduce((sum, r) => sum + parseNum(r[2]), 0);
  // Total of the "Prix devis" column: the sheet's "Écart vs devis" is Total profits minus this.
  const quoted = profitRows.reduce((sum, r) => sum + parseNum(r[0]), 0);
  let credit = 0;
  let versed = 0;
  // Part of the écart that is not cashed yet: on an unpaid order, the share not yet covered by payments.
  let ecartPending = 0;
  profitRows.forEach((r, i) => {
    if (!isUnpaid(r[3])) return;
    const total = parseNum(r[2]);
    const v = paid.get(PL_FIRST_ROW + i) || 0;
    credit += resteOf(total, v, true);
    versed += v;
    const gap = total - parseNum(r[0]);
    if (gap > 0 && total > 0) ecartPending += gap * Math.max(0, 1 - v / total);
  });
  const losses = (lossRes.values || []).reduce((sum, r) => sum + parseNum(r[0]), 0);
  const persoSpent = personal.reduce((sum, p) => sum + p.amount, 0);
  const round = (n) => Math.round(n * 100) / 100;

  return {
    profits: round(profits), losses: round(losses), net: round(profits - losses), credit: round(credit),
    quoted: round(quoted), ecart: round(profits - quoted), versed: round(versed),
    // Two accounts: the business keeps the quoted prices minus its expenses; Moha's personal budget is the écart.
    business: round(quoted - losses),
    persoSpent: round(persoSpent),
    persoLeft: round(profits - quoted - persoSpent),
    ecartPending: round(ecartPending),
    final: round(profits - losses - persoSpent),
  };
}

// ─── Moha perso (dépenses personnelles) ───────────────────
// Tab "Moha perso": one personal expense per row from row 4: A date (text), B description, C amount.
// They are paid with the écart vs devis (what was billed above the quote calculation),
// so they never come out of the business budget (prix devis − dépenses entreprise).
const PERSO_SHEET = 'Moha perso';
const PERSO_FIRST_ROW = 4;
const validPersoRow = (row) => {
  const r = Number(row);
  return Number.isInteger(r) && r >= PERSO_FIRST_ROW && r < 100000 ? r : null;
};

async function readPersonal() {
  const rows = await getOrEmpty(PERSO_SHEET, `A${PERSO_FIRST_ROW}:C`);
  return rows
    .map((r, i) => ({
      row: PERSO_FIRST_ROW + i,
      date: String(r[0] || '').trim(),
      description: String(r[1] || '').trim(),
      amount: parseNum(r[2]),
    }))
    .filter((p) => p.description || p.amount);
}

async function addPersonal(description, amount, date = null) {
  let row;
  try {
    row = Math.max(PERSO_FIRST_ROW, await nextRow(PERSO_SHEET, 'B'));
  } catch (err) {
    if (/sheet not found/i.test(err.message)) throw badRequest('Onglet « Moha perso » introuvable dans le Google Sheet');
    throw err;
  }
  const d = date || todayText();
  await callScript('update', { sheet: PERSO_SHEET, range: `A${row}:C${row}`, values: [[`'${d}`, description, amount]] });
  return { row, date: d, description, amount };
}

async function personalAt(r) {
  return (await readPersonal()).find((p) => p.row === r) || null;
}

async function updatePersonal(row, description, amount) {
  const r = validPersoRow(row);
  const cur = r && (await personalAt(r));
  if (!cur) return null;
  await callScript('update', { sheet: PERSO_SHEET, range: `B${r}:C${r}`, values: [[description, amount]] });
  return { ...cur, description, amount };
}

async function deletePersonal(row) {
  const r = validPersoRow(row);
  const cur = r && (await personalAt(r));
  if (!cur) return null;
  await callScript('update', { sheet: PERSO_SHEET, range: `A${r}:C${r}`, values: [['', '', '']] });
  return cur;
}

// Moves an expense between the business list (Profits & Pertes F:G) and the personal tab.
async function moveExpense(from, row, to) {
  if (from === 'entreprise' && to === 'perso') {
    const r = validRow(row);
    if (!r) return null;
    const line = ((await callScript('get', { sheet: PL_SHEET, range: `F${r}:G${r}` })).values || [])[0] || [];
    const description = String(line[0] || '').trim();
    const amount = parseNum(line[1]);
    if (!description && !amount) return null;
    const added = await addPersonal(description || 'Dépense', amount);
    await callScript('update', { sheet: PL_SHEET, range: `F${r}:G${r}`, values: [['', '']] });
    return { account: 'perso', ...added };
  }
  if (from === 'perso' && to === 'entreprise') {
    const cur = await personalAt(validPersoRow(row));
    if (!cur) return null;
    const added = await addLoss(cur.description || 'Dépense', cur.amount);
    await callScript('update', { sheet: PERSO_SHEET, range: `A${cur.row}:C${cur.row}`, values: [['', '', '']] });
    return { account: 'entreprise', ...added };
  }
  throw badRequest('Déplacement invalide');
}

const LASER_QUOTES_FIRST_ROW = 4;
const sameLabel = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

async function getOrEmpty(sheet, range) {
  try {
    return (await callScript('get', { sheet, range })).values || [];
  } catch (err) {
    if (/sheet not found/i.test(err.message)) return [];
    throw err;
  }
}

async function readQuotes() {
  const [uv, laser] = await Promise.all([
    getOrEmpty(DEVIS_SHEET, `A${DEVIS_FIRST_ROW}:K`),
    getOrEmpty(LASER_QUOTES_SHEET, `A${LASER_QUOTES_FIRST_ROW}:P`),
  ]);
  return {
    uv: uv.map((r, i) => ({
      sheet: 'uv', row: DEVIS_FIRST_ROW + i, label: String(r[0] || '').trim(), total: parseNum(r[10]),
      width: parseNum(r[1]), height: parseNum(r[2]), qty: parseNum(r[3]), type: String(r[4] || '').trim(),
      complete: /^oui$/i.test(String(r[5] || '').trim()), material: parseNum(r[6]),
    })).filter((q) => q.label),
    laser: laser.map((r, i) => ({
      sheet: 'laser', row: LASER_QUOTES_FIRST_ROW + i, label: String(r[0] || '').trim(), total: parseNum(r[15]),
      width: parseNum(r[1]), height: parseNum(r[2]), qty: parseNum(r[3]), materialName: String(r[4] || '').trim(),
      materialPer: parseNum(r[5]), cutCm: parseNum(r[6]), engraveCm2: parseNum(r[8]), pierces: parseNum(r[10]),
    })).filter((q) => q.label),
  };
}

// The order line only holds the quote's total, so orders are paired with quotes by label and total,
// in sheet order: repeated identical orders pair with repeated identical quotes one by one.
function linkQuotes(orders, quotes) {
  const used = new Set();
  for (const o of orders) {
    const value = parseNum(o.devis);
    const pool = /\/\s*laser\b/i.test(o.client) ? [...quotes.laser, ...quotes.uv] : [...quotes.uv, ...quotes.laser];
    const q = pool.find((x) => !used.has(x.sheet + x.row) && sameLabel(x.label, o.client) && Math.abs(x.total - value) < 0.01);
    if (q) {
      used.add(q.sheet + q.row);
      const { label, ...rest } = q;
      o.quote = rest;
    }
  }
}

async function getPLDetails(withQuotes = false) {
  const [profitRes, lossRes, quotes, payments, personal] = await Promise.all([
    callScript('get', { sheet: PL_SHEET, range: 'A5:E' }),
    callScript('get', { sheet: PL_SHEET, range: 'F5:G' }),
    withQuotes ? readQuotes() : null,
    readPayments(),
    readPersonal(),
  ]);

  const profitRows = (profitRes.values || [])
    .map((r, i) => ({
      row: PL_FIRST_ROW + i,
      client: r[0] || '',
      devis: r[1] || '',
      adjusted: r[2] || '',
      profit: r[3] || '',
      paid: isUnpaid(r[4]) ? 'Non' : String(r[4] || '').trim(),
    }))
    .filter(r => r.client.trim());

  for (const o of profitRows) {
    o.payments = payments.filter((p) => p.plRow === o.row).map(({ row, date, amount }) => ({ row, date, amount }));
    o.versed = round2(o.payments.reduce((s, p) => s + p.amount, 0));
    o.reste = resteOf(parseNum(o.profit), o.versed, isUnpaid(o.paid));
  }

  const lossRows = (lossRes.values || [])
    .map((r, i) => ({ row: PL_FIRST_ROW + i, description: r[0] || '', amount: r[1] || '' }))
    .filter((r) => String(r.description).trim() || String(r.amount).trim());

  if (quotes) linkQuotes(profitRows, quotes);
  return { profitRows, lossRows, personal };
}

module.exports = {
  resolvePrintType,
  fmtDA,
  paymentMessage,
  addQuote,
  getQuotes,
  addProfit,
  setPaid,
  setOrderAmount,
  addLoss,
  renameOrder,
  deleteOrder,
  updateLoss,
  deleteLoss,
  adjustPayment,
  getBalance,
  getPLDetails,
  getTariffs,
  setTariffs,
  getMaterials,
  saveMaterial,
  deleteMaterial,
  getLaserSettings,
  setLaserSettings,
  laserPrice,
  addLaserQuote,
  addPayment,
  deletePayment,
  readPersonal,
  addPersonal,
  updatePersonal,
  deletePersonal,
  moveExpense,
  TYPE_ALIASES,
};
