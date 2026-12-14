// Colonnes de arc_commandes ajoutées par une migration que la base n'a pas
// forcément encore reçue. Tant que la colonne manque, on ne la demande pas :
// Livrial continue de fonctionner, sans la nouveauté.
//
//   mode_livraison_suivi  mode choisi dans le suivi d'affaires
//                         (20261204_mode_livraison_suivi.sql)
//   remplacee_par         ARC réémis sous un autre nom de chantier : clé de la
//                         ligne qui fait foi (20261204_arc_remplacee_par.sql)
//   adresse_livraison,    adresse et téléphone de livraison de la commande (ProDevis,
//   telephone_livraison   suivi d'affaires) : ils l'emportent sur la facturation
//                         (20261214_adresse_livraison_prodevis.sql)

const { log } = console;
const FACULTATIVES = ['mode_livraison_suivi', 'remplacee_par', 'adresse_livraison', 'telephone_livraison'];
const REVERIFIER_MS = 60000;   // colonne absente : on regarde à nouveau une minute plus tard

const etat = {};   // colonne → { presente, vue_le }

async function estPresente(db, colonne) {
  const e = etat[colonne];
  if (e && (e.presente || Date.now() - e.vue_le < REVERIFIER_MS)) return e.presente;
  const { error } = await db.from('arc_commandes').select(colonne).limit(1);
  const presente = !error;
  if (!presente) log('[arc] colonne absente, ignorée :', colonne, '-', error.message);
  etat[colonne] = { presente, vue_le: Date.now() };
  return presente;
}

// Liste de colonnes à lire : la liste de base, plus les facultatives présentes.
async function colonnesArc(db, base) {
  const plus = [];
  for (const c of FACULTATIVES) if (await estPresente(db, c)) plus.push(c);
  return [base, ...plus].join(',');
}

// Mode de livraison d'une commande : celui choisi dans le suivi d'affaires
// l'emporte sur celui imprimé sur l'ARC.
const modeArc = c => (c && (c.mode_livraison_suivi || c.mode_livraison)) || null;

// Vrai pour l'ancienne version d'un ARC réémis sous un autre nom de chantier :
// la ligne reste dans arc_commandes mais n'est plus mise à jour, on ne l'affiche plus.
const estRemplacee = c => !!(c && c.remplacee_par);

// Adresse de livraison d'une commande : celle de la commande (ProDevis, suivi
// d'affaires) quand elle existe, sinon celle de facturation (même règle que le
// stop automatique, creer_stop_depuis_arc).
function adresseArc(c) {
  if (!c) return '';
  const livraison = String(c.adresse_livraison || '').trim();
  if (livraison) return livraison;
  const ville = [c.code_postal, c.ville].map(v => String(v || '').trim()).filter(Boolean).join(' ');
  return [String(c.adresse_facturation || '').trim(), ville].filter(Boolean).join(', ');
}

// Téléphone à appeler pour la livraison : celui de la livraison, sinon le client.
const telephoneArc = c => (c && (String(c.telephone_livraison || '').trim() || c.mobile_client || c.telephone_client)) || '';

module.exports = { colonnesArc, modeArc, estRemplacee, adresseArc, telephoneArc };
