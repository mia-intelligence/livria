/* ── LIVRIAL — Vue ADV ────────────────────────────────────────── */

let allStops = [];
let activeFilter = 'ALL';     // mode de sortie (chips ATRIAL / Enlèvement / Transporteur)
let activeStatut = 'ALL';     // statut du stop (chips À livrer / En cours / Livré)
let tourneeSearch = '';       // recherche dans la tournée du jour
let affairesSearch = '';      // recherche dans « Affaires à signaler »

// Comparaison sans accents ni majuscules
function normalise(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
function correspond(q, ...champs) {
  const n = normalise(q).trim();
  return !n || normalise(champs.join(' ')).includes(n);
}
let pendingRowChanges = {}; // { stopId: { field: value, ... } }
let advMap = null;
let pendingAssignId = null;
let pendingDeleteId = null;

// « Affaires à planifier » (chargé à part : toutes dates, pas seulement aujourd'hui)
let arcAPlanifier   = [];    // commandes ARC récentes sans stop
let arcPaiement     = [];    // commandes sorties de fabrication, règlement en attente : livraison bloquée
let stopsAPlanifier = [];    // stops sans place dans une tournée (ordre 99)
let arcJours        = 60;    // fenêtre renvoyée par l'API (ARC_JOURS_A_PLANIFIER)
let arcTout         = false; // « Voir aussi les plus anciennes »
let arcSuivi        = false; // liste triée par le statut du suivi d'affaires (terminées, solde encaissé)

// ── Suggestion tournée par code postal ────────────────────────
// Règles appliquées dans l'ordre ; première correspondance gagne.
const TOURNEE_RULES = [
  // Alpes-Maritimes
  { test: cp => cp.startsWith('06'),                                     tournee: 'MARDI T06-T83EST',   vehicule: 'VL' },
  // Bouches-du-Rhône
  { test: cp => cp.startsWith('13'),                                     tournee: 'MERCREDI T13',       vehicule: 'PL' },
  // Var EST : 83400-83999 (Hyères, Fréjus, Saint-Tropez, Sainte-Maxime…)
  { test: cp => cp.startsWith('83') && parseInt(cp) >= 83400,            tournee: 'MARDI T06-T83EST',   vehicule: 'VL' },
  // Var OUEST : 83000-83399 (Toulon, La Seyne, Six-Fours, Ollioules…)
  { test: cp => cp.startsWith('83') && parseInt(cp) < 83400,             tournee: 'VENDREDI T83 OUEST', vehicule: 'PL' },
  // Transporteur (societe_livraison = TRANSPORTEUR)
  { test: () => false, tournee: 'TRANSPORTEUR', vehicule: 'PL' }, // déclenché manuellement
];

function suggestTournee(stop) {
  if (stop.societe_livraison === 'ENLEVEMENT')   return { tournee: 'ENLEVEMENT',   vehicule: 'VL' };
  if (stop.societe_livraison === 'TRANSPORTEUR') return { tournee: 'TRANSPORTEUR', vehicule: 'PL' };

  const match = (stop.adresse || '').match(/\b(\d{5})\b/);
  if (!match) return null;
  const cp = match[1];
  const rule = TOURNEE_RULES.find(r => r.test(cp));
  return rule ? { tournee: rule.tournee, vehicule: rule.vehicule, cp } : null;
}

const STATUS_LABEL = { A_LIVRER: 'À livrer', EN_COURS: 'En cours', LIVRE: 'Livré', ANNULE: 'Annulé' };
const STATUS_CLASS = { A_LIVRER: 'todo', EN_COURS: 'now', LIVRE: 'done', ANNULE: 'cancel' };
// Stop clos : livré ou annulé. Ni en attente, ni à vérifier.
function estClos(s) { return s.statut === 'LIVRE' || s.statut === 'ANNULE'; }

// Pastille « SAV » : livraison ajoutée pour un client (facture Prodevis), hors
// suivi d'affaires. Rattachée ou non à une affaire d'origine.
function savBadge(s) {
  const origine = s && s.affaire_origine ? (s.affaire_origine.numero_document || s.affaire_origine.reference_complete) : '';
  return s && s.sav
    ? ' <span title="Livraison SAV (facture Prodevis), hors suivi d\'affaires' + (origine ? ' · affaire d\'origine : ' + esc(origine) : '') + '" style="display:inline-block;font-size:10.5px;background:#FDE9D9;color:#A2541A;border-radius:99px;padding:1px 8px;font-weight:700;vertical-align:middle">SAV</span>'
    : '';
}


const TYPE_COLOR = {
  ATRIAL: '#4BBFBF',
  ENLEVEMENT: '#5B8DB8',
  TRANSPORTEUR: '#E8A838'
};

const TYPE_LABEL = {
  ATRIAL: 'Atrial',
  ENLEVEMENT: 'Enlèvement',
  TRANSPORTEUR: 'Transporteur'
};

// Lieu de livraison choisi par l'ADV, affiché au livreur. Chantier par défaut.
const LIEU_LABEL = { CHANTIER: '🏗 Chantier', DEPOT: '🏭 Dépôt' };
function lieuBadge(s) {
  const lieu = s.lieu_livraison || 'CHANTIER';
  return `<span class="lieu-badge ${lieu.toLowerCase()}">${LIEU_LABEL[lieu] || esc(lieu)}</span>`;
}
// Vigilance adresse (décision du 23/11/2026) : l'adresse de facturation lue
// sur l'ARC vaut adresse de livraison tant que l'ADV ne la corrige pas. Seule
// une adresse absente est signalée, et jamais pour un enlèvement par le client.
function adresseManquante(s) {
  const a = (s.adresse || '').trim();
  return !a || /^adresse à compléter/i.test(a);
}
function adresseAVerifier(s) {
  return adresseManquante(s) && s.societe_livraison !== 'ENLEVEMENT' && !estClos(s);
}
function adresseBadge(s, avecBouton) {
  if (!adresseAVerifier(s)) return '';
  return `<div style="display:inline-flex;align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap">
    <span title="Aucune adresse sur l'ARC : saisissez l'adresse de livraison" style="font-size:11px;font-weight:700;color:#8A5A12;background:var(--warn-soft, #FFF4E0);border-radius:6px;padding:2px 7px;white-space:nowrap">⚠ Adresse manquante</span>
  </div>`;
}

function lireRadio(name, defaut) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value || defaut;
}
function cocherRadio(name, valeur) {
  document.querySelectorAll(`input[name="${name}"]`).forEach(r => { r.checked = r.value === valeur; });
}

// ── Init ───────────────────────────────────────────────────────
async function init() {
  await checkAuth();
  setTopbarDate();
  await loadStops();
}

async function checkAuth() {
  try {
    const res = await fetch('/api/auth/me');
    if (!res.ok) {
      window.location.href = '/';
      return;
    }

    const user = await res.json();

    if (!['ADV', 'ADMIN'].includes(user.role)) {
      window.location.href = '/';
      return;
    }

    document.getElementById('user-name').textContent = `${user.prenom} ${user.nom}`;
    document.getElementById('user-av').textContent = (user.prenom[0] + user.nom[0]).toUpperCase();

    const greet = getGreeting();
    document.getElementById('dash-greeting').textContent = `${greet} ${user.prenom} 👋`;
  } catch {
    window.location.href = '/';
  }
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Bonjour';
  if (h < 18) return 'Bon après-midi';
  return 'Bonsoir';
}

