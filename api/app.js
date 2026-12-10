const crypto = require('crypto');
const { Telegram } = require('telegraf');
const sheets = require('./sheets');
const { secureWebhook } = require('./_webhook');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = Number(process.env.OWNER_TELEGRAM_ID);
const MAX_AGE_S = 7 * 24 * 3600;

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData) {
  if (!initData || !TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const expected = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  if (expected.length !== hash.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(params.get('auth_date')) > MAX_AGE_S) return null;
  try {
    return JSON.parse(params.get('user'));
  } catch {
    return null;
  }
}

function bad(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const num = (v) => parseFloat(String(v ?? '').replace(/\s/g, '').replace(',', '.'));
const str = (v) => String(v ?? '').trim();

// Finds the quote row behind an order line, on the server, so an edit always rewrites the right rows.
async function quoteTarget(plRow, sheet) {
  const { profitRows } = await sheets.getPLDetails(true);
  const order = profitRows.find((o) => o.row === Number(plRow));
  if (!order) throw bad('Commande introuvable');
  if (!order.quote || order.quote.sheet !== sheet) throw bad('Devis d\'origine introuvable pour cette commande');
  return { quoteRow: order.quote.row, plRow: order.row };
}

const actions = {
  async summary() {
    const [balance, pl, tariffs, materials, laser] = await Promise.all([
      sheets.getBalance(),
      sheets.getPLDetails(true),
      sheets.getTariffs(),
      sheets.getMaterials(),
      sheets.getLaserSettings(),
    ]);
    return { balance, orders: pl.profitRows, losses: pl.lossRows, personal: pl.personal, tariffs, materials, laser: laser.items };
  },

  async materiau(b) {
    if (b.delete) {
      const r = await sheets.deleteMaterial(b.row);
      if (!r) throw bad('Matériau introuvable');
      return r;
    }
    const name = str(b.name);
    const width = num(b.width);
    const height = num(b.height);
    const price = num(b.price);
    if (!name) throw bad('Nom du matériau requis');
    if (!(width > 0) || !(height > 0)) throw bad('Dimensions de la plaque invalides');
    if (!(price > 0)) throw bad('Prix de la plaque invalide');
    const cutRate = str(b.cutRate) ? num(b.cutRate) : null;
    if (cutRate !== null && !(cutRate >= 0)) throw bad('Prix de découpe invalide');
    const r = await sheets.saveMaterial({ row: b.row, name, width, height, price, cutRate });
    if (!r) throw bad('Plus de place dans l\'onglet Matériaux');
    return r;
  },

  async tarifs(b) {
    const rates = b.rates && typeof b.rates === 'object' ? b.rates : {};
    const updates = {};
    for (const [code, value] of Object.entries(rates)) {
      const rate = num(value);
      if (!(rate > 0) || rate > 10000000) throw bad(`Prix invalide pour ${code}`);
      updates[code] = Math.round(rate * 100) / 100;
    }
    return sheets.setTariffs(updates);
  },

  async laserReglages(b) {
    const values = b.values && typeof b.values === 'object' ? b.values : {};
    const updates = {};
    for (const [key, value] of Object.entries(values)) {
      const v = num(value);
      if (!(v >= 0) || v > 10000000) throw bad(`Valeur invalide pour ${key}`);
      updates[key] = Math.round(v * 1000) / 1000;
    }
    return sheets.setLaserSettings(updates);
  },

  // The price is always recomputed here from the inputs and the rates in the sheet.
  async laser(b, target = null) {
    const job = {
      width: num(b.width),
      height: num(b.height),
      qty: parseInt(b.qty, 10),
      cutCm: str(b.cutCm) ? num(b.cutCm) : 0,
      engraveCm2: str(b.engraveCm2) ? num(b.engraveCm2) : 0,
      pierces: str(b.pierces) ? parseInt(b.pierces, 10) : 0,
      materialCost: str(b.materialCost) ? num(b.materialCost) : 0,
    };
    if (!str(b.client)) throw bad('Client requis');
    if (!(job.width > 0) || !(job.height > 0) || !(job.qty > 0)) throw bad('Dimensions et quantité invalides');
    if (!(job.cutCm >= 0) || !(job.engraveCm2 >= 0) || !(job.pierces >= 0) || !(job.materialCost >= 0)) throw bad('Valeurs de découpe invalides');
    if (!(job.cutCm > 0) && !(job.engraveCm2 > 0)) throw bad('Indiquez une longueur de découpe ou une surface de gravure');

    const [{ values: settings }, materials] = await Promise.all([sheets.getLaserSettings(), sheets.getMaterials()]);
    let material = null;
    let materialName = str(b.materialMode) === 'client' ? 'Fourni par le client' : 'Saisie manuelle';
    if (str(b.materialMode) === 'sheet') {
      material = materials.find((m) => m.row === Number(b.materialRow));
      if (!material) throw bad('Matériau introuvable');
      materialName = material.name;
    }
    if (str(b.materialMode) !== 'manual') job.materialCost = 0;
    const price = sheets.laserPrice(job, settings, material);
    if (price.error) throw bad(price.error);

    const unit = str(b.unitPrice) ? num(b.unitPrice) : null;
    if (unit !== null && !(unit > 0)) throw bad('Prix par pièce invalide');
    let finalPrice = str(b.price) ? num(b.price) : null;
    if (finalPrice !== null && !(finalPrice > 0)) throw bad('Prix final invalide');
    if (unit !== null) finalPrice = Math.round(unit * job.qty * 100) / 100;

    const detail = ['laser', str(b.description), unit !== null ? `${job.qty} × ${String(unit).replace('.', ',')} DA` : '']
      .filter(Boolean)
      .join(' · ');
    return sheets.addLaserQuote(`${str(b.client)} / ${detail}`, job, settings, material, materialName, price, Boolean(b.paid), finalPrice, target);
  },

  async laserModifier(b) {
    return actions.laser(b, await quoteTarget(b.plRow, 'laser'));
  },

  async devis(b, target = null) {
    const width = num(b.width);
    const height = num(b.height);
    const qty = parseInt(b.qty, 10);
    const type = sheets.resolvePrintType(str(b.type), await sheets.getTariffs());
    const complete = Boolean(b.complete);
    const material = complete ? num(b.material) || 0 : 0;
    if (!str(b.client)) throw bad('Client requis');
    if (!(width > 0) || !(height > 0) || !(qty > 0)) throw bad('Dimensions et quantite invalides');
    if (!type) throw bad('Type inconnu');

    // Per-piece billing keeps the m² quote in the Devis sheet as the cost reference and bills unit × qty.
    const unit = str(b.unitPrice) ? num(b.unitPrice) : null;
    if (unit !== null && !(unit > 0)) throw bad('Prix par pièce invalide');
    let price = str(b.price) ? num(b.price) : null;
    if (price !== null && !(price > 0)) throw bad('Prix final invalide');
    if (unit !== null) price = Math.round(unit * qty * 100) / 100;

    const detail = [str(b.description), unit !== null ? `${qty} × ${String(unit).replace('.', ',')} DA` : '']
      .filter(Boolean)
      .join(' · ');
    const client = detail ? `${str(b.client)} / ${detail}` : str(b.client);
    return sheets.addQuote(client, width, height, qty, type, complete, material, Boolean(b.paid), price, target);
  },

  async devisModifier(b) {
    return actions.devis(b, await quoteTarget(b.plRow, 'uv'));
  },

  async montant(b) {
    const amount = str(b.amount) ? num(b.amount) : null;
    if (amount !== null && !(amount > 0)) throw bad('Montant invalide');
    const r = await sheets.setOrderAmount(b.row, amount);
    if (!r) throw bad('Commande introuvable');
    return r;
  },

  async profit(b) {
    const client = str(b.client);
    const amount = num(b.amount);
    if (!client || !(amount > 0)) throw bad('Client et montant requis');
    return sheets.addProfit(client, amount, b.paid !== false);
  },

  async payer(b) {
    if (!Array.isArray(b.rows) || !b.rows.length) throw bad('Aucune commande choisie');
    return sheets.setPaid(b.rows, b.paid !== false);
  },

  // A partial payment on one order; the order is marked paid once its payments cover it.
  async versement(b) {
    const amount = Math.round(num(b.amount) * 100) / 100;
    if (!(amount > 0)) throw bad('Montant invalide');
    const r = await sheets.addPayment(b.row, amount);
    if (!r) throw bad('Commande introuvable');
    return r;
  },

  async supprimerVersement(b) {
    const r = await sheets.deletePayment(b.row);
    if (!r) throw bad('Versement introuvable');
    return r;
  },

  async libelle(b) {
    const client = str(b.client);
    if (!client) throw bad('Nom requis');
    const r = await sheets.renameOrder(b.row, client);
    if (!r) throw bad('Commande introuvable');
    return r;
  },

  async supprimerCommande(b) {
    const r = await sheets.deleteOrder(b.row);
    if (!r) throw bad('Commande introuvable');
    return r;
  },

  async modifierDepense(b) {
    const description = str(b.description);
    const amount = num(b.amount);
    if (!description || !(amount > 0)) throw bad('Description et montant requis');
    const r = await sheets.updateLoss(b.row, description, amount);
    if (!r) throw bad('Dépense introuvable');
    return r;
  },

  async supprimerDepense(b) {
    const r = await sheets.deleteLoss(b.row);
    if (!r) throw bad('Dépense introuvable');
    return r;
  },

  async perte(b) {
    const description = str(b.description);
    const amount = num(b.amount);
    if (!description || !(amount > 0)) throw bad('Description et montant requis');
    return sheets.addLoss(description, amount);
  },

  // Moha's personal expenses: paid with the écart vs devis, kept out of the business budget.
  async depensePerso(b) {
    const description = str(b.description);
    const amount = num(b.amount);
    if (!description || !(amount > 0)) throw bad('Description et montant requis');
    return sheets.addPersonal(description, Math.round(amount * 100) / 100);
  },

  async modifierDepensePerso(b) {
    const description = str(b.description);
    const amount = num(b.amount);
    if (!description || !(amount > 0)) throw bad('Description et montant requis');
    const r = await sheets.updatePersonal(b.row, description, Math.round(amount * 100) / 100);
    if (!r) throw bad('Dépense introuvable');
    return r;
  },

  async supprimerDepensePerso(b) {
    const r = await sheets.deletePersonal(b.row);
    if (!r) throw bad('Dépense introuvable');
    return r;
  },

  // Moves one expense between the business list and the personal tab.
  async deplacerDepense(b) {
    const from = str(b.from);
    const to = from === 'perso' ? 'entreprise' : 'perso';
    if (from !== 'perso' && from !== 'entreprise') throw bad('Compte inconnu');
    const r = await sheets.moveExpense(from, b.row, to);
    if (!r) throw bad('Dépense introuvable');
    return r;
  },

  async ajuster(b) {
    const client = str(b.client);
    const amount = num(b.amount);
    if (!client || !Number.isFinite(amount)) throw bad('Client et montant requis');
    const r = await sheets.adjustPayment(client, amount);
    if (!r) throw bad(`Client "${client}" non trouve dans P&L`);
    return r;
  },

  // Posts the previewed text into the owner's own chat so it can be forwarded to the client.
  async envoyer(b) {
    const text = str(b.text);
    if (!text) throw bad('Message vide');
    if (text.length > 4000) throw bad('Message trop long');
    await new Telegram(TOKEN).sendMessage(OWNER_ID, text);
    return { ok: true };
  },
};

let webhookSecured = null;

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST uniquement' });
  const body = req.body || {};
  const user = verifyInitData(body.initData);
  if (!user || user.id !== OWNER_ID) return res.status(401).json({ error: 'Non autorise' });

  const action = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
  if (!action) return res.status(400).json({ error: 'Action inconnue' });

  // Once per server start, after the owner is verified: (re)register the bot webhook with its secret,
  // so the bot keeps working after the secret check went live or the bot token changed.
  if (!webhookSecured) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    webhookSecured = secureWebhook(`https://${host}/api/bot`).catch((err) => {
      console.error('webhook secret:', err.message);
      webhookSecured = null;
    });
  }

  try {
    const [result] = await Promise.all([action(body), webhookSecured]);
    return res.status(200).json(result);
  } catch (err) {
    console.error(`app ${body.action}:`, err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
};
