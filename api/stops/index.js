const { getDB, getAdminDB } = require('../../lib/db');
const { requireAuth } = require('../../lib/auth');
const { geocoder } = require('../../lib/geo');
const { lireSorties, lireAtelier, modifierDateSortie, modifierModeSortie, historiqueDates, enregistrerAdresseArc, aujourdhuiParis } = require('../../lib/sorties');
const { ANOMALIES, detecter } = require('../../lib/signaler');
const { colonnesArc, estRemplacee } = require('../../lib/arc-colonnes');

// Colonnes de arc_commandes utiles au stop : identification, coordonnées de
// facturation (adresse de livraison par défaut), règlement (le livreur
// encaisse le solde à la livraison) et mode / date de livraison lus sur l'ARC.
const ARC_COLS_BASE = [
  'reference_complete', 'numero_document', 'reference', 'type_document', 'date_document',
  'societe', 'contact', 'adresse_facturation', 'code_postal', 'ville',
  'telephone_client', 'mobile_client', 'gamme', 'montant_ttc',
  'acompte_present', 'montant_acompte', 'taux_acompte', 'solde_avant_livraison', 'montant_solde',
  'mode_livraison', 'date_livraison_prevue', 'date_sortie_suivi', 'statut_suivi',
].join(',');
// Colonnes réellement lues : la liste de base, plus mode_livraison_suivi quand la
// base l'a reçue (lib/arc-colonnes.js). Recalculé au début de chaque requête.
let ARC_COLS = ARC_COLS_BASE;

// Attache à chaque stop les infos de sa commande ARC (clé stops.arc_reference).
// Une seule requête pour toute la liste ; un stop sans ARC reçoit arc: null.
// Un SAV rattaché à une affaire reçoit en plus affaire_origine (numéro et
// chantier de la commande d'origine, pour s'y retrouver) ; son `arc` reste
// null : ni règlement à encaisser, ni statut du suivi.
async function attacheArc(db, stops) {
  const refs = [...new Set((stops || []).flatMap(s => [s.arc_reference, s.sav_arc_reference]).filter(Boolean))];
  if (!refs.length) return (stops || []).map(s => ({ ...s, arc: null, affaire_origine: null }));
  const { data } = await db.from('arc_commandes').select(ARC_COLS).in('reference_complete', refs);
  const parRef = Object.fromEntries((data || []).map(c => [c.reference_complete, c]));
  const origine = ref => {
    const c = ref ? parRef[ref] : null;
    return ref ? { reference_complete: ref, numero_document: (c && c.numero_document) || '', reference: (c && c.reference) || '' } : null;
  };
  return stops.map(s => ({
    ...s,
    arc: s.arc_reference ? (parRef[s.arc_reference] || null) : null,
    affaire_origine: origine(s.sav_arc_reference),
  }));
}

// Fenêtre des commandes ARC qui remontent d'elles-mêmes dans « Affaires à
// planifier » : date de l'ARC dans les N derniers jours. Au-delà, la commande
// reste trouvable par la recherche. Réglable sans toucher au code (Vercel).
const ARC_JOURS_A_PLANIFIER = parseInt(process.env.ARC_JOURS_A_PLANIFIER, 10) || 60;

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

// L'application de suivi d'Atrial écrit le statut de chaque affaire dans
// arc_commandes.statut_suivi. « fini » = fabrication terminée et solde
// encaissé : la seule étape où l'ADV doit créer le stop.
const STATUT_PRET_A_LIVRER = 'fini';
// « attente_solde » = sortie de fabrication, règlement pas encore validé dans le
// suivi : aucune livraison tant que le suivi ne passe pas l'affaire en « fini ».
const STATUT_PAIEMENT_ATTENTE = 'attente_solde';
const MESSAGE_PAIEMENT_ATTENTE = 'Paiement en attente pour cette affaire : livraison bloquée. '
  + 'Enregistrez le règlement dans le suivi d’affaires, la livraison sera alors créée automatiquement.';