function setTopbarDate() {
  const d = new Date();

  document.getElementById('topbar-date').textContent = d.toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

// ── Navigation sections ────────────────────────────────────────
const SECTION_TITLES = {
  dashboard: 'Tableau de bord',
  affaires: 'Affaires à signaler',
  tournee: 'Tournée du jour',
  stopsdate: 'Gestion des livraisons',
  historique: 'Historique des livraisons'
};

function showSection(name) {
  document.querySelectorAll('.stops-section').forEach(el => el.classList.remove('active'));
  document.getElementById(`section-${name}`).classList.add('active');

  document.querySelectorAll('#sidebar-nav a').forEach(a => {
    a.classList.toggle('active', a.dataset.section === name);
  });

  document.getElementById('topbar-title').textContent = SECTION_TITLES[name] || name;

  if (name === 'historique' && !historiqueCharge) chargerHistorique();
  if (name === 'stopsdate') ouvrirStopsDate();
}

// ── Load stops ─────────────────────────────────────────────────
async function loadStops() {
  try {
    const res = await fetch('/api/stops');

    if (res.status === 401) {
      window.location.href = '/';
      return;
    }

    if (!res.ok) {
      const errorText = await res.text();
      console.error('Erreur API /api/stops:', res.status, errorText);
      return;
    }

    allStops = await res.json();
    pendingRowChanges = {};
    await loadAPlanifier();

    renderDashboard();
    renderAffaires();
    renderTournee();
    renderAdvMap();
  } catch (error) {
    console.error('Erreur chargement stops:', error);
  }
}

// Commandes ARC sans stop + stops non planifiés, toutes dates.
// En cas d'échec, on garde la dernière liste connue.
async function loadAPlanifier() {
  try {
    const res = await fetch(`/api/stops?arc=a_signaler${arcTout ? '&tout=1' : ''}`);
    if (!res.ok) throw new Error(await res.text());
    const d = await res.json();
    arcAPlanifier   = d.arc   || [];
    arcPaiement     = d.paiement || [];
    stopsAPlanifier = d.stops || [];
    anomaliesRef    = d.anomalies || anomaliesRef;
    arcJours        = d.jours || arcJours;
    arcSuivi        = !!d.suivi;
  } catch (error) {
    console.error('Erreur chargement affaires à signaler:', error);
  }
}

// ── Dashboard ──────────────────────────────────────────────────
function renderDashboard() {
  const today = allStops;
  const done = today.filter(s => s.statut === 'LIVRE').length;
  const pending = today.filter(s => !estClos(s)).length;
  const unplanned = stopsAPlanifier.length + arcAPlanifier.length + arcPaiement.length;
  const pct = today.length ? Math.round((done / today.length) * 100) : 0;

  document.getElementById('kpi-total').textContent = today.length;
  document.getElementById('kpi-done').textContent = done;
  document.getElementById('kpi-done-pct').textContent = `${pct}% de la tournée`;
  document.getElementById('kpi-pending').textContent = pending;
  document.getElementById('kpi-affaires').textContent = unplanned;

  document.getElementById('badge-affaires').textContent = unplanned;

  const aVerifier = [...today, ...stopsAPlanifier].filter(adresseAVerifier).length;
  document.getElementById('dash-lead').textContent =
    `${today.length} stop${today.length > 1 ? 's' : ''} aujourd'hui · ${done} livré${done > 1 ? 's' : ''} · ${pending} en attente`
    + (aVerifier ? ` · ⚠ ${aVerifier} adresse${aVerifier > 1 ? 's' : ''} manquante${aVerifier > 1 ? 's' : ''}` : '');

  const preview = [...today].slice(0, 5);
  const previewEl = document.getElementById('dash-stops-preview');

  if (!preview.length) {
    previewEl.innerHTML = '<p style="color:var(--ink-mute);font-size:13px;text-align:center;padding:16px 0">Aucun stop aujourd\'hui.</p>';
  } else {
    previewEl.innerHTML = preview.map(s => {
      const societeLivraison = s.societe_livraison || 'ATRIAL';

      return `
        <div style="display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line-soft)">
          <div style="width:26px;height:26px;border-radius:50%;background:${TYPE_COLOR[societeLivraison] || '#9AA3AD'};color:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex-shrink:0">${s.ordre ?? '?'}</div>
          <div style="flex:1;min-width:0">
            <div style="font-weight:600;font-size:13px">${esc(s.societe)}${savBadge(s)}</div>
            <div style="font-size:11.5px;color:var(--ink-soft);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.adresse)}</div>
            ${adresseBadge(s, false)}
          </div>
          <span class="pill ${STATUS_CLASS[s.statut] || 'todo'}">${STATUS_LABEL[s.statut] || s.statut}</span>
        </div>
      `;
    }).join('');
  }

  renderAffairesPreview();
}

function renderAffairesPreview() {
  const el = document.getElementById('dash-affaires-preview');
  const stops = stopsAPlanifier.slice(0, 3);
  const arcs  = arcAPlanifier.slice(0, 3 - stops.length);

  if (!stops.length && !arcs.length) {
    el.innerHTML = '<p style="color:var(--ink-mute);font-size:13px;text-align:center;padding:16px 0">Aucune anomalie ✓</p>';
    return;
  }

  el.innerHTML = stops.map(s => affaireRowHTML(s, true)).join('')
    + arcs.map((c, i) => arcRowHTML(c, i, true)).join('');
}

// ── Affaires à signaler ────────────────────────────────────────
// Décision du 23/11/2026 : la page ne liste plus tout ce qui est à planifier,
// seulement les affaires qui ont une anomalie. Les règles sont calculées par
// le serveur (lib/signaler.js) : chaque stop arrive avec ses `anomalies`
// [{ code, detail }], la plus prioritaire en premier. Un stop est rangé sous
// sa première anomalie ; les autres sont rappelées sur sa ligne.
let anomaliesRef = [];   // [{ code, libelle }] dans l'ordre d'affichage (envoyé par l'API)

function libelleAnomalie(code) {
  const a = anomaliesRef.find(x => x.code === code);
  return a ? a.libelle : code;
}

function renderAffaires() {
  const el = document.getElementById('affaires-list');
  const titre = (texte, n) =>
    `<h3 style="margin:4px 0 6px;font-size:14px;font-weight:700">${esc(texte)} <span class="muted" style="font-weight:600">· ${n}</span></h3>`;

  // Recherche : les index d'origine sont conservés pour les boutons (masquerArc / creerStopDepuisArc)
  const arcs  = arcAPlanifier.map((c, i) => [c, i])
    .filter(([c]) => correspond(affairesSearch, c.societe, c.numero_document, c.reference, c.reference_complete, c.ville));
  const stopsF = stopsAPlanifier
    .filter(s => correspond(affairesSearch, s.societe, s.numero_affaire, s.reference_client, s.adresse));
  const paiements = arcPaiement
    .filter(c => correspond(affairesSearch, c.societe, c.numero_document, c.reference, c.reference_complete, c.ville));
  const cherche = normalise(affairesSearch).trim() !== '';
  const info = document.getElementById('aff-search-info');
  if (info) info.textContent = cherche ? `${arcs.length + stopsF.length + paiements.length} résultat(s)` : '';

  if (!arcs.length && !stopsF.length && !paiements.length) {
    el.innerHTML = `<p style="color:var(--ink-mute);font-size:13px;text-align:center;padding:32px 0">${
      cherche ? 'Aucune affaire signalée ne correspond' : 'Aucune anomalie : rien à signaler ✓'}</p>`;
    return;
  }

  // Un groupe par anomalie, dans l'ordre de priorité
  const codes = anomaliesRef.length ? anomaliesRef.map(a => a.code)
    : [...new Set(stopsF.map(s => s.anomalies[0].code))];
  let html = '';
  for (const code of codes) {
    if (code === 'FINIE_SANS_STOP') {
      if (!arcs.length) continue;
      html += titre(libelleAnomalie(code), arcs.length)
        + '<div class="muted" style="font-size:12px;margin-bottom:6px">Fabrication terminée et solde encaissé d\'après le suivi d\'affaires, mais aucun stop dans Livrial.</div>'
        + arcs.map(([c, i]) => arcRowHTML(c, i, false)).join('')
        + '<div style="height:18px"></div>';
      continue;
    }
    if (code === 'PAIEMENT_ATTENTE') {
      if (!paiements.length) continue;
      html += titre(libelleAnomalie(code), paiements.length)
        + '<div class="muted" style="font-size:12px;margin-bottom:6px">L\'affaire est sortie de fabrication, mais son règlement n\'est pas validé : aucune livraison ne peut être créée.<br>'
        + 'Pour la débloquer, enregistrez le règlement dans le suivi d\'affaires : l\'affaire passera en « finie » et sa livraison sera créée automatiquement.</div>'
        + paiements.map(c => arcRowHTML(c, -1, true, true)).join('')
        + '<div style="height:18px"></div>';
      continue;
    }
    const duGroupe = stopsF.filter(s => s.anomalies && s.anomalies[0].code === code);
    if (!duGroupe.length) continue;
    html += titre(libelleAnomalie(code), duGroupe.length)
      + duGroupe.map(s => affaireRowHTML(s, false)).join('')
      + '<div style="height:18px"></div>';
  }
  el.innerHTML = html;
}

// Anomalies d'un stop sur sa ligne. La première est déjà le titre du groupe :
// on n'en garde que le détail. Les suivantes sont rappelées avec leur nom.
function anomaliesHTML(s) {
  if (!s.anomalies || !s.anomalies.length) return '';
  return '<div style="display:flex;flex-direction:column;gap:3px;margin-top:5px">' + s.anomalies.map((a, i) =>
    `<span style="font-size:12px;color:#8A5A12">${i === 0
      ? `<b style="font-weight:700">⚠</b> ${esc(a.detail || libelleAnomalie(a.code))}`
      : `<b style="background:var(--warn-soft, #FFF4E0);border-radius:6px;padding:1px 7px;font-weight:700">⚠ Aussi : ${esc(libelleAnomalie(a.code))}</b> ${esc(a.detail || '')}`}</span>`
  ).join('') + '</div>';
}

function onAffairesSearch(v) {
  affairesSearch = v;
  renderAffaires();
}

// paiementAttente : ligne du groupe « paiement en attente » (pas de bouton, reste dû rappelé)
function arcRowHTML(c, i, compact, paiementAttente) {
  const mode   = MODES_ARC[modeArc(c)];
  const ville  = [c.code_postal, c.ville].filter(Boolean).join(' ');
  const meta = [
    c.numero_document ? `N° ${esc(c.numero_document)}` : '',
    c.reference ? esc(c.reference) : '',
    c.gamme ? esc(c.gamme) : '',
    c.date_document ? `ARC du ${fmtDateFr(c.date_document)}` : 'ARC non daté',
    mode ? esc(mode) + (dateSortieArc(c) ? ` le ${fmtDateFr(dateSortieArc(c))}` : '') : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="affaire-row">
      <div style="width:10px;height:10px;border-radius:2px;background:var(--ink-mute);flex-shrink:0;margin-top:4px" title="Commande ARC sans stop"></div>
      <div class="affaire-info">
        <div class="a-name">${esc(c.societe || '—')}</div>
        <div class="a-addr">${esc(ville || c.adresse_facturation || '')}</div>
        <div class="a-meta">${meta}</div>
        ${paiementAttente ? `<div style="font-size:12px;color:#8A5A12;margin-top:5px"><b style="font-weight:700">⚠</b> Livraison bloquée${
          c.montant_solde != null ? ` · reste dû ${fmtEuro(c.montant_solde)}` : ''}</div>` : ''}
      </div>
      ${!compact ? `
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button class="btn sm" onclick="masquerArc(${i})" title="Livrée hors Livrial, annulée… Reste trouvable par la recherche">Masquer</button>
          <button class="btn sm primary" onclick="creerStopDepuisArc(${i})">Créer le stop</button>
        </div>` : ''}
    </div>
  `;
}

async function basculerArcTout(tout) {
  arcTout = tout;
  document.getElementById('affaires-list').innerHTML =
    '<div style="color:var(--ink-mute);font-size:13px;text-align:center;padding:32px 0">Chargement…</div>';
  await loadAPlanifier();
  renderDashboard();
  renderAffaires();
}

// Ouvre « Nouvelle livraison » pré-rempli avec la commande
function creerStopDepuisArc(i) {
  const c = arcAPlanifier[i];
  if (!c) return;
  openNewStopModal();
  appliquerArc(c);
}

async function masquerArc(i) {
  const c = arcAPlanifier[i];
  if (!c) return;
  if (!confirm(`Masquer ${c.societe || c.reference_complete} (${c.numero_document || ''}) de la liste ?\n\nLa commande restera trouvable par la recherche « Nouvelle livraison ».`)) return;
  try {
    const res = await fetch('/api/stops?arc=masquer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference_complete: c.reference_complete, masque: true }),
    });
    if (!res.ok) throw new Error();
    arcAPlanifier = arcAPlanifier.filter(a => a.reference_complete !== c.reference_complete);
    renderDashboard();
    renderAffaires();
  } catch {
    alert('Impossible de masquer cette commande. Réessayez.');
  }
}

// Un nombre de colis est renseigné dès qu'il est saisi, y compris 0.
function hasColis(s) {
  return s.nombre_colis !== null && s.nombre_colis !== undefined;
}

// Libellé du bouton : on planifie un stop pas encore placé, on modifie les autres.
function actionAffaire(s) {
  return !s.anomalies || s.anomalies.some(a => a.code === 'NON_PLANIFIE') ? 'Planifier' : 'Modifier';
}

function affaireRowHTML(s, compact) {
  const societeLivraison = s.societe_livraison || 'ATRIAL';

  // Infos magasin
  let magasinLine = '';
  if (s.magasin_valide) {
    const parts = [];
    if (hasColis(s)) parts.push(`${s.nombre_colis} colis`);
    if (s.emplacement)  parts.push(s.emplacement);
    magasinLine = `<div style="display:inline-flex;align-items:center;gap:5px;margin-top:4px">
      <span style="width:7px;height:7px;border-radius:50%;background:#3DBE7A;flex-shrink:0"></span>
      <span style="font-size:12px;color:#2E8F8F;font-weight:600">Magasin prêt${parts.length ? ' · ' + esc(parts.join(' · ')) : ''}</span>
    </div>`;
  } else if (hasColis(s)) {
    magasinLine = `<div style="font-size:12px;color:#E8A838;margin-top:4px">⏳ Magasin en cours · ${s.nombre_colis} colis</div>`;
  } else {
    magasinLine = `<div style="font-size:12px;color:var(--ink-mute);margin-top:4px">⏳ En attente de préparation magasin</div>`;
  }

  // Date de tournée : un stop créé automatiquement n'en a pas forcément.
  const dateBadge = s.date_tournee
    ? `<span style="color:var(--ink-soft)">📅 ${fmtDateFr(s.date_tournee)}</span>`
    : `<span style="color:#8A5A12;font-weight:600">📅 Date à fixer</span>`;
  const origineBadge = s.origine === 'auto_fini'
    ? `<span title="Créé automatiquement quand l'affaire est passée « fini » dans le suivi d'affaires" style="font-size:10.5px;background:var(--turquoise-soft, #E6F6F6);color:var(--turquoise-dark, #2E7F7F);border-radius:99px;padding:1px 8px;font-weight:700">Affaire finie</span>`
    : '';

  return `
    <div class="affaire-row">
      <div style="width:10px;height:10px;border-radius:50%;background:${TYPE_COLOR[societeLivraison] || '#9AA3AD'};flex-shrink:0;margin-top:4px"></div>
      <div class="affaire-info">
        <div class="a-name">${esc(s.societe)}${savBadge(s)} ${origineBadge}</div>
        <div class="a-addr">${esc(s.adresse)}</div>
        ${s.anomalies ? '' : adresseBadge(s, false)}
        ${anomaliesHTML(s)}
        <div class="a-meta">
          ${s.numero_affaire ? `N° ${esc(s.numero_affaire)} · ` : ''}
          ${s.reference_client ? `Réf. <b>${esc(s.reference_client)}</b> · ` : ''}
          <span class="type-badge ${societeLivraison.toLowerCase()}">${TYPE_LABEL[societeLivraison] || societeLivraison}</span>
          · ${dateBadge}
        </div>
        ${magasinLine}
      </div>
      ${!compact ? (s.magasin_valide
        ? `<button class="btn sm primary" onclick="openAssignModal('${s.id}')">${actionAffaire(s)}</button>`
        : `<div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
             <button class="btn sm primary" onclick="openAssignModal('${s.id}')"
               style="background:var(--warn);border-color:var(--warn)">${actionAffaire(s)}</button>
             <button type="button" onclick="openPrepModal('${s.id}')" title="Valider la préparation à la place du magasin"
               style="border:none;background:none;cursor:pointer;padding:0;font-size:10px;color:var(--warn);white-space:nowrap;text-decoration:underline">⚠ Magasin non prêt · valider</button>
           </div>`
      ) : ''}
    </div>
  `;
}

// ── Assign modal ───────────────────────────────────────────────
function openAssignModal(id) {
  const stop = stopsAPlanifier.find(s => s.id === id) || allStops.find(s => s.id === id);
  if (!stop) return;

  pendingAssignId = id;

  document.getElementById('assign-modal-desc').textContent =
    `${stop.societe} — ${stop.adresse}`;

  // Suggestion automatique si pas encore de tournée. Le véhicule est
  // « PL » d'office : l'ADV le passe en VL au besoin.
  const suggestion = !stop.tournee ? suggestTournee(stop) : null;
  const tourneeVal  = stop.tournee  || (suggestion ? suggestion.tournee  : '');
  const vehiculeVal = stop.vehicule || 'PL';

  document.getElementById('assign-tournee').value  = tourneeVal;
  document.getElementById('assign-vehicule').value = vehiculeVal;
  cocherRadio('assign-lieu', stop.lieu_livraison || 'CHANTIER');

  // Stop déjà placé dans une tournée : on modifie, on ne replanifie pas
  const dejaPlace = stop.ordre !== 99 && !!stop.tournee;
  document.getElementById('assign-modal-title').textContent = dejaPlace ? 'Modifier ce stop' : 'Planifier ce stop';
  document.getElementById('assign-confirm-btn').textContent = dejaPlace ? 'Enregistrer' : 'Ajouter à la tournée';

  // Adresse, téléphone, date : l'ADV les corrige ici (le stop automatique
  // porte l'adresse de facturation de l'ARC et parfois aucune date).
  document.getElementById('assign-adresse').value   = stop.adresse   || '';
  document.getElementById('assign-telephone').value = stop.telephone || '';
  document.getElementById('assign-date').value      = stop.date_tournee || new Date().toISOString().split('T')[0];
  document.getElementById('assign-adresse-info').style.display = stop.origine === 'auto_fini' ? 'block' : 'none';

  // Afficher ou masquer le bandeau suggestion
  const badge = document.getElementById('assign-suggestion');
  if (suggestion && !stop.tournee) {
    badge.textContent = `💡 Suggestion basée sur le CP ${suggestion.cp} : ${suggestion.tournee}`;
    badge.style.display = 'block';
  } else {
    badge.style.display = 'none';
  }

  document.getElementById('assign-error').style.display = 'none';

  document.getElementById('assign-modal').classList.remove('hidden');
}

function closeAssignModal() {
  document.getElementById('assign-modal').classList.add('hidden');
  pendingAssignId = null;
}

async function confirmAssign() {
  if (!pendingAssignId) return;

  const tournee   = document.getElementById('assign-tournee').value;
  const vehicule  = document.getElementById('assign-vehicule').value;
  const adresse   = document.getElementById('assign-adresse').value.trim();
  const telephone = document.getElementById('assign-telephone').value.trim();
  const dateT     = document.getElementById('assign-date').value;
  const lieu      = lireRadio('assign-lieu', 'CHANTIER');
  const errEl     = document.getElementById('assign-error');

  errEl.style.display = 'none';

  if (!adresse) {
    errEl.textContent = 'L\'adresse de livraison est obligatoire.';
    errEl.style.display = 'block';
    return;
  }
  if (!dateT) {
    errEl.textContent = 'La date de tournée est obligatoire.';
    errEl.style.display = 'block';
    return;
  }
  if (!tournee) {
    errEl.textContent = 'La tournée est obligatoire.';
    errEl.style.display = 'block';
    return;
  }
  if (!vehicule) {
    errEl.textContent = 'Le véhicule est obligatoire.';
    errEl.style.display = 'block';
    return;
  }

  try {
    // Le stop prend la dernière place de la journée choisie, qui n'est pas
    // forcément aujourd'hui (la liste couvre toutes les dates).
    const stop  = stopsAPlanifier.find(s => s.id === pendingAssignId) || allStops.find(s => s.id === pendingAssignId);
    const today = new Date().toISOString().split('T')[0];
    let duJour  = allStops;
    if (dateT !== today) {
      const r = await fetch(`/api/stops?date=${dateT}`);
      if (!r.ok) throw new Error();
      duJour = await r.json();
    }
    const maxOrdre = duJour
      .filter(s => s.ordre !== 99 && s.id !== pendingAssignId)
      .reduce((m, s) => Math.max(m, s.ordre || 0), 0);

    // Un stop déjà placé ce jour-là garde sa position dans la tournée
    const gardeOrdre = stop && stop.ordre !== 99 && stop.date_tournee === dateT;
    const body = { ordre: gardeOrdre ? stop.ordre : maxOrdre + 1, tournee, vehicule, lieu_livraison: lieu, date_tournee: dateT, adresse_verifiee: true };
    // N'envoyer l'adresse que si elle change : l'API la regéocode.
    if (adresse !== (stop?.adresse || ''))     body.adresse   = adresse;
    if (telephone !== (stop?.telephone || '')) body.telephone = telephone || null;

    const res = await fetch(`/api/stops/${pendingAssignId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    if (!res.ok) throw new Error();

    closeAssignModal();
    await loadStops();
  } catch {
    errEl.textContent = 'Erreur lors de l\'ajout. Réessayez.';
    errEl.style.display = 'block';
  }
}

// ── Supprimer stop ─────────────────────────────────────────────
function openDeleteStopModal(id) {
  const stop = allStops.find(s => s.id === id);
  if (!stop) return;
  pendingDeleteId = id;
  document.getElementById('delete-stop-desc').textContent =
    `${stop.societe} — ${stop.adresse}`;
  document.getElementById('delete-stop-modal').classList.remove('hidden');
}

function closeDeleteStopModal() {
  document.getElementById('delete-stop-modal').classList.add('hidden');
  pendingDeleteId = null;
}

async function confirmDeleteStop() {
  if (!pendingDeleteId) return;
  try {
    const res = await fetch(`/api/stops/${pendingDeleteId}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 204) throw new Error();
    closeDeleteStopModal();
    await loadStops();
  } catch {
    alert('Erreur lors de la suppression. Réessayez.');
  }
}

// ── Reporter stop ─────────────────────────────────────────────
let pendingReporterId = null;

// `desc` : libellé d'un stop d'une autre date, absent de allStops
// (qui ne contient que la tournée du jour).
function openReporterModal(id, currentDate, desc) {
  pendingReporterId = id;
  const stop = allStops.find(s => s.id === id);
  document.getElementById('reporter-modal-desc').textContent = stop ? `${stop.societe} — ${stop.adresse}` : (desc || '');
  document.getElementById('reporter-date').value = currentDate || new Date().toISOString().split('T')[0];
  document.getElementById('reporter-error').style.display = 'none';
  document.getElementById('reporter-modal').classList.remove('hidden');
}

function closeReporterModal() {
  document.getElementById('reporter-modal').classList.add('hidden');
  pendingReporterId = null;
}

async function confirmReporter() {
  if (!pendingReporterId) return;
  const newDate = document.getElementById('reporter-date').value;
  const errEl   = document.getElementById('reporter-error');
  errEl.style.display = 'none';

  if (!newDate) {
    errEl.textContent   = 'Sélectionnez une date.';
    errEl.style.display = 'block';
    return;
  }

  try {
    const res = await fetch(`/api/stops/${pendingReporterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date_tournee: newDate }),
    });
    if (!res.ok) {
      const d = await res.json();
      errEl.textContent   = d.error || 'Erreur serveur';
      errEl.style.display = 'block';
      return;
    }
    closeReporterModal();
    await loadStops();
  } catch {
    errEl.textContent   = 'Erreur réseau. Réessayez.';
    errEl.style.display = 'block';
  }
}

