// LIVRIAL — Planning des sorties (bêta) : classement des lignes d'ARC.
// Les règles sont dans lib/sorties-config.js ; ce fichier ne fait que les appliquer.

const CONFIG = require('./sorties-config');
const { colonnesArc, modeArc, estRemplacee, adresseArc, telephoneArc } = require('./arc-colonnes');

// Minuscules, sans accent, espaces simples : « Châssis  FIXE » → « chassis fixe ».
function simplifier(texte) {
  return String(texte || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[’`]/g, "'")
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

const REGLES = CONFIG.REGLES_DESIGNATION.map(r => ({ ...r, regex: new RegExp(r.motif) }));
// « OF2: … » ou « OF2 : … » en début de désignation
const REGEX_CODE = new RegExp('^(' + CONFIG.CODES_ARC.join('|') + ')\\s*:', 'i');

// Classe une désignation.
// Renvoie { famille, code } ; famille = 'INCONNU' si aucune règle ne correspond.
function classerDesignation(designation) {
  const brut = String(designation || '').trim();
  const avecCode = REGEX_CODE.exec(brut);
  if (avecCode) return { famille: 'MENUISERIE', code: avecCode[1].toUpperCase() };

  const texte = simplifier(brut);
  for (const r of REGLES) {
    if (r.regex.test(texte)) return { famille: r.famille, code: r.code || null };
  }
  return { famille: 'INCONNU', code: null };
}

// Vrai pour une ligne de titre « Ensemble(s) comprenant : ».
const REGEX_ENSEMBLE = /^ensemble(\(s\))?( comprenant| compose)?[ :]*$/;
function estEnsemble(designation) { return REGEX_ENSEMBLE.test(simplifier(designation)); }

// Éléments d'un ensemble, lus dans le champ « specifications » de sa ligne :
// « 1 Habillage… | 1 F: Châssis FIXE rectangulaire 582 1160 | DV Warmedge… ».
// Un élément commence par sa quantité ; les autres morceaux sont des options.
// Seules les familles de FAMILLES_COMPTEES_DANS_ENSEMBLE sont retenues.
function elementsEnsemble(article) {
  const fois = CONFIG.MULTIPLIER_PAR_ENSEMBLE ? (Number(article.quantite) || 1) : 1;
  const elements = [];
  for (const morceau of String(article.specifications || '').split('|')) {
    const m = /^\s*(\d+)\s+(\D.*)$/.exec(morceau);
    if (!m) continue;
    const c = classerDesignation(m[2]);
    if (!CONFIG.FAMILLES_COMPTEES_DANS_ENSEMBLE.includes(c.famille)) continue;
    elements.push({ quantite: Number(m[1]) * fois, designation: m[2].trim(), famille: c.famille, code: c.code });
  }
  return elements;
}

// Lignes utiles d'une commande, dans l'ordre de l'ARC : chaque ensemble est
// remplacé par ses éléments, les lignes ignorées (remises, teintes…) sont retirées.
// Renvoie [{ quantite, designation, famille, code }] ; famille 'INCONNU' = non classée.
function lignesUtiles(articles) {
  const lignes = [];
  for (const a of [...(articles || [])].sort((x, y) => (x.ligne || 0) - (y.ligne || 0))) {
    if (estEnsemble(a.designation)) { lignes.push(...elementsEnsemble(a)); continue; }
    const c = classerDesignation(a.designation);
    if (c.famille === 'IGNORE') continue;
    lignes.push({ quantite: a.quantite, designation: a.designation, famille: c.famille, code: c.code });
  }
  return lignes;
}

// Résume les lignes d'une commande.
//   articles : lignes de arc_articles (designation, quantite, ligne, specifications)
//   gamme    : arc_commandes.gamme (ALU, PVC, MIXTE ou vide)
// Renvoie { alu, pvc, autres, vr, vit, contenu: [{ code, qte }], lignes, inconnues: [désignations] }.
function resumerCommande(articles, gamme) {
  const total = { alu: 0, pvc: 0, autres: 0, vr: 0, vit: 0 };
  const parCode = {};
  const inconnues = [];
  const familleMenuiserie = (gamme === 'ALU' || gamme === 'PVC' ? gamme : CONFIG.GAMME_PAR_DEFAUT).toLowerCase();

  const lignes = lignesUtiles(articles);
  for (const l of lignes) {
    if (l.famille === 'INCONNU') { inconnues.push(l.designation); continue; }
    const qte = Number(l.quantite) || 0;
    if (l.famille === 'MENUISERIE')  total[familleMenuiserie] += qte;
    else if (l.famille === 'VR')     total.vr += qte;
    else if (l.famille === 'VITRAGE') total.vit += qte;
    else                             total.autres += qte;
    if (l.code) parCode[l.code] = (parCode[l.code] || 0) + qte;
  }

  const rang = c => { const i = CONFIG.ORDRE_CODES.indexOf(c); return i === -1 ? 999 : i; };
  const contenu = Object.keys(parCode)
    .sort((x, y) => rang(x) - rang(y) || x.localeCompare(y))
    .map(code => ({ code, qte: parCode[code] }));

  return { ...total, contenu, lignes, inconnues, gamme_incertaine: !(gamme === 'ALU' || gamme === 'PVC') };
}

// ══════════════════════════════════════════════════════════════════════════════
//  Lecture des sorties d'une période
//
//  Deux sources, une seule liste :
//    - les stops LIVRIAL (affaires finies), à leur date_tournee ;
//    - les commandes ARC sans stop (pas encore finies), à leur date de sortie :
//      celle corrigée dans le suivi d'affaires (date_sortie_suivi) quand elle
//      existe, sinon celle de l'ARC (date_livraison_prevue).
//  Une affaire présente dans les deux n'apparaît qu'une fois : le stop l'emporte.
// ══════════════════════════════════════════════════════════════════════════════

const STOP_COLS = [
  'id', 'societe', 'numero_affaire', 'reference_client', 'arc_reference',
  'societe_livraison', 'vehicule', 'statut', 'magasin_valide', 'date_tournee', 'livre_le',
  'adresse', 'telephone', 'groupe_livraison',
].join(',');
// Colonnes ajoutées par une migration que la base n'a pas forcément reçue : si
// l'une manque, on relit sans elle (lireAvecFacultatives).
//   commentaire_adv    commentaire de l'ADV (20261201_commentaire_adv.sql)
//   sav                livraison SAV (20261118_stop_sav.sql)
//   sav_arc_reference  affaire d'origine d'un SAV (20261218_sav_affaire.sql)
const STOP_COLS_FACULTATIVES = ['commentaire_adv', 'sav', 'sav_arc_reference'];

// Lit avec les colonnes facultatives ; à chaque colonne refusée par la base,
// recommence sans elle. lire(colonnesEnPlus) renvoie une promesse.
async function lireAvecFacultatives(lire, facultatives) {
  let restantes = [...facultatives];
  for (;;) {
    try { return await lire(restantes); } catch (e) {
      const absente = restantes.find(c => String(e && e.message).includes(c));
      if (!absente) throw e;
      restantes = restantes.filter(c => c !== absente);
    }
  }
}

// Affaire d'origine d'un SAV : la colonne dédiée, ou l'ancien rattachement
// (SAV coché sur un stop qui portait déjà une commande).
const refOrigineSav = s => (s && s.sav && (s.sav_arc_reference || s.arc_reference)) || null;

const ARC_COLS = [
  'reference_complete', 'numero_document', 'reference', 'type_document', 'societe',
  'gamme', 'mode_livraison', 'date_livraison_prevue', 'date_sortie_suivi', 'statut_suivi',
  'adresse_facturation', 'code_postal', 'ville', 'telephone_client', 'mobile_client',
].join(',');

const REGEX_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Date du jour en heure française, au format AAAA-MM-JJ (le serveur tourne en UTC).
function aujourdhuiParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
}

// Jour (AAAA-MM-JJ, heure française) d'un horodatage. null si illisible.
function jourParis(horodatage) {
  const d = new Date(horodatage);
  if (!horodatage || Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(d);
}

// Jour où ranger un stop sur le planning : sa date prévue, sauf s'il est sorti.
// Une sortie réalisée va au jour où elle a eu lieu (client venu enlever sa
// commande avant la date prévue, livraison avancée ou en retard).
function jourSortieStop(stop) {
  if (stop.statut === 'LIVRE') return jourParis(stop.livre_le) || stop.date_tournee || null;
  return stop.date_tournee || null;
}

// Décale une date AAAA-MM-JJ de n jours.
function decalerJour(dateIso, n) {
  return new Date(Date.parse(dateIso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

// Date de sortie d'une commande ARC : un report saisi dans le suivi d'affaires
// (convenu avec le client) l'emporte sur la date imprimée sur l'ARC.
const dateSortieArc = c => (c && (c.date_sortie_suivi || c.date_livraison_prevue)) || null;

// Clé de rapprochement par numéro d'affaire (stops créés sans commande ARC).
const cleNumero = n => String(n || '').trim().toUpperCase();

// PostgREST plafonne une réponse à 1 000 lignes : on lit par pages.
async function toutesLesLignes(construire) {
  const PAGE = 1000;
  let lignes = [];
  for (let debut = 0; ; debut += PAGE) {
    const { data, error } = await construire().range(debut, debut + PAGE - 1);
    if (error) throw error;
    lignes = lignes.concat(data || []);
    if (!data || data.length < PAGE) return lignes;
  }
}

// Lit une table par paquets de clés (une liste « in » trop longue dépasse la
// taille d'URL acceptée).
async function lireParPaquets(db, table, colonnes, colonneCle, cles, tri) {
  const PAQUET = 40;
  let lignes = [];
  for (let i = 0; i < cles.length; i += PAQUET) {
    const paquet = cles.slice(i, i + PAQUET);
    lignes = lignes.concat(await toutesLesLignes(() => {
      let q = db.from(table).select(colonnes).in(colonneCle, paquet);
      for (const t of tri) q = q.order(t, { ascending: true });
      return q;
    }));
  }
  return lignes;
}

// Mode de sortie : PL / VL (livraison ATRIAL), TRANS (transporteur), ENLEV (client).
function modeSortie(stop, arc) {
  // Sans stop : le mode choisi dans le suivi d'affaires, sinon celui de l'ARC
  const societe = stop ? stop.societe_livraison : modeArc(arc);
  if (societe === 'TRANSPORTEUR') return 'TRANS';
  if (societe === 'ENLEVEMENT')   return 'ENLEV';
  // Livraison ATRIAL : le véhicule n'est connu que sur le stop. PL par défaut,
  // comme à la création automatique du stop.
  return stop && stop.vehicule === 'VL' ? 'VL' : 'PL';
}

// Assemble la liste des sorties à partir des lignes lues en base.
// Fonction pure (aucun accès à la base) : c'est elle que l'on teste.
//   stops        stops de la période (non annulés)
//   arcsPeriode  commandes ARC dont la date de sortie (dateSortieArc) tombe dans la période
//   arcsStops    commandes ARC rattachées aux stops de la période
//   tousStops    tous les stops non annulés (arc_reference, numero_affaire) : dédoublonnage
//   articles     lignes arc_articles des commandes concernées
//   adressesAdv  adresses saisies par l'ADV pour des commandes sans stop (arc_adresses_livraison)
//   aujourdhui   AAAA-MM-JJ
//   from, to     bornes de la période (facultatives) : un stop sorti un autre
//                jour que prévu n'est gardé que si son jour réel y tombe
function assemblerSorties({ stops, arcsPeriode, arcsStops, tousStops, articles, adressesAdv, aujourdhui, from, to }) {
  const saisieParRef = {};
  for (const a of adressesAdv || []) saisieParRef[a.reference_complete] = a;

  const arcParRef = {};
  for (const c of [...(arcsStops || []), ...(arcsPeriode || [])]) arcParRef[c.reference_complete] = c;

  const articlesParRef = {};
  for (const a of articles || []) (articlesParRef[a.reference_complete] = articlesParRef[a.reference_complete] || []).push(a);

  // Un SAV n'est pas la livraison de la commande : il ne la masque pas.
  const horsSav = (tousStops || []).filter(s => !s.sav);
  const refsAvecStop     = new Set(horsSav.map(s => s.arc_reference).filter(Boolean));
  const affairesAvecStop = new Set(horsSav.map(s => cleNumero(s.numero_affaire)).filter(Boolean));

  const sorties = [];
  const nonReconnues = [];   // { affaire, designation } pour les logs
  const ecartees = [];       // statuts de suivi inconnus, pour les logs

  // origine : pour un SAV, la commande à laquelle il se rattache. Elle donne le
  // numéro et le chantier à afficher, jamais le statut ni le contenu.
  const construire = (stop, arc, date, origine) => {
    const suivi = arc ? arc.statut_suivi : null;

    // Statut Production. Un stop sans commande ARC (ou non suivie) est dans
    // LIVRIAL : il est fini par définition.
    let production;
    if (suivi == null) {
      if (!stop) return;                       // commande non suivie, sans stop : non affichée
      production = 'FINI';
    } else if (Object.prototype.hasOwnProperty.call(CONFIG.STATUT_PRODUCTION, suivi)) {
      production = CONFIG.STATUT_PRODUCTION[suivi];
      if (!production) return;                 // attente, annule : non affichée
    } else {
      ecartees.push({ affaire: arc.numero_document, statut_suivi: suivi });
      return;                                  // statut inconnu : non affichée, signalée
    }

    const mode = modeSortie(stop, arc);
    const realisee = (stop && stop.statut === 'LIVRE') || suivi === CONFIG.SUIVI_SORTIE_REALISEE;

    // Statut Sortie (phases LIVRIAL)
    let sortie;
    if (realisee)                              sortie = mode === 'TRANS' || mode === 'ENLEV' ? 'ENLEVEE' : 'LIVREE';
    else if (!stop || production !== 'FINI')   sortie = 'NON_PRETE';
    else if (stop.statut === 'EN_COURS')       sortie = 'EN_LIVRAISON';
    else                                       sortie = stop.magasin_valide ? 'PRETE' : 'PREPARATION';

    // Retard (règle provisoire, voir sorties-config.js)
    const retard = !realisee && (
      date < aujourdhui
      || (date === aujourdhui && (production !== 'FINI' || CONFIG.RETARD_DES_LE_JOUR_MEME)));

    const ref = arc ? arc.reference_complete : null;
    const saisie = !stop && ref ? saisieParRef[ref] : null;
    const lignesArc = ref ? (articlesParRef[ref] || []) : [];
    const resume = resumerCommande(lignesArc, arc ? arc.gamme : null);
    const numero = (stop && stop.numero_affaire) || (arc && arc.numero_document) || (origine && origine.numero_document) || '';
    for (const d of resume.inconnues) nonReconnues.push({ affaire: numero, designation: d });

    sorties.push({
      cle:           stop ? 'stop:' + stop.id : 'arc:' + ref,
      source:        stop ? 'stop' : 'arc',
      stop_id:       stop ? stop.id : null,
      arc_reference: ref,
      date,
      // Date prévue avant la sortie (différente de « date » si la sortie a eu
      // lieu un autre jour)
      date_prevue:   (stop && stop.date_tournee) || date,
      client:        (stop && stop.societe) || (arc && arc.societe) || '',
      chantier:      (stop && stop.reference_client) || (arc && arc.reference) || (origine && origine.reference) || '',
      numero,
      // Livraison SAV : son statut est le sien, pas celui de l'affaire d'origine
      sav:           !!(stop && stop.sav),
      affaire_origine: origine ? { reference_complete: origine.reference_complete, numero: origine.numero_document || '', chantier: origine.reference || '' } : null,
      mode,
      production,
      sortie,
      realisee,
      retard,
      // Bande verte : prête au départ en livraison ATRIAL
      prete_au_depart: production === 'FINI' && sortie === 'PRETE' && (mode === 'PL' || mode === 'VL')
        && !(arc && arc.statut_suivi === CONFIG.SUIVI_PAIEMENT_ATTENTE),
      alu: resume.alu, pvc: resume.pvc, autres: resume.autres, vr: resume.vr, vit: resume.vit,
      contenu: resume.contenu,
      lignes: resume.lignes,
      // La date n'est modifiable que sur un stop pas encore sorti
      date_modifiable: !!stop && !realisee,
      // Idem pour le mode de sortie (PL, VL, transporteur, enlèvement)
      mode_modifiable: !!stop && !realisee,
      livre_le: stop ? stop.livre_le : null,
      // Sortie de fabrication, règlement pas encore validé dans le suivi : livraison bloquée
      paiement_attente: !realisee && !!arc && arc.statut_suivi === CONFIG.SUIVI_PAIEMENT_ATTENTE,
      // Livraison saisie à la main, sans commande ARC : ce que l'ADV en a écrit
      // (« VITRAGE 359 X 1492 »), affiché à la place du contenu de la commande :
      // le commentaire, sinon le groupe de livraison quand il a servi de description.
      description: stop && !lignesArc.length ? String(stop.commentaire_adv || stop.groupe_livraison || '').trim() : '',
      // Commentaire saisi par l'ADV dans « Nouvelle livraison »
      commentaire: (stop && stop.commentaire_adv) || '',
      // Coordonnées de livraison, modifiables depuis la fiche tant que la
      // sortie n'est pas réalisée. Avec un stop : celles du stop. Sans stop :
      // la saisie de l'ADV (arc_adresses_livraison), sinon celles de la commande
      // (adresse de livraison, à défaut facturation).
      adresse:   stop ? (stop.adresse || '') : ((saisie && saisie.adresse) || adresseArc(arc)),
      telephone: stop ? (stop.telephone || '')
        : ((saisie && saisie.telephone) || telephoneArc(arc)),
      coordonnees_modifiables: !realisee && (!!stop || !!ref),
    });
  };

  // 1. Les stops : à leur date de tournée, ou au jour réel une fois sortis
  for (const s of stops || []) {
    if (!s.date_tournee || s.statut === 'ANNULE') continue;
    const jour = jourSortieStop(s);
    if ((from && jour < from) || (to && jour > to)) continue;
    if (s.sav) {
      // SAV : ni le statut du suivi ni le contenu de la commande d'origine
      const ref = refOrigineSav(s);
      construire(s, null, jour, ref ? (arcParRef[ref] || { reference_complete: ref }) : null);
      continue;
    }
    construire(s, s.arc_reference ? (arcParRef[s.arc_reference] || null) : null, jour);
  }

  // 2. Les commandes ARC sans stop, à leur date de sortie (suivi, sinon ARC)
  for (const c of arcsPeriode || []) {
    const dateArc = dateSortieArc(c);
    if (!dateArc) continue;
    if (estRemplacee(c)) continue;                                      // ancienne version d'un ARC réémis
    if (c.type_document && c.type_document !== 'ARC') continue;        // devis
    if (!cleNumero(c.numero_document)) continue;                        // document hors sujet
    if (refsAvecStop.has(c.reference_complete)) continue;               // le stop est prioritaire
    if (affairesAvecStop.has(cleNumero(c.numero_document))) continue;   // idem, stop ancien sans clé ARC
    construire(null, c, dateArc);
  }

  return { sorties, nonReconnues, ecartees };
}

// Lit en base puis assemble. from / to : AAAA-MM-JJ, bornes incluses.
async function lireSorties(db, from, to) {
  if (!REGEX_DATE.test(from || '') || !REGEX_DATE.test(to || '') || from > to) {
    const e = new Error('Paramètres from et to requis (AAAA-MM-JJ)'); e.status = 400; throw e;
  }
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > CONFIG.PERIODE_MAX_JOURS) {
    const e = new Error(`Période limitée à ${CONFIG.PERIODE_MAX_JOURS} jours`); e.status = 400; throw e;
  }

  // Stops de la période, avec le commentaire de l'ADV. Colonne absente (migration
  // 20261201_commentaire_adv.sql pas encore jouée) : on relit sans elle.
  // On lit aussi les stops sortis pendant la période alors qu'ils étaient prévus
  // un autre jour (marge d'un jour de chaque côté pour le décalage horaire : le
  // tri exact par jour français est fait dans assemblerSorties).
  const livreDes = decalerJour(from, -1);
  const livreAvant = decalerJour(to, 2);
  const lireStops = colonnes => toutesLesLignes(() => db.from('stops').select(colonnes)
    .or(`and(date_tournee.gte.${from},date_tournee.lte.${to}),`
      + `and(statut.eq.LIVRE,livre_le.gte.${livreDes},livre_le.lt.${livreAvant})`)
    .neq('statut', 'ANNULE').order('id'));
  const stopsPeriode = lireAvecFacultatives(plus => lireStops([STOP_COLS, ...plus].join(',')), STOP_COLS_FACULTATIVES);

  const colsArc = await colonnesArc(db, ARC_COLS);
  const [stops, arcsPeriode, tousStops] = await Promise.all([
    stopsPeriode,
    toutesLesLignes(() => db.from('arc_commandes').select(colsArc)
      .or(`and(date_sortie_suivi.gte.${from},date_sortie_suivi.lte.${to}),`
        + `and(date_sortie_suivi.is.null,date_livraison_prevue.gte.${from},date_livraison_prevue.lte.${to})`)
      .not('statut_suivi', 'is', null).order('reference_complete')),
    lireAvecFacultatives(plus => toutesLesLignes(() => db.from('stops').select(['arc_reference', 'numero_affaire', ...plus].join(','))
      .neq('statut', 'ANNULE').order('id')), ['sav']),
  ]);

  // Commandes ARC des stops de la période (pour le statut Production et la gamme)
  // et, pour un SAV, son affaire d'origine (numéro et chantier seulement)
  const refsStops = [...new Set(stops.filter(s => !s.sav).map(s => s.arc_reference).filter(Boolean))];
  const refsOrigines = [...new Set(stops.map(refOrigineSav).filter(Boolean))];
  const arcsStops = await lireParPaquets(db, 'arc_commandes', colsArc, 'reference_complete',
    [...new Set([...refsStops, ...refsOrigines])], ['reference_complete']);

  // Lignes d'articles de toutes les commandes concernées
  const refs = [...new Set([...refsStops, ...arcsPeriode.map(c => c.reference_complete)])];
  const articles = await lireParPaquets(db, 'arc_articles', 'reference_complete, ligne, quantite, designation, specifications',
    'reference_complete', refs, ['reference_complete', 'ligne']);

  // Adresses saisies par l'ADV pour les commandes sans stop. Table absente
  // (migration 20261124_adresse_avant_stop.sql pas encore jouée) : aucune saisie.
  let adressesAdv = [];
  try {
    adressesAdv = await lireParPaquets(db, TABLE_ADRESSES, 'reference_complete, adresse, telephone',
      'reference_complete', arcsPeriode.map(c => c.reference_complete), ['reference_complete']);
  } catch (e) { console.warn('[sorties] adresses saisies non lues :', e.message); }

  const aujourdhui = aujourdhuiParis();
  const { sorties, nonReconnues, ecartees } = assemblerSorties({ stops, arcsPeriode, arcsStops, tousStops, articles, adressesAdv, aujourdhui, from, to });

  // Désignations non reconnues : signalées dans les logs Vercel, jamais comptées.
  if (nonReconnues.length) {
    console.warn('[sorties] désignations non reconnues (non comptées) :',
      JSON.stringify(nonReconnues.slice(0, 50)), nonReconnues.length > 50 ? `… (${nonReconnues.length} au total)` : '');
  }
  if (ecartees.length) console.warn('[sorties] statut_suivi inconnu (affaires non affichées) :', JSON.stringify(ecartees));

  return {
    from, to, aujourdhui,
    genere_le: new Date().toISOString(),
    sorties,
    non_reconnues: nonReconnues.length,
    libelles: { production: CONFIG.LIBELLES_PRODUCTION, sortie: CONFIG.LIBELLES_SORTIE },
    legende: CONFIG.LEGENDE_CODES,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
//  Planning atelier (bêta)
//
//  Ce que l'atelier a devant lui : les affaires en fabrication, planifiées, en
//  appro ou en attente, rangées par semaine de SORTIE (la semaine de fabrication
//  n'est pas transmise par le suivi d'affaires). Lecture seule.
// ══════════════════════════════════════════════════════════════════════════════

// Assemble les affaires de l'atelier. Fonction pure (aucun accès à la base).
//   commandes   lignes de arc_commandes aux statuts de STATUT_ATELIER
//   articles    lignes de arc_articles de ces commandes
//   aujourdhui  AAAA-MM-JJ
function assemblerAtelier(commandes, articles, aujourdhui) {
  const articlesParRef = {};
  for (const a of articles || []) (articlesParRef[a.reference_complete] = articlesParRef[a.reference_complete] || []).push(a);

  const affaires = [];
  for (const c of commandes || []) {
    const statut = CONFIG.STATUT_ATELIER[c.statut_suivi];
    if (!statut) continue;
    if (c.type_document && c.type_document !== 'ARC') continue;        // devis
    if (estRemplacee(c)) continue;                                      // ancienne version d'un ARC réémis
    const resume = resumerCommande(articlesParRef[c.reference_complete] || [], c.gamme);
    const date = dateSortieArc(c);
    affaires.push({
      cle:      c.reference_complete,
      numero:   c.numero_document || '',
      client:   c.societe || '',
      chantier: c.reference || '',
      gamme:    c.gamme === 'ALU' || c.gamme === 'PVC' || c.gamme === 'MIXTE' ? c.gamme : null,
      statut,
      statut_depuis: c.statut_suivi_le || null,
      date,
      // La date de sortie est dépassée alors que l'affaire n'est pas finie
      retard: !!date && date < aujourdhui,
      alu: resume.alu, pvc: resume.pvc, autres: resume.autres, vr: resume.vr, vit: resume.vit,
    });
  }
  return affaires;
}

async function lireAtelier(db) {
  const statuts = Object.keys(CONFIG.STATUT_ATELIER);
  const colsArc = await colonnesArc(db, ARC_COLS);
  const commandes = await toutesLesLignes(() => db.from('arc_commandes')
    .select(colsArc + ',statut_suivi_le').in('statut_suivi', statuts).order('reference_complete'));
  const refs = commandes.map(c => c.reference_complete);
  const articles = await lireParPaquets(db, 'arc_articles', 'reference_complete, ligne, quantite, designation, specifications',
    'reference_complete', refs, ['reference_complete', 'ligne']);
  const aujourdhui = aujourdhuiParis();
  return { aujourdhui, genere_le: new Date().toISOString(), affaires: assemblerAtelier(commandes, articles, aujourdhui) };
}

// ══════════════════════════════════════════════════════════════════════════════
//  Modification de la date de sortie (affaire qui a un stop)
//
//  On modifie stops.date_tournee, comme le bouton « Reporter » du planning
//  actuel. Chaque modification est tracée dans activity_logs.
// ══════════════════════════════════════════════════════════════════════════════

const ACTION_DATE_MODIFIEE = 'SORTIE_DATE_MODIFIEE';

function erreur(status, message) { const e = new Error(message); e.status = status; return e; }

// Vrai pour un samedi ou un dimanche. La date AAAA-MM-JJ est lue en UTC pour
// que le jour de la semaine ne dépende pas du fuseau du serveur.
function estWeekEnd(dateIso) {
  const jour = new Date(dateIso + 'T00:00:00Z').getUTCDay();
  return jour === 0 || jour === 6;
}

// Contrôles sans accès à la base (testables seuls).
function controlerNouvelleDate(stop, nouvelleDate) {
  if (!REGEX_DATE.test(nouvelleDate || '') || Number.isNaN(Date.parse(nouvelleDate + 'T00:00:00Z'))) {
    throw erreur(400, 'Date invalide (format attendu : AAAA-MM-JJ)');
  }
  if (estWeekEnd(nouvelleDate)) throw erreur(400, 'Les samedis et dimanches sont refusés.');
  if (!stop) throw erreur(404, 'Stop introuvable');
  if (stop.statut === 'LIVRE')  throw erreur(409, 'Sortie déjà réalisée : la date n’est plus modifiable.');
  if (stop.statut === 'ANNULE') throw erreur(409, 'Livraison annulée : la date n’est plus modifiable.');
  if (stop.date_tournee === nouvelleDate) throw erreur(400, 'La nouvelle date est identique à l’ancienne.');
}

// Modifie la date de sortie d'un stop et trace la modification.
// Renvoie { stop_id, ancienne_date, nouvelle_date, tracee }.
async function modifierDateSortie(db, stopId, nouvelleDate, utilisateur) {
  if (!stopId) throw erreur(400, 'stop_id requis');

  const { data: stop, error: e1 } = await db.from('stops')
    .select('id, societe, numero_affaire, statut, date_tournee').eq('id', stopId).maybeSingle();
  if (e1) throw erreur(500, e1.message);
  controlerNouvelleDate(stop, nouvelleDate);

  // .eq('statut', …) : si le stop vient d'être livré entre-temps, rien n'est modifié.
  const { data: maj, error: e2 } = await db.from('stops')
    .update({ date_tournee: nouvelleDate, updated_at: new Date().toISOString() })
    .eq('id', stopId).eq('statut', stop.statut)
    .select('id, date_tournee');
  if (e2) throw erreur(500, e2.message);
  if (!maj || !maj.length) throw erreur(409, 'Le stop a changé entre-temps : rechargez le planning.');

  // Trace : ancienne date, nouvelle date, utilisateur. La date et l'heure sont
  // posées par la base (activity_logs.created_at).
  const { error: e3 } = await db.from('activity_logs').insert({
    user_identifiant: utilisateur,
    action: ACTION_DATE_MODIFIEE,
    details: {
      stop_id: stopId, numero_affaire: stop.numero_affaire, societe: stop.societe,
      ancienne_date: stop.date_tournee, nouvelle_date: nouvelleDate, origine: 'planning_sorties',
    },
  });
  if (e3) console.error('[sorties] date modifiée mais trace non enregistrée :', stopId, e3.message);

  return { stop_id: stopId, ancienne_date: stop.date_tournee, nouvelle_date: nouvelleDate, tracee: !e3 };
}

// ══════════════════════════════════════════════════════════════════════════════
//  Modification du mode de sortie (affaire qui a un stop)
//
//  Un client prévu en livraison vient finalement chercher sa commande, ou
//  l'inverse : l'ADV change le mode depuis la fiche du planning des sorties.
//  On modifie le stop comme le fait la console ADV : societe_livraison, tournée
//  et véhicule restent cohérents. Chaque modification est tracée.
// ══════════════════════════════════════════════════════════════════════════════

const ACTION_MODE_MODIFIE = 'SORTIE_MODE_MODIFIE';
const MODES_SORTIE = ['PL', 'VL', 'TRANS', 'ENLEV'];

// Tournée ATRIAL d'un code postal : mêmes règles que tournee_depuis_cp (base)
// et que la suggestion de la console ADV. NULL si aucune règle ne correspond.
function tourneeDepuisCp(texte) {
  const m = /\b(\d{5})\b/.exec(String(texte || ''));
  if (!m) return null;
  const cp = m[1];
  if (cp.startsWith('06')) return 'MARDI T06-T83EST';
  if (cp.startsWith('13')) return 'MERCREDI T13';
  if (cp.startsWith('83')) return Number(cp) >= 83400 ? 'MARDI T06-T83EST' : 'VENDREDI T83 OUEST';
  return null;
}

// Valeurs à écrire sur le stop pour un mode donné. Fonction pure (testable seule).
//   ENLEV / TRANS : la tournée porte le même nom que le type.
//   PL / VL       : livraison ATRIAL ; on garde la tournée ATRIAL du stop s'il en
//                   a une, sinon on la déduit du code postal de l'adresse (NULL si
//                   on ne sait pas : l'ADV la choisit dans la console).
function valeursPourMode(stop, mode) {
  if (mode === 'ENLEV') return { societe_livraison: 'ENLEVEMENT', tournee: 'ENLEVEMENT' };
  if (mode === 'TRANS') return { societe_livraison: 'TRANSPORTEUR', tournee: 'TRANSPORTEUR' };
  const tourneeAtrial = stop.tournee && !['ENLEVEMENT', 'TRANSPORTEUR'].includes(stop.tournee);
  return {
    societe_livraison: 'ATRIAL',
    vehicule: mode,
    tournee: tourneeAtrial ? stop.tournee : tourneeDepuisCp(stop.adresse),
  };
}

// Contrôles sans accès à la base (testables seuls).
function controlerNouveauMode(stop, mode) {
  if (!MODES_SORTIE.includes(mode)) throw erreur(400, 'Mode de sortie invalide');
  if (!stop) throw erreur(404, 'Stop introuvable');
  if (stop.statut === 'LIVRE')  throw erreur(409, 'Sortie déjà réalisée : le mode n’est plus modifiable.');
  if (stop.statut === 'ANNULE') throw erreur(409, 'Livraison annulée : le mode n’est plus modifiable.');
  if (modeSortie(stop, null) === mode) throw erreur(400, 'Le nouveau mode est identique à l’ancien.');
}

// Modifie le mode de sortie d'un stop et trace la modification.
// Renvoie { stop_id, ancien_mode, nouveau_mode, tournee, tracee }.
async function modifierModeSortie(db, stopId, mode, utilisateur) {
  if (!stopId) throw erreur(400, 'stop_id requis');

  const { data: stop, error: e1 } = await db.from('stops')
    .select('id, societe, numero_affaire, statut, societe_livraison, tournee, vehicule, adresse').eq('id', stopId).maybeSingle();
  if (e1) throw erreur(500, e1.message);
  controlerNouveauMode(stop, mode);

  const ancien = modeSortie(stop, null);
  const valeurs = valeursPourMode(stop, mode);
  // .eq('statut', …) : si le stop vient d'être livré entre-temps, rien n'est modifié.
  const { data: maj, error: e2 } = await db.from('stops')
    .update({ ...valeurs, updated_at: new Date().toISOString() })
    .eq('id', stopId).eq('statut', stop.statut)
    .select('id');
  if (e2) throw erreur(500, e2.message);
  if (!maj || !maj.length) throw erreur(409, 'Le stop a changé entre-temps : rechargez le planning.');

  const { error: e3 } = await db.from('activity_logs').insert({
    user_identifiant: utilisateur,
    action: ACTION_MODE_MODIFIE,
    details: {
      stop_id: stopId, numero_affaire: stop.numero_affaire, societe: stop.societe,
      ancien_mode: ancien, nouveau_mode: mode,
      ancienne_tournee: stop.tournee, nouvelle_tournee: valeurs.tournee, origine: 'planning_sorties',
    },
  });
  if (e3) console.error('[sorties] mode modifié mais trace non enregistrée :', stopId, e3.message);

  return { stop_id: stopId, ancien_mode: ancien, nouveau_mode: mode, tournee: valeurs.tournee, tracee: !e3 };
}

// ══════════════════════════════════════════════════════════════════════════════
//  Adresse de livraison d'une affaire qui n'a pas encore de stop
//
//  L'adresse ne se corrige que dans Livrial. Tant que l'affaire n'est pas
//  finie, elle n'a pas de stop : la saisie de l'ADV est gardée dans
//  arc_adresses_livraison, et reprise par le stop automatique à sa création
//  (creer_stop_depuis_arc). Si le stop existe déjà, c'est lui qu'on modifie
//  (PATCH /api/stops/:id).
// ══════════════════════════════════════════════════════════════════════════════

const TABLE_ADRESSES = 'arc_adresses_livraison';
const ACTION_ADRESSE_MODIFIEE = 'SORTIE_ADRESSE_MODIFIEE';

// Contrôles sans accès à la base (testables seuls). Renvoie les valeurs nettoyées.
function controlerCoordonnees({ adresse, telephone }) {
  const a = String(adresse == null ? '' : adresse).trim();
  const t = String(telephone == null ? '' : telephone).trim();
  if (!a) throw erreur(400, 'L’adresse ne peut pas être vide.');
  if (a.length > 300) throw erreur(400, 'Adresse trop longue (300 caractères au plus).');
  if (t.length > 40)  throw erreur(400, 'Téléphone trop long (40 caractères au plus).');
  return { adresse: a, telephone: t || null };
}

// Enregistre l'adresse et le téléphone saisis pour une commande ARC sans stop.
async function enregistrerAdresseArc(db, reference, saisie, utilisateur) {
  const ref = String(reference || '').trim();
  if (!ref) throw erreur(400, 'arc_reference requis');
  const valeurs = controlerCoordonnees(saisie || {});

  const { data: arc, error: e1 } = await db.from('arc_commandes')
    .select('reference_complete, numero_document, societe').eq('reference_complete', ref).maybeSingle();
  if (e1) throw erreur(500, e1.message);
  if (!arc) throw erreur(404, 'Commande introuvable');

  // Un stop existe déjà (affaire finie entre-temps) : c'est lui qui porte l'adresse.
  const { data: stops, error: e2 } = await db.from('stops').select('id').eq('arc_reference', ref).limit(1);
  if (e2) throw erreur(500, e2.message);
  if (stops && stops.length) throw erreur(409, 'L’affaire est maintenant dans LIVRIAL : rechargez le planning.');

  const { error: e3 } = await db.from(TABLE_ADRESSES).upsert({
    reference_complete: ref, ...valeurs, modifie_par: utilisateur, modifie_le: new Date().toISOString(),
  }, { onConflict: 'reference_complete' });
  if (e3) throw erreur(500, e3.message);

  const { error: e4 } = await db.from('activity_logs').insert({
    user_identifiant: utilisateur,
    action: ACTION_ADRESSE_MODIFIEE,
    details: { arc_reference: ref, numero_affaire: arc.numero_document, societe: arc.societe, ...valeurs, origine: 'planning_sorties' },
  });
  if (e4) console.error('[sorties] adresse enregistrée mais trace non enregistrée :', ref, e4.message);

  return { arc_reference: ref, ...valeurs, tracee: !e4 };
}

// Historique des modifications de date d'un stop, de la plus récente à la plus ancienne.
async function historiqueDates(db, stopId) {
  if (!stopId) throw erreur(400, 'stop_id requis');
  const { data, error } = await db.from('activity_logs')
    .select('user_identifiant, details, created_at')
    .eq('action', ACTION_DATE_MODIFIEE)
    .eq('details->>stop_id', stopId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw erreur(500, error.message);
  return (data || []).map(l => ({
    le: l.created_at, par: l.user_identifiant,
    ancienne_date: l.details && l.details.ancienne_date, nouvelle_date: l.details && l.details.nouvelle_date,
  }));
}

module.exports = {
  simplifier, classerDesignation, resumerCommande, refOrigineSav, lireAvecFacultatives,
  assemblerSorties, lireSorties, aujourdhuiParis, dateSortieArc, jourParis, jourSortieStop,
  assemblerAtelier, lireAtelier,
  estWeekEnd, controlerNouvelleDate, modifierDateSortie, historiqueDates,
  tourneeDepuisCp, valeursPourMode, controlerNouveauMode, modifierModeSortie,
  adresseArc, controlerCoordonnees, enregistrerAdresseArc,
};