// Vrai dès qu'un statut est arrivé. Faux avant la migration
// 20261005_arc_statut_suivi.sql ou la mise en service de l'envoi : la liste
// garde alors son affichage par date.
async function suiviActif(db) {
  const { data, error } = await db.from('arc_commandes')
    .select('reference_complete').not('statut_suivi', 'is', null).limit(1);
  return !error && (data || []).length > 0;
}

// « Affaires à signaler » (décision du 23/11/2026) : seulement ce qui demande
// une action de l'ADV ou révèle un désaccord avec le suivi d'affaires.
//   - arc   : affaires finies dans le suivi qui n'ont pas de stop ;
//   - stops : stops ouverts qui portent au moins une anomalie (lib/signaler.js).
async function aSignaler(db, tout) {
  const depuis = new Date(Date.now() - ARC_JOURS_A_PLANIFIER * 86400000).toISOString().slice(0, 10);
  const suivi = await suiviActif(db);

  const arcs = await toutesLesLignes(() => {
    let q = db.from('arc_commandes').select(ARC_COLS)
      .or('type_document.eq.ARC,type_document.is.null')
      // Même filtre que les feuilles LIV : sans numéro, c'est un document hors sujet.
      .not('numero_document', 'is', null).neq('numero_document', '')
      .order('date_document', { ascending: false, nullsFirst: false })
      .order('reference_complete', { ascending: true });
    // Avec le suivi, c'est le statut qui trie, quelle que soit la date de l'ARC.
    if (suivi) q = q.eq('statut_suivi', STATUT_PRET_A_LIVRER);
    else if (!tout) q = q.gte('date_document', depuis);
    return q;
  });

  // Une commande a un stop si un stop porte sa clé, ou à défaut son numéro
  // d'affaire (stops créés avant le champ « Commande ARC »).
  const stops = await toutesLesLignes(() =>
    db.from('stops').select('arc_reference, numero_affaire').order('id'));
  const refsStop     = new Set(stops.map(s => s.arc_reference).filter(Boolean));
  const affairesStop = new Set(stops.map(s => (s.numero_affaire || '').trim().toUpperCase()).filter(Boolean));

  // Table absente (migration pas encore jouée) : on affiche sans masquage.
  let masques = new Set();
  try {
    const lignes = await toutesLesLignes(() =>
      db.from('arc_masques').select('reference_complete').order('reference_complete'));
    masques = new Set(lignes.map(m => m.reference_complete));
  } catch { /* migration 20260928_arc_masques.sql non jouée */ }

  const sansStop = c =>
    !refsStop.has(c.reference_complete)
    && !affairesStop.has((c.numero_document || '').trim().toUpperCase())
    && !masques.has(c.reference_complete)
    // Ancienne version d'un ARC réémis sous un autre nom de chantier
    && !estRemplacee(c);
  const arcSansStop = arcs.filter(sansStop);

  // Affaires sorties de fabrication dont le règlement n'est pas validé : pas de
  // stop, pas de livraison, mais elles restent sous les yeux de l'ADV.
  const paiement = !suivi ? [] : (await toutesLesLignes(() =>
    db.from('arc_commandes').select(ARC_COLS)
      .or('type_document.eq.ARC,type_document.is.null')
      .not('numero_document', 'is', null).neq('numero_document', '')
      .eq('statut_suivi', STATUT_PAIEMENT_ATTENTE)
      .order('reference_complete', { ascending: true }))).filter(sansStop);

  // Tous les stops ouverts, avec leur commande ARC : les anomalies se lisent
  // sur le stop et sur ce que le suivi dit de l'affaire.
  const ouverts = await toutesLesLignes(() =>
    db.from('stops').select('*').in('statut', ['A_LIVRER', 'EN_COURS']).order('id'));
  const { stops: signales, compteurs } = detecter(await attacheArcParPaquets(db, ouverts), aujourdhuiParis());
  if (arcSansStop.length) compteurs.FINIE_SANS_STOP = arcSansStop.length;
  if (paiement.length) compteurs.PAIEMENT_ATTENTE = paiement.length;

  return {
    jours: ARC_JOURS_A_PLANIFIER,
    depuis: tout || suivi ? null : depuis,
    suivi,
    arc: arcSansStop,
    paiement,
    stops: signales,
    compteurs,
    anomalies: ANOMALIES,
  };
}