// ── Préparation validée par l'ADV ──────────────────────────────
// Une livraison créée à la main ou une commande de négoce ne passe pas toujours
// par le magasin : l'ADV saisit le nombre de colis et valide à sa place. Elle
// peut aussi annuler une validation tant que la livraison n'est pas partie.
const QUI_VALIDE = { ADV: 'l’ADV', MAGASIN: 'le magasin', ADMIN: 'l’administrateur' };
let prepStopId = null;

function trouverStop(id) {
  return allStops.find(s => s.id === id) || stopsAPlanifier.find(s => s.id === id) || null;
}

function openPrepModal(id) {
  const stop = trouverStop(id);
  if (!stop) return;
  prepStopId = id;
  document.getElementById('prep-desc').textContent = [stop.societe, stop.reference_client, stop.numero_affaire].filter(Boolean).join(' — ');
  document.getElementById('prep-etat').textContent = stop.magasin_valide
    ? 'Préparation déjà validée' + (stop.magasin_valide_at ? ' le ' + fmtDateHeureFr(stop.magasin_valide_at) : '')
      + (QUI_VALIDE[stop.magasin_valide_par] ? ' par ' + QUI_VALIDE[stop.magasin_valide_par] : '') + '.'
    : 'Préparation pas encore validée.';
  document.getElementById('prep-colis').value = hasColis(stop) ? stop.nombre_colis : '';
  document.getElementById('prep-emplacement').value = stop.emplacement || '';
  document.getElementById('prep-error').style.display = 'none';
  document.getElementById('prep-valider').textContent = stop.magasin_valide ? 'Enregistrer' : 'Valider';
  // Annuler : seulement une validation existante, sur une livraison pas encore partie
  document.getElementById('prep-annuler-validation').style.display = stop.magasin_valide && stop.statut === 'A_LIVRER' ? '' : 'none';
  document.getElementById('prep-modal').classList.remove('hidden');
}

function closePrepModal() {
  document.getElementById('prep-modal').classList.add('hidden');
  prepStopId = null;
}

async function envoyerPrep(corps) {
  const errEl = document.getElementById('prep-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch(`/api/stops/${prepStopId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(corps),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      errEl.textContent   = d.error || 'Erreur serveur';
      errEl.style.display = 'block';
      return;
    }
    closePrepModal();
    await loadStops();
  } catch {
    errEl.textContent   = 'Erreur réseau. Réessayez.';
    errEl.style.display = 'block';
  }
}

async function confirmPrep() {
  if (!prepStopId) return;
  const errEl = document.getElementById('prep-error');
  const saisie = document.getElementById('prep-colis').value.trim();
  const colis  = /^\d+$/.test(saisie) ? parseInt(saisie, 10) : null;
  if (colis === null) {
    errEl.textContent   = 'Le nombre de colis est obligatoire (saisissez 0 s’il n’y a rien à charger).';
    errEl.style.display = 'block';
    return;
  }
  await envoyerPrep({
    nombre_colis:   colis,
    emplacement:    document.getElementById('prep-emplacement').value.trim() || null,
    magasin_valide: true,
  });
}

async function annulerValidationPrep() {
  if (!prepStopId) return;
  await envoyerPrep({ magasin_valide: false });
}

// ── Tournée du jour ────────────────────────────────────────────
function setFilter(f) {
  activeFilter = f;

  document.querySelectorAll('.filter-bar .chip[data-filter]').forEach(c => {
    c.classList.toggle('active', c.dataset.filter === f);
  });

  renderTournee();
}

function setStatutFilter(f) {
  activeStatut = f;
  document.querySelectorAll('.filter-bar .chip[data-statut]').forEach(c => {
    c.classList.toggle('active', c.dataset.statut === f);
  });
  renderTournee();
}

function onTourneeSearch(v) {
  tourneeSearch = v;
  renderTournee();
}

function renderTournee() {
  const filtered = allStops.filter(s =>
    (activeFilter === 'ALL' || s.societe_livraison === activeFilter)
    && (activeStatut === 'ALL' || s.statut === activeStatut)
    && correspond(tourneeSearch, s.societe, s.numero_affaire, s.reference_client, s.adresse));

  const total = allStops.length;
  const done = allStops.filter(s => s.statut === 'LIVRE').length;

  document.getElementById('tournee-lead').textContent =
    `${total} stop${total > 1 ? 's' : ''} · ${done} livré${done > 1 ? 's' : ''} · Aujourd'hui`;

  const tbody = document.getElementById('tournee-tbody');

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;padding:40px;color:var(--ink-mute)">Aucun stop pour ce filtre.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(s => {
    const societeLivraison = s.societe_livraison || 'ATRIAL';

    // Colonne tournée/véhicule — selects inline avec validation manuelle
    const tourneeCell = `
      <div style="display:flex;flex-direction:column;gap:3px">
        <select id="sel-tournee-${s.id}" style="border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit;font-size:11px;color:var(--ink);cursor:pointer;max-width:140px"
          onchange="markRowChange('${s.id}','tournee',this.value)">
          <option value="">— Tournée —</option>
          <option value="ENLEVEMENT"        ${s.tournee==='ENLEVEMENT'         ?'selected':''}>Enlèvement</option>
          <option value="TOURNEE LUNDI"     ${s.tournee==='TOURNEE LUNDI'      ?'selected':''}>Tournée Lundi</option>
          <option value="MARDI T06-T83EST"  ${s.tournee==='MARDI T06-T83EST'   ?'selected':''}>Mardi T06-T83EST</option>
          <option value="MERCREDI T13"      ${s.tournee==='MERCREDI T13'        ?'selected':''}>Mercredi T13</option>
          <option value="TOURNEE JEUDI"     ${s.tournee==='TOURNEE JEUDI'      ?'selected':''}>Tournée Jeudi</option>
          <option value="VENDREDI T83 OUEST"${s.tournee==='VENDREDI T83 OUEST' ?'selected':''}>Vendredi T83 Ouest</option>
          <option value="LIVRAISON CHANTIER"${s.tournee==='LIVRAISON CHANTIER' ?'selected':''}>Livraison Chantier</option>
          <option value="TRANSPORTEUR"      ${s.tournee==='TRANSPORTEUR'        ?'selected':''}>Transporteur</option>
        </select>
        <select id="sel-vehicule-${s.id}" style="border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit;font-size:11px;color:var(--ink);cursor:pointer;max-width:140px"
          onchange="markRowChange('${s.id}','vehicule',this.value)">
          <option value="">— Véhicule —</option>
          <option value="PL" ${s.vehicule==='PL'?'selected':''}>PL — Poids lourd</option>
          <option value="VL" ${s.vehicule==='VL'?'selected':''}>VL — Véhicule léger</option>
        </select>
        <select id="sel-lieu-${s.id}" title="Lieu de livraison, affiché au livreur" style="border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit;font-size:11px;color:var(--ink);cursor:pointer;max-width:140px"
          onchange="markRowChange('${s.id}','lieu_livraison',this.value)">
          <option value="CHANTIER" ${(s.lieu_livraison||'CHANTIER')==='CHANTIER'?'selected':''}>🏗 Chantier</option>
          <option value="DEPOT"    ${s.lieu_livraison==='DEPOT'?'selected':''}>🏭 Dépôt</option>
        </select>
      </div>`;

    // Colonne magasin
    let magasinCell = '';
    if (s.magasin_valide) {
      const colis = hasColis(s) ? `${s.nombre_colis} colis` : '';
      const emp   = s.emplacement  ? s.emplacement              : '';
      const info  = [colis, emp].filter(Boolean).join(' · ');
      magasinCell = `<span style="display:inline-flex;align-items:center;gap:5px">
        <span style="width:7px;height:7px;border-radius:50%;background:#3DBE7A;flex-shrink:0"></span>
        <span style="font-size:12px;color:var(--ink-soft)">${esc(info) || 'Prêt'}${s.magasin_valide_par === 'ADV' ? ' · ADV' : ''}</span>
      </span>`;
    } else if (hasColis(s)) {
      magasinCell = `<span style="font-size:12px;color:#E8A838">En cours</span>`;
    } else {
      magasinCell = `<span style="font-size:12px;color:var(--ink-mute)">—</span>`;
    }
    // L'ADV valide (ou annule la validation) à la place du magasin
    if (!estClos(s)) {
      magasinCell += ` <button type="button" class="btn sm" onclick="openPrepModal('${s.id}')" style="padding:2px 8px;font-size:11px;margin-left:4px">${s.magasin_valide ? 'Modifier' : 'Valider'}</button>`;
    }

    // Colonne actions
    let actionsCell = '';
    if (s.statut === 'ANNULE') {
      const heure = s.annule_le
        ? ' le ' + new Date(s.annule_le).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' })
        : '';
      actionsCell = `
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="color:var(--ink-mute);font-weight:600;font-size:12px">✕ Annulé${heure}</span>
          <button onclick="changeStopStatus('${s.id}','A_LIVRER')" title="Remettre la livraison à faire"
            style="border:1px solid var(--line);background:var(--canvas);border-radius:8px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;color:var(--ink-mute);white-space:nowrap">
            ↩ Rétablir
          </button>
          <button onclick="openDeleteStopModal('${s.id}')" title="Supprimer"
            style="border:none;background:none;cursor:pointer;color:var(--ink-mute);padding:2px 4px;border-radius:6px"
            onmouseover="this.style.color='var(--danger)'" onmouseout="this.style.color='var(--ink-mute)'">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><polyline points="3 6 5 6 21 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M19 6l-1 14H6L5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M9 6V4h6v2" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
          </button>
        </div>`;
    } else if (s.statut === 'LIVRE') {
      // Heure du clic « livré » et photo du dépôt prise par le livreur
      const heure = s.livre_le
        ? ' ' + new Date(s.livre_le).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
        : '';
      const depot = (s.stop_photos || []).filter(p => p.type === 'livraison');
      const depotLink = depot.length
        ? `<a href="${esc(depot[depot.length - 1].photo_url)}" target="_blank" rel="noopener" title="Photo du dépôt prise par le livreur"
             style="font-size:12px;color:var(--turquoise);font-weight:600;text-decoration:none;white-space:nowrap">📷 Dépôt${depot.length > 1 ? ' ×' + depot.length : ''}</a>`
        : '';
      actionsCell = `
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="color:var(--success);font-weight:600;font-size:12px">✓ Livré${heure}</span>
          ${depotLink}
          <button onclick="changeStopStatus('${s.id}','A_LIVRER')" title="Annuler la livraison"
            style="border:1px solid var(--line);background:var(--canvas);border-radius:8px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;color:var(--ink-mute);white-space:nowrap">
            ↩ Annuler
          </button>
          <button onclick="openDeleteStopModal('${s.id}')" title="Supprimer"
            style="border:none;background:none;cursor:pointer;color:var(--ink-mute);padding:2px 4px;border-radius:6px"
            onmouseover="this.style.color='var(--danger)'" onmouseout="this.style.color='var(--ink-mute)'">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><polyline points="3 6 5 6 21 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M19 6l-1 14H6L5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M9 6V4h6v2" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
          </button>
        </div>`;
    } else {
      actionsCell = `
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <select style="border:1px solid var(--line);border-radius:8px;padding:4px 8px;font:inherit;font-size:12px;color:var(--ink);cursor:pointer"
            onchange="changeStopStatus('${s.id}', this.value)">
            <option value="A_LIVRER" ${s.statut === 'A_LIVRER' ? 'selected' : ''}>À livrer</option>
            <option value="EN_COURS" ${s.statut === 'EN_COURS' ? 'selected' : ''}>En cours</option>
            <option value="LIVRE">Livré</option>
            <option value="ANNULE">Annulé</option>
          </select>
          <button onclick="changeStopStatus('${s.id}','LIVRE')"
            style="background:var(--success);color:#fff;border:none;border-radius:8px;padding:4px 10px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap"
            title="Marquer comme livré">
            ✓ Livré
          </button>
          <button onclick="openAssignModal('${s.id}')" title="Modifier l'adresse, le lieu de livraison, le véhicule"
            style="border:1px solid var(--line);background:var(--canvas);border-radius:8px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;color:var(--ink-soft);white-space:nowrap">
            ✎ Modifier
          </button>
          <button onclick="openDeleteStopModal('${s.id}')" title="Supprimer"
            style="border:none;background:none;cursor:pointer;color:var(--ink-mute);padding:2px 4px;border-radius:6px"
            onmouseover="this.style.color='var(--danger)'" onmouseout="this.style.color='var(--ink-mute)'">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><polyline points="3 6 5 6 21 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M19 6l-1 14H6L5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M9 6V4h6v2" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
          </button>
        </div>`;
    }

    const dateStr = s.date_tournee
      ? new Date(s.date_tournee + 'T00:00:00').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' })
      : '—';

    return `
      <tr>
        <td class="strong">${s.ordre ?? '—'}</td>
        <td class="strong">${esc(s.societe)}${savBadge(s)}</td>
        <td class="muted" style="max-width:180px;white-space:normal;word-break:break-word;line-height:1.4">${esc(s.adresse || '—').replace(/,\s*(\d{5})/g, ',<br>$1')}${adresseBadge(s, true)}</td>
        <td class="muted">${s.numero_affaire ? esc(s.numero_affaire) : '—'}${s.reference_client ? `<div style="font-size:11px;font-weight:700;color:var(--turquoise-dark, #2E7F7F)">${esc(s.reference_client)}</div>` : ''}</td>
        <td><span class="type-badge ${societeLivraison.toLowerCase()}">${TYPE_LABEL[societeLivraison] || societeLivraison}</span></td>
        <td class="muted" style="white-space:nowrap">
          ${dateStr}
          <button onclick="openReporterModal('${s.id}','${s.date_tournee || ''}')" title="Reporter" style="border:none;background:none;cursor:pointer;color:var(--ink-mute);padding:1px 3px;border-radius:4px;vertical-align:middle" onmouseover="this.style.color='var(--turquoise)'" onmouseout="this.style.color='var(--ink-mute)'">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="18" rx="2" stroke="currentColor" stroke-width="2"/><path d="M16 2v4M8 2v4M3 10h18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </button>
        </td>
        <td>${tourneeCell}</td>
        <td>${magasinCell}</td>
        <td><span class="pill ${STATUS_CLASS[s.statut] || 'todo'}">${STATUS_LABEL[s.statut] || s.statut}</span></td>
        <td>${actionsCell}</td>
      </tr>
    `;
  }).join('');
}