// Comme attacheArc, par paquets de 50 références : la liste de tous les stops
// ouverts dépasserait la longueur d'URL acceptée pour un seul filtre.
async function attacheArcParPaquets(db, stops) {
  const refs = [...new Set((stops || []).map(s => s.arc_reference).filter(Boolean))];
  const parRef = {};
  for (let i = 0; i < refs.length; i += 50) {
    const { data, error } = await db.from('arc_commandes').select(ARC_COLS).in('reference_complete', refs.slice(i, i + 50));
    if (error) throw error;
    for (const c of data || []) parRef[c.reference_complete] = c;
  }
  return (stops || []).map(s => ({ ...s, arc: s.arc_reference ? (parRef[s.arc_reference] || null) : null }));
}


// ── Historique (console ADV) ───────────────────────────────────────────────
// Retrouver une livraison passée, toutes dates confondues, et ses photos :
// réclamation d'un client, preuve de dépôt à lui envoyer.
const BUCKET_PHOTOS          = 'livraisons-photos';
const HISTORIQUE_MAX         = 50;
const DUREE_LIEN_HISTORIQUE  = 60 * 60; // 1 h : le temps de consulter la fiche

// Colonnes utiles à la liste de résultats (pas de lien photo : juste le compte).
const HISTORIQUE_COLS = [
  'id', 'societe', 'adresse', 'numero_affaire', 'reference_client', 'arc_reference',
  'societe_livraison', 'statut', 'date_tournee', 'tournee', 'livre_le', 'created_at',
  'stop_photos(id, type)',
].join(', ');

// Chemin de l'objet Storage à partir du lien signé enregistré dans stop_photos.
// Les liens signés expirent (30 jours pour le colissage) : la fiche en refait
// un à chaque ouverture, pour la consultation et pour le téléchargement.
function cheminPhoto(url) {
  const m = new RegExp(`/object/sign/${BUCKET_PHOTOS}/([^?]+)`).exec(url || '');
  try { return m ? decodeURIComponent(m[1]) : null; } catch { return null; }
}