async function changeStopStatus(id, newStatut) {
  // L'annulation remonte dans le suivi d'affaires : on demande confirmation.
  if (newStatut === 'ANNULE') {
    const s = allStops.find(x => x.id === id);
    const ok = confirm(`Annuler la livraison${s ? ' de ' + s.societe : ''} ?\n\nLe stop restera visible comme « Annulé » et l'annulation sera transmise au suivi d'affaires.`);
    if (!ok) { renderTournee(); return; }
  }
  try {
    const res = await fetch(`/api/stops/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statut: newStatut })
    });

    if (!res.ok) throw new Error();

    const updated = await res.json();
    const idx = allStops.findIndex(s => s.id === id);

    if (idx !== -1) {
      allStops[idx] = updated;
    }

    renderDashboard();
    renderTournee();
    renderAdvMap();
  } catch {
    alert('Erreur lors de la mise à jour.');
    await loadStops();
  }
}

function markRowChange(id, field, value) {
  if (!pendingRowChanges[id]) pendingRowChanges[id] = {};
  pendingRowChanges[id][field] = value;
  // Mettre à jour uniquement la ligne concernée sans re-render global
  const selEl = document.getElementById(`sel-tournee-${id}`);
  if (!selEl) return;
  const row = selEl.closest('tr');
  if (!row) return;
  // Surligner la ligne
  row.style.background    = 'rgba(75,191,191,.07)';
  row.style.outline       = '2px solid var(--turquoise)';
  row.style.outlineOffset = '-1px';
  // Remplacer le contenu de la cellule actions (dernière td)
  const tds = row.querySelectorAll('td');
  const actionsTd = tds[tds.length - 1];
  if (actionsTd) {
    actionsTd.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px">
        <button onclick="saveRowChanges('${id}')" style="background:var(--turquoise);color:#fff;border:none;border-radius:8px;padding:4px 10px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap">💾 Sauvegarder</button>
        <button onclick="openDeleteStopModal('${id}')" title="Supprimer"
          style="border:none;background:none;cursor:pointer;color:var(--ink-mute);padding:2px 4px;border-radius:6px"
          onmouseover="this.style.color='var(--danger)'" onmouseout="this.style.color='var(--ink-mute)'">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><polyline points="3 6 5 6 21 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M19 6l-1 14H6L5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M9 6V4h6v2" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
        </button>
      </div>`;
  }
}

async function saveRowChanges(id) {
  const changes = pendingRowChanges[id];
  if (!changes || !Object.keys(changes).length) return;

  const body = { ...changes };

  // Déduire societe_livraison depuis tournee si changé
  if (changes.tournee !== undefined) {
    if (changes.tournee === 'ENLEVEMENT')        body.societe_livraison = 'ENLEVEMENT';
    else if (changes.tournee === 'TRANSPORTEUR') body.societe_livraison = 'TRANSPORTEUR';
    else if (changes.tournee)                    body.societe_livraison = 'ATRIAL';
  }

  try {
    const res = await fetch(`/api/stops/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error();
    const updated = await res.json();
    const idx = allStops.findIndex(s => s.id === id);
    if (idx !== -1) allStops[idx] = { ...updated, stop_photos: allStops[idx]?.stop_photos || [] };
    delete pendingRowChanges[id];
    renderDashboard();
    renderTournee();
  } catch {
    alert('Erreur lors de la sauvegarde. Réessayez.');
    await loadStops();
  }
}

async function updateStopField(id, field, value) {
  try {
    const body = { [field]: value || null };
    if (field === 'tournee') {
      if (value === 'ENLEVEMENT')   body.societe_livraison = 'ENLEVEMENT';
      else if (value === 'TRANSPORTEUR') body.societe_livraison = 'TRANSPORTEUR';
      else if (value)               body.societe_livraison = 'ATRIAL';
    }
    const res = await fetch(`/api/stops/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error();
    const updated = await res.json();
    const idx = allStops.findIndex(s => s.id === id);
    if (idx !== -1) allStops[idx] = updated;
    renderDashboard();
    renderTournee();
  } catch {
    alert('Erreur lors de la mise à jour. Réessayez.');
    await loadStops();
  }
}

// ── Nouvelle livraison ADV ────────────────────────────────────
// Saisie en cours gardée après une fermeture involontaire (clic sur le fond,
// touche Échap) : voir « Fermeture générique des modals ».
let nsBrouillon = false;

// garderBrouillon : vrai pour le bouton « Nouvelle livraison », qui rouvre le
// formulaire tel qu'il a été laissé s'il s'est fermé par accident.
function openNewStopModal(garderBrouillon) {
  const modal = document.getElementById('new-stop-modal');
  modal.classList.remove('hidden');
  const reprise = garderBrouillon === true && nsBrouillon;
  nsBrouillon = false;
  if (reprise) return;
  modal.querySelector('.modal').scrollTop = 0;
  document.getElementById('ns-societe').value         = '';
  document.getElementById('ns-adresse').value         = '';
  document.getElementById('ns-telephone').value       = '';
  document.getElementById('ns-affaire').value         = '';
  document.getElementById('ns-type').value            = 'ATRIAL';
  document.getElementById('ns-tournee').value         = '';
  document.getElementById('ns-vehicule').value        = 'PL';
  cocherRadio('ns-lieu', 'CHANTIER');
  document.getElementById('ns-type-produit').value    = '';
  document.getElementById('ns-reference-client').value = '';
  document.getElementById('ns-groupe-livraison').value = '';
  document.getElementById('ns-date-tournee').value     = new Date().toISOString().split('T')[0];
  document.getElementById('modal-error').style.display = 'none';
  clearArcChoisi();
  document.getElementById('ns-arc-recherche').value = '';
  document.getElementById('ns-arc-resultats').classList.add('hidden');
  document.getElementById('ns-sav').checked = false;
  document.getElementById('ns-commentaire').value = '';
  onNsSavChange();
  onNsTypeChange();
}

function closeNewStopModal() {
  nsBrouillon = false;
  document.getElementById('new-stop-modal').classList.add('hidden');
}

// ── Choix de la commande ARC ───────────────────────────────────
// La commande vient de arc_commandes (alimentée chaque nuit par le script).
// Le choix pré-remplit le stop ; l'ADV corrige ensuite ce qu'elle veut,
// l'adresse de livraison en premier lieu.
let arcRechercheTimer = null;
let arcResultats      = [];

// Date de sortie d'une commande : le report saisi dans le suivi d'affaires
// (date_sortie_suivi) l'emporte sur la date imprimée sur l'ARC.
// Mode de livraison d'une commande : celui choisi dans le suivi d'affaires
// (mode_livraison_suivi) l'emporte sur celui de l'ARC.
function modeArc(c) { return (c && (c.mode_livraison_suivi || c.mode_livraison)) || ''; }
function dateSortieArc(c) { return (c && (c.date_sortie_suivi || c.date_livraison_prevue)) || ''; }

// Libellé affiché pour arc_commandes.mode_livraison (= stops.societe_livraison)
const MODES_ARC = {
  ATRIAL:       'livraison Atrial',
  ENLEVEMENT:   'enlèvement client',
  TRANSPORTEUR: 'départ usine transporteur',
};

function onArcRechercheInput() {
  clearTimeout(arcRechercheTimer);
  const q = document.getElementById('ns-arc-recherche').value.trim();
  if (q.length < 2) {
    document.getElementById('ns-arc-resultats').classList.add('hidden');
    return;
  }
  arcRechercheTimer = setTimeout(() => rechercheArc(q), 250);
}

async function rechercheArc(q) {
  const box = document.getElementById('ns-arc-resultats');
  try {
    const res = await fetch(`/api/stops?arc=search&q=${encodeURIComponent(q)}`);
    if (!res.ok) throw new Error();
    arcResultats = await res.json();
  } catch {
    arcResultats = [];
  }
  if (!arcResultats.length) {
    box.innerHTML = `<div style="padding:10px 12px;color:var(--ink-mute);font-size:13px">Aucune commande ARC ne correspond</div>`;
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = arcResultats.map((c, i) => `
    <div onclick="choisirArc(${i})"
         style="padding:9px 12px;cursor:pointer;border-bottom:1px solid var(--line-soft);font-size:13px"
         onmouseover="this.style.background='var(--line-soft)'" onmouseout="this.style.background=''">
      <div style="display:flex;justify-content:space-between;gap:8px">
        <strong>${esc(c.societe || '—')}</strong>
        <span class="muted">${esc(c.numero_document || '')}</span>
      </div>
      <div class="muted" style="font-size:12px">
        ${esc(c.reference || '')}${c.gamme ? ` · ${esc(c.gamme)}` : ''}${c.ville ? ` · ${esc(c.ville)}` : ''}${c.date_document ? ` · ${fmtDateFr(c.date_document)}` : ''}
        ${c.deja_stop ? '<span style="color:#A14444"> · déjà un stop</span>' : ''}
      </div>
    </div>`).join('');
  box.classList.remove('hidden');
}

let arcChoisi = null;   // commande choisie dans « Nouvelle livraison »

function choisirArc(i) {
  if (arcResultats[i]) appliquerArc(arcResultats[i]);
}

function appliquerArc(c) {
  arcChoisi = c;
  document.getElementById('ns-arc-reference').value = c.reference_complete;
  document.getElementById('ns-arc-recherche').value = '';
  document.getElementById('ns-arc-resultats').classList.add('hidden');

  // SAV : la commande n'est que l'affaire d'origine. On reprend le client et
  // ses coordonnées ; ni le numéro (le champ sert au n° de facture), ni le
  // mode, ni la date, ni le règlement de la commande.
  if (document.getElementById('ns-sav').checked) {
    const adresseSav = String(c.adresse_livraison || '').trim()
      || [c.adresse_facturation, [c.code_postal, c.ville].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    document.getElementById('ns-societe').value   = c.societe || '';
    document.getElementById('ns-adresse').value   = adresseSav;
    document.getElementById('ns-telephone').value = String(c.telephone_livraison || '').trim() || c.mobile_client || c.telephone_client || '';
    // La référence du chantier n'est pas recopiée : le planning la lit sur
    // l'affaire d'origine, et le suivi d'affaires rapproche les livraisons des
    // commandes par cette référence (il prendrait le SAV pour la commande).
    afficherArcChoisi();
    return;
  }

  // Pré-remplissage : l'adresse de livraison de la commande (ProDevis, suivi
  // d'affaires) quand elle existe ; sinon celle de facturation, que l'ADV
  // corrige si le chantier est ailleurs.
  const adresse = String(c.adresse_livraison || '').trim()
    || [c.adresse_facturation, [c.code_postal, c.ville].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  document.getElementById('ns-societe').value   = c.societe || '';
  document.getElementById('ns-adresse').value   = adresse;
  document.getElementById('ns-telephone').value = String(c.telephone_livraison || '').trim() || c.mobile_client || c.telephone_client || '';
  document.getElementById('ns-affaire').value   = c.numero_document || '';
  if (['PVC', 'ALU', 'MIXTE'].includes(c.gamme)) document.getElementById('ns-type-produit').value = c.gamme;
  // La référence de l'ARC (« GALLO ») relie entre eux les stops PVC et ALU du même client
  if (!document.getElementById('ns-reference-client').value) {
    document.getElementById('ns-reference-client').value = c.reference || '';
  }

  // Mode de livraison : lu sur le libellé de la date de l'ARC (« Date de
  // livraison » / « Date d'enlèvement » / « Date de départ usine »).
  // Enlèvement et transporteur ont leur propre tournée ; pour ATRIAL, le jour
  // de tournée reste au choix de l'ADV.
  if (MODES_ARC[modeArc(c)]) {
    const tourneeEl = document.getElementById('ns-tournee');
    document.getElementById('ns-type').value = modeArc(c);
    if (modeArc(c) !== 'ATRIAL') tourneeEl.value = modeArc(c);
    else if (['ENLEVEMENT', 'TRANSPORTEUR'].includes(tourneeEl.value)) tourneeEl.value = '';
  }
  if (dateSortieArc(c)) {
    document.getElementById('ns-date-tournee').value = dateSortieArc(c).slice(0, 10);
  }

  const reglement = c.acompte_present === 'oui'
    ? `acompte ${c.montant_acompte != null ? fmtEuro(c.montant_acompte) : (c.taux_acompte != null ? c.taux_acompte + ' %' : 'oui')}`
      + (c.montant_solde != null ? ` · reste dû ${fmtEuro(c.montant_solde)}` : '')
    : 'sans acompte';
  const mode = MODES_ARC[modeArc(c)]
    ? `${MODES_ARC[modeArc(c)]}${dateSortieArc(c) ? ' le ' + fmtDateFr(dateSortieArc(c)) : ''} · `
    : '';
  document.getElementById('ns-arc-choisi-texte').innerHTML =
    `<strong>${esc(c.reference_complete)}</strong> <span class="muted">— ${esc(mode + reglement)}</span>`;
  document.getElementById('ns-arc-choisi').classList.remove('hidden');
}

// Rappel de la commande choisie, en mode SAV : l'affaire d'origine, sans règlement.
function afficherArcChoisi() {
  if (!arcChoisi) return;
  document.getElementById('ns-arc-choisi-texte').innerHTML =
    `<strong>${esc(arcChoisi.reference_complete)}</strong> <span class="muted">— affaire d'origine du SAV</span>`;
  document.getElementById('ns-arc-choisi').classList.remove('hidden');
}

function clearArcChoisi() {
  arcChoisi = null;
  document.getElementById('ns-arc-reference').value = '';
  document.getElementById('ns-arc-choisi').classList.add('hidden');
  document.getElementById('ns-arc-choisi-texte').textContent = '';
}

// ── Historique ─────────────────────────────────────────────────
// Recherche dans tous les stops, toutes dates confondues, pour retrouver
// une livraison passée et ses photos (réclamation client, preuve de dépôt).
let historiqueQuery   = '';
let historiqueStops   = [];
let historiqueMax     = 50;
let historiqueCharge  = false;
let historiqueTimer   = null;
let historiqueRequete = 0; // n° de la dernière requête partie : les réponses plus anciennes sont ignorées

function onHistoriqueSearch(v) {
  historiqueQuery = v;
  clearTimeout(historiqueTimer);
  historiqueTimer = setTimeout(chargerHistorique, 300);
}

async function chargerHistorique() {
  const q   = historiqueQuery.trim();
  const num = ++historiqueRequete;
  const info = document.getElementById('hist-search-info');
  if (info) info.textContent = 'Recherche…';
  try {
    const res = await fetch(`/api/stops?historique=search&q=${encodeURIComponent(q)}`);
    if (res.status === 401) { window.location.href = '/'; return; }
    if (!res.ok) throw new Error(await res.text());
    const d = await res.json();
    if (num !== historiqueRequete) return; // une recherche plus récente est partie depuis
    historiqueStops  = d.stops || [];
    historiqueMax    = d.max || historiqueMax;
    historiqueCharge = true;
    renderHistorique();
  } catch (e) {
    console.error('Erreur historique:', e);
    if (info) info.textContent = 'Erreur de chargement';
  }
}

function renderHistorique() {
  const tbody = document.getElementById('historique-tbody');
  const info  = document.getElementById('hist-search-info');
  const q = historiqueQuery.trim();

  if (info) {
    info.textContent = q
      ? (historiqueStops.length >= historiqueMax
          ? `${historiqueMax} premiers résultats · affinez la recherche`
          : `${historiqueStops.length} résultat(s)`)
      : `Dernières livraisons effectuées · ${historiqueStops.length}`;
  }

  if (!historiqueStops.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--ink-mute);padding:32px 0">${q ? 'Aucune livraison ne correspond' : 'Aucune livraison enregistrée'}</td></tr>`;
    return;
  }

  tbody.innerHTML = historiqueStops.map(s => {
    const sl = s.societe_livraison || 'ATRIAL';
    const photos = s.nb_photos
      ? `<span title="${s.nb_depot} photo(s) de dépôt · ${s.nb_colissage} de colissage" style="font-weight:600;color:var(--turquoise);white-space:nowrap">📷 ${s.nb_photos}</span>`
      : '<span class="muted">—</span>';
    return `
      <tr class="hist-row" onclick="ouvrirFicheHistorique('${s.id}')" title="Voir la fiche et les photos">
        <td>
          <div class="strong">${esc(s.societe)}</div>
          ${s.reference_client ? `<div class="muted" style="font-size:11.5px">Réf. ${esc(s.reference_client)}</div>` : ''}
        </td>
        <td class="muted" style="max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${esc(s.adresse)}">${esc(s.adresse)}</td>
        <td>${s.numero_affaire ? esc(s.numero_affaire) : '<span class="muted">—</span>'}</td>
        <td style="white-space:nowrap">${s.date_tournee ? fmtDateFr(s.date_tournee) : '<span class="muted">Sans date</span>'}</td>
        <td>
          <span class="type-badge ${sl.toLowerCase()}">${TYPE_LABEL[sl] || sl}</span>
          ${s.tournee ? `<div class="muted" style="font-size:11px;margin-top:3px">${esc(s.tournee)}</div>` : ''}
        </td>
        <td><span class="pill ${STATUS_CLASS[s.statut] || 'todo'}">${STATUS_LABEL[s.statut] || s.statut}</span></td>
        <td>${photos}</td>
      </tr>`;
  }).join('');
}

async function ouvrirFicheHistorique(id) {
  const modal = document.getElementById('historique-modal');
  const el    = document.getElementById('historique-fiche');
  el.innerHTML = '<div style="color:var(--ink-mute);font-size:13px;text-align:center;padding:32px 0">Chargement…</div>';
  modal.classList.remove('hidden');
  try {
    const res = await fetch(`/api/stops?historique=stop&id=${encodeURIComponent(id)}`);
    if (res.status === 401) { window.location.href = '/'; return; }
    if (!res.ok) throw new Error(await res.text());
    el.innerHTML = ficheHistoriqueHTML(await res.json());
  } catch (e) {
    console.error('Erreur fiche historique:', e);
    el.innerHTML = '<div style="background:var(--danger-soft);color:#A14444;border-radius:10px;padding:10px 14px;font-size:13px">Impossible de charger cette livraison. Réessayez dans un instant.</div>';
  }
}

function closeHistoriqueModal() {
  document.getElementById('historique-modal').classList.add('hidden');
}

function fmtDateHeureFr(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function ficheHistoriqueHTML(s) {
  const arc = s.arc || {};
  const sl  = s.societe_livraison || 'ATRIAL';
  const champ = (label, valeur, large) => valeur
    ? `<div${large ? ' class="large"' : ''}><div class="fl">${label}</div><div class="fv">${valeur}</div></div>`
    : '';

  // Statut et livraison
  const statut = `<span class="pill ${STATUS_CLASS[s.statut] || 'todo'}">${STATUS_LABEL[s.statut] || s.statut}</span>`
    + (s.livre_le ? ` <span class="muted" style="font-size:12px">le ${fmtDateHeureFr(s.livre_le)}</span>` : '')
    + (s.statut === 'LIVRE' && s.livre_par_suivi_le ? ' <span class="muted" style="font-size:12px" title="Affaire passée « Livrée » dans le suivi d\'affaires : le stop s\'est fermé seul, à la date du suivi">· d\'après le suivi d\'affaires</span>' : '')
    + (s.statut === 'ANNULE' && s.annule_le ? ` <span class="muted" style="font-size:12px">le ${fmtDateHeureFr(s.annule_le)}</span>` : '');
  const tournee = [s.tournee, s.vehicule, s.lieu_livraison === 'DEPOT' ? 'Dépôt du client' : (s.lieu_livraison === 'CHANTIER' ? 'Chantier' : '')]
    .filter(Boolean).map(esc).join(' · ');

  // Magasin
  const magasin = s.magasin_valide
    ? `Préparation validée${s.magasin_valide_at ? ' le ' + fmtDateHeureFr(s.magasin_valide_at) : ''}${QUI_VALIDE[s.magasin_valide_par] ? ' par ' + QUI_VALIDE[s.magasin_valide_par] : ''}`
    : 'Préparation non validée';
  const colis = [
    hasColis(s) ? `${s.nombre_colis} colis préparés` : '',
    s.colis_livres !== null && s.colis_livres !== undefined ? `${s.colis_livres} colis livrés` : '',
    s.emplacement ? `Emplacement ${esc(s.emplacement)}` : '',
  ].filter(Boolean).join(' · ');

  // Contact : le stop d'abord, l'ARC ensuite
  const telephone = s.telephone || arc.telephone_livraison || arc.mobile_client || arc.telephone_client;
  const commande  = arc.numero_document
    ? `${esc(arc.numero_document)}${arc.reference ? ' · ' + esc(arc.reference) : ''}${arc.date_document ? ' · ARC du ' + fmtDateFr(arc.date_document) : ''}`
    : (s.arc_reference ? esc(s.arc_reference) : '');

  // Photos
  const photos = s.stop_photos || [];
  const tuile = (p, titre) => `
    <div class="photo-tile">
      <a href="${esc(p.photo_url)}" target="_blank" rel="noopener" title="Ouvrir en grand">
        <img src="${esc(p.photo_url)}" alt="${titre}" loading="lazy">
      </a>
      <div class="photo-meta">
        <span>${fmtDateHeureFr(p.created_at)}</span>
        <a class="btn sm" href="${esc(p.url_telechargement || p.photo_url)}" download title="Enregistrer la photo pour la joindre à un mail">Télécharger</a>
      </div>
    </div>`;
  const groupe = (type, titre, vide) => {
    const liste = photos.filter(p => (type === 'livraison') === (p.type === 'livraison'));
    return `<h3 class="fiche-h3">${titre} <span class="muted" style="font-weight:600">· ${liste.length}</span></h3>`
      + (liste.length
          ? `<div class="photos-grid">${liste.map(p => tuile(p, titre)).join('')}</div>`
          : `<p class="muted" style="font-size:12.5px;margin:0">${vide}</p>`);
  };

  return `
    <h2>${esc(s.societe)}</h2>
    <div class="modal-sub" style="margin-bottom:0">
      ${s.numero_affaire ? `N° ${esc(s.numero_affaire)} · ` : ''}
      ${s.reference_client ? `Réf. <b>${esc(s.reference_client)}</b> · ` : ''}
      <span class="type-badge ${sl.toLowerCase()}">${TYPE_LABEL[sl] || sl}</span>
      ${s.origine === 'auto_fini' ? ' · <span title="Créé automatiquement quand l\'affaire est passée « fini » dans le suivi d\'affaires">Affaire finie</span>' : ''}
    </div>

    <div class="fiche-grid">
      ${champ('Adresse livrée', esc(s.adresse), true)}
      ${champ('Contact', esc(arc.contact))}
      ${champ('Téléphone', telephone ? `<a href="tel:${esc(String(telephone).replace(/\s/g, ''))}" style="color:var(--turquoise);font-weight:600;text-decoration:none">${esc(telephone)}</a>` : '')}
      ${champ('Date de tournée', s.date_tournee ? fmtDateFr(s.date_tournee) : 'Sans date')}
      ${champ('Tournée', tournee)}
      ${champ('Statut', statut)}
      ${champ('Magasin', magasin)}
      ${champ('Colis', colis)}
      ${champ('Commande ARC', commande, true)}
      ${champ('SAV de l\'affaire', s.sav && s.affaire_origine ? esc(s.affaire_origine.numero_document || s.affaire_origine.reference_complete) + (s.affaire_origine.reference ? ' · ' + esc(s.affaire_origine.reference) : '') : '', true)}
      ${champ('Gamme', esc(arc.gamme))}
      ${champ('Livraison prévue sur l\'ARC', arc.date_livraison_prevue ? fmtDateFr(arc.date_livraison_prevue) + (arc.mode_livraison ? ' · ' + esc(arc.mode_livraison) : '') : '')}
      ${champ('Mode choisi dans le suivi', arc.mode_livraison_suivi ? esc(MODES_ARC[arc.mode_livraison_suivi] || arc.mode_livraison_suivi) : '')}
      ${champ('Date corrigée dans le suivi', arc.date_sortie_suivi ? fmtDateFr(arc.date_sortie_suivi) : '')}
      ${champ('Commentaire ADV', esc(s.commentaire_adv), true)}
      ${champ('Commentaire magasin', esc(s.commentaire_magasin), true)}
    </div>

    ${groupe('livraison', 'Photos du dépôt', 'Aucune photo de dépôt. Le livreur n\'en a pas prise, ou la livraison est antérieure à la mise en place des photos.')}
    ${groupe('colissage', 'Photos du colissage', 'Aucune photo de colissage.')}

    <p class="muted" style="font-size:12px;margin:18px 0 0">
      Pour envoyer une photo à un client, cliquez sur « Télécharger » et joignez le fichier à votre mail.
      Les liens d'aperçu sont temporaires : ne les copiez pas dans un message.
    </p>`;
}

function fmtEuro(n) {
  return Number(n).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
}

function fmtDateFr(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

// Fermer la liste de résultats en cliquant ailleurs
document.addEventListener('click', e => {
  if (!e.target.closest('#ns-arc-recherche') && !e.target.closest('#ns-arc-resultats')) {
    const box = document.getElementById('ns-arc-resultats');
    if (box) box.classList.add('hidden');
  }
});

function onNsTourneeChange() {
  const tournee = document.getElementById('ns-tournee').value;
  const typeEl  = document.getElementById('ns-type');
  if (tournee === 'ENLEVEMENT')   typeEl.value = 'ENLEVEMENT';
  else if (tournee === 'TRANSPORTEUR') typeEl.value = 'TRANSPORTEUR';
  else if (tournee)               typeEl.value = 'ATRIAL';
  onNsTypeChange();
}

// Type choisi : la tournée et le véhicule ne se choisissent que pour une
// livraison ATRIAL. Pour un enlèvement ou un transporteur, ils sont grisés
// (demande de Michel, 30/11/2026) ; la tournée porte alors le nom du type.
function onNsTypeChange() {
  const type      = document.getElementById('ns-type').value;
  const tourneeEl = document.getElementById('ns-tournee');
  const vehiculeEl = document.getElementById('ns-vehicule');
  const atrial = type === 'ATRIAL';
  if (!atrial) tourneeEl.value = type;
  else if (['ENLEVEMENT', 'TRANSPORTEUR'].includes(tourneeEl.value)) tourneeEl.value = '';
  [tourneeEl, vehiculeEl].forEach(el => {
    el.disabled = !atrial;
    el.style.opacity = atrial ? '' : '.45';
    el.style.cursor = atrial ? '' : 'not-allowed';
    el.title = atrial ? '' : 'Sans objet pour un enlèvement ou un transporteur';
  });
}

// Case « Livraison SAV » : la commande choisie devient l'affaire d'origine du
// SAV (facultative). Le champ du numéro sert alors au n° de facture Prodevis :
// le numéro de l'affaire, repris de la commande, en est retiré.
function onNsSavChange() {
  const sav = document.getElementById('ns-sav').checked;
  document.getElementById('ns-arc-label').textContent = sav ? 'Affaire d\'origine (facultatif)' : 'Commande ARC';
  document.getElementById('ns-affaire-label').textContent = sav ? 'N° de facture' : 'N° Affaire';
  const affaire = document.getElementById('ns-affaire');
  affaire.placeholder = sav ? 'Prodevis (facultatif)' : '2026-XXX';
  if (arcChoisi) {
    if (sav) {
      if (affaire.value.trim() === String(arcChoisi.numero_document || '').trim()) affaire.value = '';
      const refClient = document.getElementById('ns-reference-client');
      if (refClient.value.trim() === String(arcChoisi.reference || '').trim()) refClient.value = '';
      afficherArcChoisi();
    } else {
      appliquerArc(arcChoisi);
    }
  }
}

async function createStop() {
  const societe           = document.getElementById('ns-societe').value.trim();
  const adresse           = document.getElementById('ns-adresse').value.trim();
  const telephone         = document.getElementById('ns-telephone').value.trim();
  const affaire           = document.getElementById('ns-affaire').value.trim();
  const societe_livraison = document.getElementById('ns-type').value;
  const tournee           = document.getElementById('ns-tournee').value;
  // Le véhicule ne concerne qu'une livraison ATRIAL (champ grisé sinon)
  const vehicule          = societe_livraison === 'ATRIAL' ? document.getElementById('ns-vehicule').value : null;
  const commentaire       = document.getElementById('ns-commentaire').value.trim();
  const lieu_livraison    = lireRadio('ns-lieu', 'CHANTIER');
  const type_produit      = document.getElementById('ns-type-produit').value || null;
  const reference_client  = document.getElementById('ns-reference-client').value.trim() || null;
  const groupe_livraison  = document.getElementById('ns-groupe-livraison').value.trim() || null;
  const date_tournee      = document.getElementById('ns-date-tournee').value || new Date().toISOString().split('T')[0];
  const errEl             = document.getElementById('modal-error');

  errEl.style.display = 'none';

  if (!societe || !adresse) {
    errEl.textContent = 'La société et l\'adresse sont obligatoires.';
    errEl.style.display = 'block';
    return;
  }
  if (!tournee) {
    errEl.textContent = 'La tournée est obligatoire.';
    errEl.style.display = 'block';
    return;
  }
  if (societe_livraison === 'ATRIAL' && !vehicule) {
    errEl.textContent = 'Le véhicule est obligatoire.';
    errEl.style.display = 'block';
    return;
  }

  try {
    const res = await fetch('/api/stops', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        societe,
        adresse,
        telephone:        telephone       || null,
        numero_affaire:   affaire         || null,
        societe_livraison,
        tournee,
        vehicule,
        lieu_livraison,
        type_produit,
        reference_client,
        groupe_livraison,
        date_tournee,
        arc_reference:    document.getElementById('ns-arc-reference').value || null,
        sav:              document.getElementById('ns-sav').checked,
        commentaire:      commentaire || null,
      })
    });

    if (!res.ok) {
      const d = await res.json();
      errEl.textContent = d.error || 'Erreur serveur';
      errEl.style.display = 'block';
      return;
    }

    closeNewStopModal();
    await loadStops();
  } catch {
    errEl.textContent = 'Erreur réseau. Réessayez.';
    errEl.style.display = 'block';
  }
}

// ── Leaflet Map ADV ────────────────────────────────────────────
function renderAdvMap() {
  const located = allStops.filter(s => s.latitude && s.longitude);

  const defaultCenter = [43.3, 5.9];
  const defaultZoom   = 10;

  if (!advMap) {
    advMap = L.map('adv-map', { zoomControl: true }).setView(defaultCenter, defaultZoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap',
      maxZoom: 18,
    }).addTo(advMap);
  }

  if (window._advMarkers) {
    window._advMarkers.forEach(m => advMap.removeLayer(m));
  }
  window._advMarkers = [];

  if (!located.length) return;

  const bounds = [];

  located.forEach((s, i) => {
    const color = { LIVRE: '#3DBE7A', EN_COURS: '#F2A93B', A_LIVRER: '#9AA3AD', ANNULE: '#C7CDD3' }[s.statut] || '#9AA3AD';
    const label = String(s.ordre ?? i + 1);

    const icon = L.divIcon({
      className: '',
      html: `<div style="width:26px;height:26px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:#fff">${label}</div>`,
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    });

    const m = L.marker([s.latitude, s.longitude], { icon, title: s.societe }).addTo(advMap);
    m.bindPopup(`<b>${s.societe}</b><br>${s.adresse}`);
    window._advMarkers.push(m);
    bounds.push([s.latitude, s.longitude]);
  });

  if (bounds.length > 1) {
    advMap.fitBounds(bounds, { padding: [20, 20] });
  } else if (bounds.length === 1) {
    advMap.setView(bounds[0], 13);
  }
}

// ── Fermeture générique des modals ────────────────────────────
// Croix (dans le HTML) + clic sur le fond + touche Échap : une modale
// ouverte par erreur ne doit jamais rester bloquée à l'écran.
//
// Le clic sur le fond ne ferme que s'il a COMMENCÉ sur le fond : sélectionner
// un texte à la souris en relâchant hors du cadre produisait un « clic » sur
// le fond, qui fermait le formulaire en pleine saisie.
let fondAppuye = null;
document.addEventListener('mousedown', (e) => {
  fondAppuye = e.target.classList?.contains('modal-overlay') ? e.target : null;
});

// Fermeture involontaire (fond, Échap) : la saisie de « Nouvelle livraison »
// est gardée, la réouverture la retrouve. Seuls Annuler, la croix et
// l'enregistrement la vident.
function fermerParAccident(el) {
  if (el.id === 'new-stop-modal' && !el.classList.contains('hidden')) nsBrouillon = true;
  el.classList.add('hidden');
}

document.addEventListener('click', (e) => {
  if (e.target.classList?.contains('modal-overlay') && fondAppuye === e.target) {
    fermerParAccident(e.target);
  }
  fondAppuye = null;
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Dans une liste déroulante ou un sélecteur de date, Échap referme la liste,
  // pas le formulaire.
  if (e.target.matches?.('select, input[type="date"]')) return;
  document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(fermerParAccident);
});

// ── Logout ────────────────────────────────────────────────────
async function logout() {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/';
}

// ── Utils ──────────────────────────────────────────────────────
function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Boot ───────────────────────────────────────────────────────
init();

/* ── Gestion des livraisons ─────────────────────────────────────────────
   Tous les stops d'une journée, quelle qu'elle soit, avec une fiche de
   correction. Sert notamment à passer « livré » un stop que le livreur a
   oublié de valider, à sa date et son heure réelles (c'est ce « Livré le »
   qui part dans le suivi d'affaires). */
let stopsDate = [];          // stops de la journée affichée
let sdStopId = null;         // stop ouvert dans la fiche
let sdInitial = {};          // valeurs de la fiche à l'ouverture

// Date du jour en heure locale (AAAA-MM-JJ)
function sdAujourdhui() {
  return versChampLocalSD(new Date()).slice(0, 10);
}

// Valeur d'un champ datetime-local (heure locale du navigateur, à la minute)
function versChampLocalSD(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function ouvrirStopsDate() {
  const inp = document.getElementById('sd-date');
  if (!inp.value) inp.value = sdAujourdhui();
  chargerStopsDate();
}

async function chargerStopsDate() {
  const date = document.getElementById('sd-date').value;
  if (!date) return;
  document.getElementById('sd-lead').textContent = 'Chargement…';
  try {
    const res = await fetch(`/api/stops?date=${encodeURIComponent(date)}`);
    if (res.status === 401) { window.location.href = '/'; return; }
    if (!res.ok) throw new Error();
    stopsDate = await res.json();
    afficherStopsDate();
  } catch {
    document.getElementById('sd-lead').textContent = 'Erreur de chargement. Réessayez.';
  }
}

function afficherStopsDate() {
  const date = document.getElementById('sd-date').value;
  const jour = date
    ? new Date(date + 'T00:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    : '';
  const n = stopsDate.length;
  const livres = stopsDate.filter(s => s.statut === 'LIVRE').length;
  document.getElementById('sd-lead').textContent =
    `${n} stop${n > 1 ? 's' : ''} · ${livres} livré${livres > 1 ? 's' : ''} · ${jour}`;

  const tbody = document.getElementById('sd-tbody');
  if (!n) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;padding:40px;color:var(--ink-mute)">Aucun stop ce jour.</td></tr>';
    return;
  }
  tbody.innerHTML = stopsDate.map((s, i) => {
    const sl = s.societe_livraison || 'ATRIAL';
    return `
    <tr>
      <td class="muted">${i + 1}</td>
      <td class="strong">${esc(s.societe)}${savBadge(s)}</td>
      <td class="muted">${s.numero_affaire ? esc(s.numero_affaire) : '—'}${s.reference_client ? `<div style="font-size:11px;font-weight:700;color:var(--turquoise-dark, #2E7F7F)">${esc(s.reference_client)}</div>` : ''}</td>
      <td><span class="type-badge ${sl.toLowerCase()}">${TYPE_LABEL[sl] || sl}</span></td>
      <td class="muted">${esc(s.tournee || '—')}</td>
      <td><span class="pill ${STATUS_CLASS[s.statut] || 'todo'}">${STATUS_LABEL[s.statut] || s.statut}</span></td>
      <td class="muted" style="white-space:nowrap">${s.livre_le ? fmtDateHeureFr(s.livre_le) : '—'}</td>
      <td>${s.magasin_valide ? '✅' : '—'}</td>
      <td><button class="btn sm" onclick="ouvrirStopDate('${s.id}')">✎ Modifier</button></td>
    </tr>`;
  }).join('');
}

// Valeurs de la fiche, telles qu'elles seront comparées à l'enregistrement
function lireFicheStopDate() {
  const v = id => document.getElementById(id).value;
  return {
    societe:          v('sd-societe').trim(),
    adresse:          v('sd-adresse').trim(),
    telephone:        v('sd-telephone').trim(),
    date_tournee:     v('sd-date-tournee'),
    statut:           v('sd-statut'),
    livre_le:         v('sd-livre-le'),
    tournee:          v('sd-tournee'),
    vehicule:         v('sd-vehicule'),
    type_produit:     v('sd-type-produit'),
    reference_client: v('sd-reference-client').trim(),
    groupe_livraison: v('sd-groupe').trim(),
    sav:              document.getElementById('sd-sav').checked,
  };
}

function ouvrirStopDate(id) {
  const s = stopsDate.find(x => x.id === id);
  if (!s) return;
  sdStopId = id;
  document.getElementById('sd-desc').textContent = `${s.societe} — ${s.numero_affaire || 'sans affaire'}`;
  document.getElementById('sd-error').style.display = 'none';

  const set = (el, val) => { document.getElementById(el).value = val; };
  set('sd-societe', s.societe || '');
  set('sd-adresse', s.adresse || '');
  set('sd-telephone', s.telephone || '');
  set('sd-date-tournee', s.date_tournee ? s.date_tournee.slice(0, 10) : '');
  set('sd-statut', s.statut || 'A_LIVRER');
  set('sd-livre-le', s.livre_le ? versChampLocalSD(new Date(s.livre_le)) : '');
  set('sd-tournee', s.tournee || '');
  set('sd-vehicule', s.vehicule || '');
  set('sd-type-produit', s.type_produit || '');
  set('sd-reference-client', s.reference_client || '');
  set('sd-groupe', s.groupe_livraison || '');
  document.getElementById('sd-sav').checked = !!s.sav;

  // Photographie de la fiche avant toute proposition automatique : seul ce
  // qui en diffère à l'enregistrement est envoyé au serveur.
  sdInitial = lireFicheStopDate();
  majChampLivreLeSD();
  document.getElementById('sd-modal').classList.remove('hidden');
}

// Affiche « Livré le » quand le statut est « Livré ». Pour un stop d'une
// journée passée pas encore livré, propose le jour de la tournée (oubli du
// livreur) : l'heure reste à ajuster.
function majChampLivreLeSD() {
  const livre = document.getElementById('sd-statut').value === 'LIVRE';
  const champ = document.getElementById('sd-livre-le');
  document.getElementById('sd-livre-le-bloc').style.visibility = livre ? 'visible' : 'hidden';
  document.getElementById('sd-livre-le-aide').style.display = livre ? 'block' : 'none';
  champ.max = versChampLocalSD(new Date());
  if (!livre || champ.value) return;
  const s = stopsDate.find(x => x.id === sdStopId);
  const jour = s && s.date_tournee ? s.date_tournee.slice(0, 10) : '';
  const maintenant = versChampLocalSD(new Date());
  if (jour && jour < maintenant.slice(0, 10)) champ.value = `${jour}T${maintenant.slice(11)}`;
}

function fermerStopDate() {
  document.getElementById('sd-modal').classList.add('hidden');
  sdStopId = null;
}

async function enregistrerStopDate() {
  if (!sdStopId) return;
  const errEl = document.getElementById('sd-error');
  const erreur = msg => { errEl.textContent = msg; errEl.style.display = 'block'; };
  errEl.style.display = 'none';

  const f = lireFicheStopDate();
  if (!f.societe) return erreur('La société est obligatoire.');
  if (!f.adresse) return erreur('L\'adresse est obligatoire.');

  // Seuls les champs modifiés partent : pas de nouveau géocodage ni de
  // renvoi au suivi d'affaires pour un champ qui n'a pas bougé.
  const body = {};
  ['societe', 'adresse', 'telephone', 'date_tournee', 'statut', 'tournee', 'vehicule',
   'type_produit', 'reference_client', 'groupe_livraison', 'sav'].forEach(k => {
    if (f[k] !== sdInitial[k]) body[k] = f[k] === '' ? null : f[k];
  });

  if (f.statut === 'LIVRE' && f.livre_le && f.livre_le !== sdInitial.livre_le) {
    const d = new Date(f.livre_le);
    if (Number.isNaN(d.getTime()) || d.getTime() > Date.now()) {
      return erreur('La date de livraison ne peut pas être dans le futur.');
    }
    body.livre_le = d.toISOString();
  }

  if (!Object.keys(body).length) { fermerStopDate(); return; }

  if (body.statut === 'ANNULE'
      && !confirm(`Annuler la livraison de ${f.societe} ?\n\nLe stop restera visible comme « Annulé » et l'annulation sera transmise au suivi d'affaires.`)) {
    return;
  }

  const btn = document.getElementById('sd-save');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/stops/${sdStopId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return erreur(data.error || 'Erreur serveur. Réessayez.');

    fermerStopDate();
    // La date a pu changer : on relit la journée affichée, puis la tournée
    // du jour et le tableau de bord, qui peuvent contenir ce stop.
    await chargerStopsDate();
    await loadStops();
  } catch {
    erreur('Erreur réseau. Réessayez.');
  } finally {
    btn.disabled = false;
  }
}