async function photosFraiches(adminDb, photos) {
  const stockage = adminDb.storage.from(BUCKET_PHOTOS);
  const liste = await Promise.all((photos || []).map(async p => {
    const chemin = cheminPhoto(p.photo_url);
    if (!chemin) return { ...p, url_telechargement: p.photo_url, fichier: null };
    const [vue, telechargement] = await Promise.all([
      stockage.createSignedUrl(chemin, DUREE_LIEN_HISTORIQUE),
      // ?download=<nom> : le navigateur enregistre le fichier au lieu de l'afficher
      stockage.createSignedUrl(chemin, DUREE_LIEN_HISTORIQUE, { download: chemin }),
    ]);
    const urlVue = vue.data?.signedUrl || p.photo_url;
    return {
      ...p,
      photo_url:          urlVue,
      url_telechargement: telechargement.data?.signedUrl || urlVue,
      fichier:            chemin,
    };
  }));
  return liste.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

module.exports = async function handler(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const db = getDB();
  const role = session.users.role;
  ARC_COLS = await colonnesArc(db, ARC_COLS_BASE);

  if (req.method === 'GET') {
    // Planning des sorties (bêta) : ?sorties=1&from=YYYY-MM-DD&to=YYYY-MM-DD
    // Stops + commandes ARC pas encore finies, réservé ADV et ADMIN.
    // Hébergé ici pour rester sous la limite de 12 fonctions Vercel Hobby.
    if (req.query.sorties === '1') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      try {
        return res.status(200).json(await lireSorties(db, req.query.from, req.query.to));
      } catch (e) {
        return res.status(e.status || 500).json({ error: e.message });
      }
    }

    // Planning atelier (bêta) : ?atelier=1
    // Affaires en fabrication, planifiées, en appro ou en attente. ADV et ADMIN.
    if (req.query.atelier === '1') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      try {
        return res.status(200).json(await lireAtelier(db));
      } catch (e) {
        return res.status(e.status || 500).json({ error: e.message });
      }
    }

    // Planning des sorties (bêta) : historique des dates d'un stop
    // ?sorties=historique&stop_id=...
    if (req.query.sorties === 'historique') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      try {
        return res.status(200).json(await historiqueDates(db, String(req.query.stop_id || '')));
      } catch (e) {
        return res.status(e.status || 500).json({ error: e.message });
      }
    }

    // Historique : ?historique=search&q=...  (liste) · ?historique=stop&id=... (fiche)
    // Hébergé ici pour rester sous la limite de 12 fonctions Vercel Hobby.
    if (req.query.historique === 'search') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      const q = String(req.query.q || '').trim();

      let query = db.from('stops').select(HISTORIQUE_COLS)
        .order('date_tournee', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(HISTORIQUE_MAX);
      if (q) {
        // Société, n° d'affaire, référence client, commande ARC ou adresse.
        // Les virgules et parenthèses casseraient la syntaxe PostgREST : on les retire.
        const motif = `%${q.replace(/[,()]/g, ' ')}%`;
        query = query.or([
          `societe.ilike.${motif}`, `numero_affaire.ilike.${motif}`, `reference_client.ilike.${motif}`,
          `arc_reference.ilike.${motif}`, `adresse.ilike.${motif}`,
        ].join(','));
      } else {
        // Sans recherche : les dernières livraisons effectuées
        query = query.eq('statut', 'LIVRE');
      }
      const { data, error } = await query;
      if (error) return res.status(500).json({ error: error.message });

      const stops = (data || []).map(({ stop_photos, ...s }) => ({
        ...s,
        nb_photos:    (stop_photos || []).length,
        nb_depot:     (stop_photos || []).filter(p => p.type === 'livraison').length,
        nb_colissage: (stop_photos || []).filter(p => p.type !== 'livraison').length,
      }));
      return res.status(200).json({ q, max: HISTORIQUE_MAX, stops });
    }

    if (req.query.historique === 'stop') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      const id = String(req.query.id || '').trim();
      if (!id) return res.status(400).json({ error: 'id requis' });

      const { data, error } = await db
        .from('stops').select('*, stop_photos(id, photo_url, type, created_at)')
        .eq('id', id).maybeSingle();
      if (error) return res.status(500).json({ error: error.message });
      if (!data) return res.status(404).json({ error: 'Stop introuvable' });

      const [stop] = await attacheArc(db, [data]);
      try {
        stop.stop_photos = await photosFraiches(getAdminDB(), stop.stop_photos);
      } catch (e) {
        // Storage indisponible : on garde les liens enregistrés, quitte à ce qu'ils aient expiré
        console.error('Historique : liens photo non renouvelés', e.message);
        stop.stop_photos = (stop.stop_photos || []).map(p => ({ ...p, url_telechargement: p.photo_url, fichier: null }));
      }
      return res.status(200).json(stop);
    }

    // Recherche d'une commande ARC pour créer un stop : ?arc=search&q=...
    // Hébergé ici pour rester sous la limite de 12 fonctions Vercel Hobby.
    // Lit la table alimentée chaque nuit par le script ARC (arc_commandes).
    if (req.query.arc === 'search') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      const q = String(req.query.q || '').trim();

      let query = db
        .from('arc_commandes')
        .select(ARC_COLS)
        .or('type_document.eq.ARC,type_document.is.null')
        .order('date_document', { ascending: false, nullsFirst: false })
        .limit(20);
      if (q) {
        // Recherche sur la référence complète, la société ou le n° de document.
        // Les virgules et parenthèses casseraient la syntaxe PostgREST : on les retire.
        const motif = `%${q.replace(/[,()]/g, ' ')}%`;
        query = query.or(`reference_complete.ilike.${motif},societe.ilike.${motif},numero_document.ilike.${motif}`);
      }
      const { data, error } = await query;
      if (error) return res.status(500).json({ error: error.message });

      // Une commande qui a déjà un stop est signalée, pas cachée : une
      // relivraison reste possible.
      const refs = (data || []).map(c => c.reference_complete);
      let dejaStop = new Set();
      if (refs.length) {
        const { data: existants } = await db
          .from('stops').select('arc_reference').in('arc_reference', refs);
        dejaStop = new Set((existants || []).map(s => s.arc_reference));
      }
      // L'ancienne version d'un ARC réémis n'est pas proposée : on rattache à celle qui fait foi
      return res.status(200).json((data || []).filter(c => !estRemplacee(c))
        .map(c => ({ ...c, deja_stop: dejaStop.has(c.reference_complete) })));
    }

    // Affaires à signaler : ?arc=a_signaler (ou l'ancien nom ?arc=a_planifier,
    // gardé le temps que les navigateurs rechargent la page)
    if (req.query.arc === 'a_signaler' || req.query.arc === 'a_planifier') {
      if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      try {
        return res.status(200).json(await aSignaler(db, req.query.tout === '1'));
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // Magasin, onglet « À préparer » : tout ce qui n'est pas encore validé,
    // quelle que soit la date (un stop créé au statut « fini » n'a souvent
    // pas encore de date de tournée). Sans date d'abord, puis par date.
    if (req.query.magasin === 'a_preparer') {
      if (!['MAGASIN', 'ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
      const { data, error } = await db
        .from('stops').select('*, stop_photos(id, photo_url, type, created_at)')
        .eq('magasin_valide', false)
        .not('statut', 'in', '(LIVRE,ANNULE)')
        .order('date_tournee', { ascending: true, nullsFirst: true })
        .order('ordre', { ascending: true });
      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json(await attacheArc(db, data));
    }

    // Plage de dates : ?from=YYYY-MM-DD&to=YYYY-MM-DD (vue semaine magasin)
    const { from: rFrom, to: rTo } = req.query;
    const date = req.query.date || new Date().toISOString().split('T')[0];

    let query = db.from('stops').select('*, stop_photos(id, photo_url, type, created_at)');

    if (rFrom && rTo) {
      query = query
        .gte('date_tournee', rFrom)
        .lte('date_tournee', rTo)
        .order('date_tournee', { ascending: true })
        .order('ordre', { ascending: true });
    } else {
      query = query.eq('date_tournee', date).order('ordre', { ascending: true });
    }

    // Livreur : ses camions seulement, et uniquement ce que le magasin a
    // validé ET que l'ADV a placé dans une tournée. Avant, tout stop du jour
    // apparaissait, avec la mention « En attente de préparation magasin ».
    if (role === 'LIVREUR') {
      query = query
        .eq('societe_livraison', 'ATRIAL')
        .eq('magasin_valide', true)
        .not('tournee', 'is', null)
        .neq('statut', 'ANNULE');
    }
    // Magasin : rien à préparer pour une livraison annulée
    if (role === 'MAGASIN') query = query.neq('statut', 'ANNULE');

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json(await attacheArc(db, data));
  }

  // Planning des sorties (bêta) : modifier la date de sortie d'un stop
  // POST ?sorties=date  { stop_id, date }  — ADV et ADMIN, tracé dans activity_logs
  if (req.method === 'POST' && req.query.sorties === 'date') {
    if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
    const { stop_id, date } = req.body || {};
    try {
      return res.status(200).json(await modifierDateSortie(db, stop_id, date, session.users.identifiant));
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message });
    }
  }

  // Planning des sorties (bêta) : modifier le mode de sortie d'un stop
  // POST ?sorties=mode  { stop_id, mode }  — mode : PL, VL, TRANS ou ENLEV.
  // ADV et ADMIN, tracé dans activity_logs
  if (req.method === 'POST' && req.query.sorties === 'mode') {
    if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
    const { stop_id, mode } = req.body || {};
    try {
      return res.status(200).json(await modifierModeSortie(db, stop_id, mode, session.users.identifiant));
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message });
    }
  }

  // Planning des sorties : adresse de livraison d'une affaire sans stop
  // POST ?sorties=coordonnees  { arc_reference, adresse, telephone }  — ADV et ADMIN
  if (req.method === 'POST' && req.query.sorties === 'coordonnees') {
    if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
    const { arc_reference, adresse, telephone } = req.body || {};
    try {
      return res.status(200).json(await enregistrerAdresseArc(db, arc_reference, { adresse, telephone }, session.users.identifiant));
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message });
    }
  }

  // Masquer / réafficher une commande ARC dans « Affaires à planifier » :
  // POST ?arc=masquer  { reference_complete, masque: true|false }
  if (req.method === 'POST' && req.query.arc === 'masquer') {
    if (!['ADV', 'ADMIN'].includes(role)) return res.status(403).json({ error: 'Accès refusé' });
    const { reference_complete, masque = true } = req.body || {};
    if (!reference_complete) return res.status(400).json({ error: 'reference_complete requis' });

    const { error } = masque
      ? await db.from('arc_masques').upsert({ reference_complete, masque_par: session.users.id })
      : await db.from('arc_masques').delete().eq('reference_complete', reference_complete);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ reference_complete, masque: !!masque });
  }

  if (req.method === 'POST') {
    if (!['ADV', 'ADMIN', 'LIVREUR'].includes(role)) {
      return res.status(403).json({ error: 'Accès refusé' });
    }

    const {
      numero_affaire,
      societe,
      adresse,
      telephone,
      societe_livraison,
      tournee,
      vehicule,
      lieu_livraison,
      date_tournee,
      latitude,
      longitude,
      ordre,
      type_produit,
      groupe_livraison,
      reference_client,
      arc_reference,
      sav,
      commentaire,
    } = req.body;

    // Commentaire libre de l'ADV (ce que l'on livre, précisions de facturation)
    const commentaireAdv = ['ADV', 'ADMIN'].includes(role) ? String(commentaire == null ? '' : commentaire).trim() : '';
    if (commentaireAdv.length > 500) {
      return res.status(400).json({ error: 'Commentaire trop long (500 caractères au plus)' });
    }

    // Livraison SAV : ajout pour un client (facture Prodevis), hors suivi
    // d'affaires. Décision ADV / admin. Elle peut se rattacher à l'affaire
    // d'origine : le lien va dans sav_arc_reference, jamais dans arc_reference,
    // pour que ni le suivi d'affaires ni la fermeture automatique ne prennent le
    // SAV pour la livraison de la commande.
    const estSav = !!sav && ['ADV', 'ADMIN'].includes(role);
    const savOrigine = estSav ? (String(arc_reference || '').trim() || null) : null;

    if (!societe || !adresse || !societe_livraison) {
      return res.status(400).json({ error: 'societe, adresse et societe_livraison sont requis' });
    }

    const VALID_SOCIETES_LIVRAISON = ['ATRIAL', 'ENLEVEMENT', 'TRANSPORTEUR'];
    if (!VALID_SOCIETES_LIVRAISON.includes(societe_livraison)) {
      return res.status(400).json({ error: 'societe_livraison invalide' });
    }

    // Pas de livraison pour une affaire dont le règlement n'est pas validé dans
    // le suivi d'affaires (hors SAV, qui ne porte pas de commande ARC).
    if (arc_reference && !estSav) {
      const { data: cde } = await db.from('arc_commandes')
        .select('statut_suivi').eq('reference_complete', arc_reference).maybeSingle();
      if (cde && cde.statut_suivi === STATUT_PAIEMENT_ATTENTE) {
        return res.status(409).json({ error: MESSAGE_PAIEMENT_ATTENTE });
      }
    }

    const VALID_TOURNEES = [
      'ENLEVEMENT', 'TOURNEE LUNDI', 'MARDI T06-T83EST',
      'MERCREDI T13', 'TOURNEE JEUDI', 'VENDREDI T83 OUEST',
      'LIVRAISON CHANTIER', 'TRANSPORTEUR',
    ];
    if (tournee && !VALID_TOURNEES.includes(tournee)) {
      return res.status(400).json({ error: 'tournee invalide' });
    }

    const VALID_VEHICULES = ['PL', 'VL'];
    if (vehicule && !VALID_VEHICULES.includes(vehicule)) {
      return res.status(400).json({ error: 'vehicule invalide' });
    }

    const VALID_TYPES = ['PVC', 'ALU', 'MIXTE'];
    if (type_produit && !VALID_TYPES.includes(type_produit)) {
      return res.status(400).json({ error: 'type_produit invalide' });
    }

    const VALID_LIEUX = ['CHANTIER', 'DEPOT'];
    if (lieu_livraison && !VALID_LIEUX.includes(lieu_livraison)) {
      return res.status(400).json({ error: 'lieu_livraison invalide' });
    }

    // Géocodage automatique via TomTom (non bloquant)
    let geoLat = latitude || null;
    let geoLng = longitude || null;
    if (adresse && !geoLat) {
      const geo = await geocoder(adresse);
      if (geo) { geoLat = geo.latitude; geoLng = geo.longitude; }
    }

    const { data, error } = await db
      .from('stops')
      .insert({
        societe:           societe           || null,
        adresse:           adresse           || null,
        telephone:         telephone         || null,
        latitude:          geoLat,
        longitude:         geoLng,
        numero_affaire:    numero_affaire    || null,
        societe_livraison: societe_livraison || 'ATRIAL',
        tournee:           tournee           || null,
        // Poids lourd d'office : l'ADV le change au besoin
        vehicule:          vehicule          || 'PL',
        lieu_livraison:    lieu_livraison    || 'CHANTIER',
        statut:            'A_LIVRER',
        ordre:             ordre             || 99,
        date_tournee:      date_tournee      || new Date().toISOString().split('T')[0],
        type_produit:      type_produit      || null,
        groupe_livraison:  groupe_livraison  || null,
        reference_client:  reference_client  || null,
        // Clé de la commande ARC choisie dans la liste (jamais saisie) : c'est
        // par elle que le script nocturne ramène l'adresse sur la commande.
        arc_reference:     estSav ? null : (arc_reference || null),
        origine:           role === 'LIVREUR' ? 'livreur' : 'adv',
        // Envoyé seulement s'il est coché : la création ordinaire ne dépend
        // pas de la colonne (migration 20261118_stop_sav.sql).
        ...(estSav ? { sav: true } : {}),
        // Affaire d'origine du SAV (migration 20261218_sav_affaire.sql)
        ...(savOrigine ? { sav_arc_reference: savOrigine } : {}),
        // Idem : envoyé seulement s'il est rempli (migration 20261201_commentaire_adv.sql)
        ...(commentaireAdv ? { commentaire_adv: commentaireAdv } : {}),
      })
      .select('*, stop_photos(id, photo_url, type, created_at)')
      .single();

    if (error) {
      if (String(error.message).includes('sav_arc_reference')) {
        return res.status(500).json({ error: 'Rattacher un SAV à une affaire demande une mise à jour de la base (20261218_sav_affaire.sql). Créez le SAV sans affaire en attendant.' });
      }
      return res.status(500).json({ error: error.message });
    }
    const [stop] = await attacheArc(db, [data]);
    return res.status(201).json(stop);
  }

  return res.status(405).json({ error: 'Méthode non autorisée' });
};
