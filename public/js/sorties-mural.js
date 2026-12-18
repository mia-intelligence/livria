/* ── LIVRIAL — Planning des sorties (bêta) : vue 3 jours / affichage mural ────
   Vue principale de l'onglet (/sorties). Écran 1920 × 1080. Jours ouvrés glissants
   à partir d'aujourd'hui ou d'une date choisie au calendrier, rafraîchissement
   automatique toutes les minutes.
   Lecture par client puis par chantier ; les enlèvements sont dans une fenêtre à
   part ; un jour trop chargé défile lentement (demandes de Michel, 30/11/2026).
   Mêmes données que la vue bureau : /api/stops?sorties=1 (ADV et ADMIN). */

(function () {
  'use strict';

  const RAFRAICHISSEMENT_MS = 60000;
  const JOURS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
  const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  // Bornes de la navigation, en jours ouvrés autour d'aujourd'hui (environ un an)
  const RECUL_MAX = 260, AVANCE_MAX = 260;
  // Au-delà de cet écart (en jours) entre la période affichée et aujourd'hui,
  // les indicateurs du jour sont lus à part (l'API limite la période à 31 jours).
  const ECART_MAX_UNE_LECTURE = 20;

  // Colonnes d'étiquettes d'un jour : deux tant que tout tient, puis trois, puis quatre.
  const COLS_MIN = 2, COLS_MAX = 4;
  // Défilement lent d'un jour qui déborde même sur quatre colonnes
  const DEFILE_PAS_MS = 50, DEFILE_PX_PAR_S = 14, DEFILE_PAUSE_MS = 5000;

  // Libellés courts de l'affichage mural (expliqués dans la légende)
  const PROD   = { GAGNEE: 'GAG.', APPRO: 'APPRO', FAB: 'FAB', FINI: 'FINI' };
  const SORTIE = { NON_PRETE: 'NON PRÊTE', PREPARATION: 'PRÉPA.', PRETE: 'PRÊTE', EN_LIVRAISON: 'EN LIV.', LIVREE: 'LIVRÉE', ENLEVEE: 'ENLEVÉE' };
  const FAMILLES = [['alu', 'ALU'], ['pvc', 'PVC'], ['autres', 'AUT'], ['vr', 'VR'], ['vit', 'VIT']];
  const ORDRE_MODE = { PL: 1, VL: 2, TRANS: 3, ENLEV: 4 };
  const BLOCS = [['LIVRAISONS ATRIAL', 'atrial', s => s.mode === 'PL' || s.mode === 'VL'], ['TRANSPORTEUR', 'trans', s => s.mode === 'TRANS']];

  let nbJours = 3;      // 3 ou 4 jours affichés
  let decalage = 0;     // en jours ouvrés par rapport à aujourd'hui
  let donnees = null;   // dernière réponse correcte de l'API
  let majOk = null;     // heure de la dernière mise à jour réussie
  let enlevOuvert = null;         // jour (AAAA-MM-JJ) dont la fenêtre des enlèvements est ouverte
  const defilement = new Map();   // jour → { pos, pause } : position du défilement lent

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const deux = n => String(n).padStart(2, '0');
  const iso = d => d.getFullYear() + '-' + deux(d.getMonth() + 1) + '-' + deux(d.getDate());
  const heure = d => deux(d.getHours()) + ':' + deux(d.getMinutes());
  const ouvre = d => d.getDay() !== 0 && d.getDay() !== 6;
  const REGEX_DATE = /^\d{4}-\d{2}-\d{2}$/;

  // Jour ouvré situé à n jours ouvrés de d (n peut être négatif). Le week-end est sauté.
  function jourOuvre(d, n) {
    const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const pas = n < 0 ? -1 : 1;
    while (!ouvre(r)) r.setDate(r.getDate() + 1);          // un samedi ou dimanche part du lundi
    for (let i = 0; i < Math.abs(n); ) { r.setDate(r.getDate() + pas); if (ouvre(r)) i++; }
    return r;
  }
  // Les jours affichés : { date, iso, rang } ; rang 0 = aujourd'hui (ou prochain jour ouvré)
  function joursAffiches() {
    const base = new Date();
    return Array.from({ length: nbJours }, (_, i) => {
      const d = jourOuvre(base, decalage + i);
      return { date: d, iso: iso(d), rang: decalage + i };
    });
  }
  // Nombre de jours ouvrés entre aujourd'hui et une date (négatif dans le passé).
  // Un samedi ou un dimanche compte comme le lundi suivant.
  function ecartOuvre(cible) {
    const base = jourOuvre(new Date(), 0), but = jourOuvre(cible, 0);
    const pas = but < base ? -1 : 1;
    let n = 0;
    for (const d = new Date(base); iso(d) !== iso(but) && Math.abs(n) < 400; ) { d.setDate(d.getDate() + pas); if (ouvre(d)) n += pas; }
    return n;
  }
  const dateLongue = d => JOURS[d.getDay()] + ' ' + d.getDate() + ' ' + MOIS[d.getMonth()];

  // ── Mise à l'échelle : la scène 1920 × 1080 remplit l'écran sans défiler ──
  function ajusterEchelle() {
    const e = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
    const s = $('scene');
    s.style.transform = 'scale(' + e + ')';
    s.style.left = Math.max(0, (window.innerWidth - 1920 * e) / 2) + 'px';
    s.style.top  = Math.max(0, (window.innerHeight - 1080 * e) / 2) + 'px';
  }

  // ── Accès ─────────────────────────────────────────────────────────────────
  async function verifierAcces() {
    try {
      const res = await fetch('/api/auth/me');
      if (!res.ok) { window.location.href = '/'; return false; }
      const user = await res.json();
      if (!['ADV', 'ADMIN'].includes(user.role)) { window.location.href = '/'; return false; }
      $('btn-retour').href = user.role === 'ADMIN' ? '/admin' : '/adv';
      return true;
    } catch { window.location.href = '/'; return false; }
  }

  // ── Chargement ────────────────────────────────────────────────────────────
  // On lit toujours une période qui contient aujourd'hui, pour que les
  // indicateurs du haut restent ceux du jour même quand on a navigué.
  async function lire(from, to) {
    const res = await fetch('/api/stops?sorties=1&from=' + from + '&to=' + to);
    if (res.status === 401 || res.status === 403) { window.location.href = '/'; return null; }
    const corps = await res.json();
    if (!res.ok) throw new Error(corps.error || 'Erreur ' + res.status);
    return corps;
  }

  async function charger() {
    const jours = joursAffiches();
    const auj = iso(jourOuvre(new Date(), 0));
    const debut = jours[0].iso, fin = jours[jours.length - 1].iso;
    const from = [debut, auj].sort()[0];
    const to   = [fin, auj].sort()[1];
    try {
      let corps;
      if ((Date.parse(to) - Date.parse(from)) / 86400000 <= ECART_MAX_UNE_LECTURE) {
        corps = await lire(from, to);
        if (!corps) return;
      } else {
        // Date choisie loin d'aujourd'hui : la période affichée et le jour même sont lus à part
        const [periode, jour] = await Promise.all([lire(debut, fin), lire(auj, auj)]);
        if (!periode || !jour) return;
        const vues = new Set(periode.sorties.map(s => s.cle));
        corps = Object.assign({}, periode, { aujourdhui: jour.aujourdhui, sorties: periode.sorties.concat(jour.sorties.filter(s => !vues.has(s.cle))) });
      }
      donnees = corps;
      majOk = new Date();
      $('maj').className = '';
      $('maj').textContent = 'Mis à jour à ' + heure(majOk);
    } catch (e) {
      // On garde le dernier affichage correct et on signale le problème
      $('maj').className = 'erreur';
      $('maj').textContent = majOk ? 'Mise à jour impossible depuis ' + heure(majOk) : 'Chargement impossible';
    }
    afficher();
  }

  // ── Rendu ─────────────────────────────────────────────────────────────────
  // Lecture par client, puis par mode (PL avant VL), puis par chantier.
  function trier(liste) {
    return liste.slice().sort((a, b) =>
      String(a.client).localeCompare(String(b.client), 'fr')
      || (ORDRE_MODE[a.mode] - ORDRE_MODE[b.mode])
      || String(a.chantier).localeCompare(String(b.chantier), 'fr')
      || String(a.numero).localeCompare(String(b.numero), 'fr'));
  }

  // Étiquette d'une affaire. Le nom du client n'y figure plus : il est écrit une
  // seule fois au-dessus de ses affaires (voir groupes). La première ligne porte
  // la référence du chantier, dans la couleur du type de sortie (--mode-* dans
  // sorties.css). La bande de gauche reste réservée à l'état (prête, retard, réalisée).
  function carte(s) {
    const cl = ['mu-carte', 'm-' + String(s.mode || '').toLowerCase()];
    if (s.realisee) cl.push('realisee'); else if (s.retard) cl.push('retard'); else if (s.prete_au_depart) cl.push('prete');
    if (s.paiement_attente) cl.push('paiement');
    const qte = FAMILLES.filter(([c]) => s[c]).map(([c, lib]) => s[c] + ' ' + lib).join(' · ') || s.description || 'Contenu non détaillé';
    const cp = s.production === 'FINI' ? 'ok' : '';
    const cs = s.sortie === 'PRETE' ? 'ok' : (s.sortie === 'EN_LIVRAISON' ? 'cours' : '');
    return '<div class="' + cl.join(' ') + '" data-cle="' + esc(s.cle) + '" role="button" tabindex="0" aria-label="Ouvrir la fiche '
      + esc(s.numero) + ', ' + esc(s.client) + '">'
      + '<span class="mu-c1">' + (s.mode === 'PL' || s.mode === 'VL' ? '<span class="mode">' + s.mode + '</span>' : '')
      + (s.sav ? '<span class="sav">SAV</span>' : '')
      + '<span class="chantier">' + esc(s.chantier || s.numero || 'Sans référence') + '</span></span>'
      + '<span class="mu-c2">' + esc(qte) + '</span>'
      + '<span class="mu-c3"><span class="statuts"><span class="' + cp + '">' + (PROD[s.production] || esc(s.production)) + '</span>'
      + ' <span class="pt">·</span> <span class="' + cs + '">' + (SORTIE[s.sortie] || esc(s.sortie)) + '</span></span>'
      + (s.paiement_attente ? '<span class="paie">PAIEMENT</span>' : '')
      + (s.retard ? '<span class="ret">RETARD</span>' : '') + '</span></div>';
  }

  // Les affaires d'une liste triée, regroupées sous le nom de leur client.
  function groupes(liste) {
    const parClient = [];
    for (const s of liste) {
      const nom = s.client || 'Client non renseigné';
      const dernier = parClient[parClient.length - 1];
      if (dernier && dernier.nom === nom) dernier.sorties.push(s); else parClient.push({ nom, sorties: [s] });
    }
    return parClient.map(g => '<div class="mu-groupe"><div class="mu-client"><span>' + esc(g.nom) + '</span>'
      + (g.sorties.length > 1 ? '<b>' + g.sorties.length + '</b>' : '') + '</div>' + g.sorties.map(carte).join('') + '</div>').join('');
  }

  function bloc(titre, type, liste) {
    return '<div class="mu-bloc b-' + type + '"><div class="mu-bloc-haut"><span>' + titre + '</span><b>' + liste.length + '</b></div>'
      + (liste.length ? '<div class="mu-groupes">' + groupes(liste) + '</div>' : '<span class="mu-vide">Aucune livraison ATRIAL</span>')
      + '</div>';
  }

  // Enlèvements d'un jour : sortis du tableau, annoncés par un bouton qui ouvre leur fenêtre.
  function boutonEnlevements(jour, liste) {
    if (!liste.length) return '';
    const faits = liste.filter(s => s.realisee).length;
    return '<button type="button" class="mu-enlev" data-enlev="' + jour + '"><b>' + liste.length + '</b> '
      + (liste.length > 1 ? 'sorties en enlèvement' : 'sortie en enlèvement')
      + (faits ? '<span class="faits">' + faits + (faits > 1 ? ' enlevées' : ' enlevée') + '</span>' : '')
      + '<span class="voir">Voir ›</span></button>';
  }

  // ── Fenêtre des enlèvements d'un jour ─────────────────────────────────────
  function afficherFenetre() {
    const f = $('fenetre');
    const liste = enlevOuvert && donnees ? trier(donnees.sorties.filter(s => s.date === enlevOuvert && s.mode === 'ENLEV')) : [];
    if (!enlevOuvert || !liste.length) { enlevOuvert = null; f.hidden = true; return; }
    const d = new Date(enlevOuvert + 'T12:00:00');
    const faits = liste.filter(s => s.realisee).length;
    $('fenetre-titre').textContent = 'Enlèvements clients · ' + dateLongue(d);
    $('fenetre-nb').textContent = liste.length + (liste.length > 1 ? ' sorties' : ' sortie') + (faits ? ' · ' + faits + (faits > 1 ? ' enlevées' : ' enlevée') : '');
    $('fenetre-corps').innerHTML = '<div class="mu-groupes">' + groupes(liste) + '</div>';
    f.hidden = false;
  }
  function ouvrirFenetre(jour) { enlevOuvert = jour; afficherFenetre(); $('fenetre-fermer').focus(); }
  function fermerFenetre() { enlevOuvert = null; $('fenetre').hidden = true; }

  // ── Colonnes et défilement ────────────────────────────────────────────────
  // Après le rendu : chaque jour passe sur trois puis quatre colonnes tant qu'il
  // déborde. S'il déborde encore, il défile lentement (classe « defile »).
  function ajusterJours() {
    document.querySelectorAll('.mu-jour').forEach(jour => {
      const zone = jour.querySelector('.mu-cols');
      let cols = COLS_MIN;
      jour.style.setProperty('--cols', cols);
      while (cols < COLS_MAX && zone.scrollHeight > zone.clientHeight + 1) jour.style.setProperty('--cols', ++cols);
      const deborde = zone.scrollHeight > zone.clientHeight + 1;
      zone.classList.toggle('defile', deborde);
      jour.classList.toggle('defile', deborde);
      const etat = defilement.get(zone.dataset.jour);
      if (deborde && etat) zone.scrollTop = etat.pos;          // on reprend où on en était
      if (!deborde) defilement.delete(zone.dataset.jour);
    });
  }
  // Un pas de défilement : descente lente, pause en bas, retour en haut, pause.
  // Le défilement s'arrête sous la souris, pour laisser cliquer une étiquette.
  function defiler() {
    document.querySelectorAll('.mu-cols.defile').forEach(zone => {
      const max = zone.scrollHeight - zone.clientHeight;
      let etat = defilement.get(zone.dataset.jour);
      if (!etat) defilement.set(zone.dataset.jour, etat = { pos: 0, pause: DEFILE_PAUSE_MS });
      if (zone.matches(':hover') || !$('fenetre').hidden || !$('voile').hidden) { etat.pos = zone.scrollTop; return; }
      if (etat.pause > 0) { etat.pause -= DEFILE_PAS_MS; return; }
      if (etat.pos >= max) { etat.pos = 0; etat.pause = DEFILE_PAUSE_MS; }
      else {
        etat.pos = Math.min(max, etat.pos + DEFILE_PX_PAR_S * DEFILE_PAS_MS / 1000);
        if (etat.pos >= max) etat.pause = DEFILE_PAUSE_MS;
      }
      zone.scrollTop = etat.pos;
    });
  }

  function etiquetteRang(r) { return r === 0 ? 'AUJOURD’HUI' : (r > 0 ? 'J+' + r : 'J' + r); }

  function afficher() {
    const jours = joursAffiches();
    const zone = $('jours');
    zone.style.gridTemplateColumns = 'repeat(' + nbJours + ', minmax(0, 1fr))';
    $('btn-3').setAttribute('aria-pressed', String(nbJours === 3));
    $('btn-4').setAttribute('aria-pressed', String(nbJours === 4));
    $('btn-prec').disabled = decalage <= -RECUL_MAX;
    $('btn-suiv').disabled = decalage >= AVANCE_MAX;

    // Le bouton « Aujourd'hui » ouvre le calendrier ; il rappelle la date quand on a navigué
    const premier = jours[0].date;
    $('btn-auj').firstChild.textContent = decalage === 0 ? 'Aujourd’hui' : premier.getDate() + ' ' + MOIS[premier.getMonth()];
    $('btn-retour-auj').hidden = decalage === 0;
    $('choix-date').value = jours[0].iso;

    if (!donnees) { zone.innerHTML = ''; return; }
    const sorties = donnees.sorties;

    zone.innerHTML = jours.map(j => {
      const duJour = trier(sorties.filter(s => s.date === j.iso));
      const t = FAMILLES.map(([c]) => duJour.reduce((n, s) => n + (s[c] || 0), 0));
      // ATRIAL toujours affiché, même vide ; TRANSPORTEUR à la suite s'il y en a
      const blocs = BLOCS.map(([titre, type, filtre]) => [titre, type, duJour.filter(filtre)])
        .filter(([, type, liste]) => type === 'atrial' || liste.length);
      return '<section class="mu-jour' + (j.rang === 0 ? ' aujourdhui' : '') + '">'
        + '<div class="mu-jour-haut"><span class="tag">' + etiquetteRang(j.rang) + '</span>'
        + '<h2>' + JOURS[j.date.getDay()] + ' ' + j.date.getDate() + (j.rang < 0 || j.rang > 5 ? ' ' + MOIS[j.date.getMonth()] : '') + '</h2>'
        + '<span class="nb">' + duJour.length + '</span><span class="lib">' + (duJour.length > 1 ? 'sorties' : 'sortie') + '</span></div>'
        + '<div class="mu-totaux">' + t[0] + ' ALU · ' + t[1] + ' PVC · ' + t[2] + ' autres · ' + t[3] + ' VR · ' + t[4] + ' VIT</div>'
        + '<div class="mu-cols" data-jour="' + j.iso + '"><div class="mu-col">' + blocs.map(b => bloc(b[0], b[1], b[2])).join('') + '</div></div>'
        + boutonEnlevements(j.iso, duJour.filter(s => s.mode === 'ENLEV'))
        + '</section>';
    }).join('');
    ajusterJours();
    afficherFenetre();

    // Indicateurs : toujours ceux d'aujourd'hui
    const auj = sorties.filter(s => s.date === donnees.aujourdhui);
    const k = (v, lib, cl) => '<div class="mu-kpi ' + (cl || '') + '"><b>' + v + '</b><span>' + lib + '</span></div>';
    $('kpis').innerHTML =
      k(auj.length, 'sorties aujourd’hui')
      + k(auj.filter(s => s.realisee).length, 'réalisées', 'vert')
      + k(auj.filter(s => s.sortie === 'EN_LIVRAISON').length, 'en livraison', 'bleu')
      + k(sorties.filter(s => s.retard && jours.some(j => j.iso === s.date)).length, 'en retard', 'rouge');
  }

  // ── Démarrage ─────────────────────────────────────────────────────────────
  async function demarrer() {
    ajusterEchelle();
    window.addEventListener('resize', ajusterEchelle);
    const horloge = () => { $('horloge').textContent = heure(new Date()); };
    horloge(); setInterval(horloge, 15000);

    if (!(await verifierAcces())) return;

    // Fiche d'une affaire (sorties-fiche.js) : clic ou touche Entrée sur une étiquette
    const fiche = window.LivrialFiche.creer({
      sortie:    cle => (donnees ? donnees.sorties.find(s => s.cle === cle) : null),
      libelles:  () => donnees.libelles,
      recharger: () => charger(),
      carte:     '.mu-carte',
    });
    // Étiquettes du tableau et de la fenêtre des enlèvements
    $('scene').addEventListener('click', e => {
      const c = e.target.closest('.mu-carte[data-cle]');
      if (c) return fiche.ouvrir(c.dataset.cle);
      const b = e.target.closest('.mu-enlev[data-enlev]');
      if (b) return ouvrirFenetre(b.dataset.enlev);
      if (e.target === $('fenetre') || e.target.closest('#fenetre-fermer')) fermerFenetre();
    });
    $('scene').addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const c = e.target.closest('.mu-carte[data-cle]');
      if (c) { e.preventDefault(); fiche.ouvrir(c.dataset.cle); }
    });
    // Échap ferme la fenêtre des enlèvements, sauf si une fiche est ouverte par-dessus :
    // la fiche se ferme alors seule (écoute en phase de capture, avant celle de la fiche).
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('fenetre').hidden && $('voile').hidden) fermerFenetre();
    }, true);

    $('btn-prec').addEventListener('click', () => { decalage = Math.max(-RECUL_MAX, decalage - 1); charger(); });
    $('btn-suiv').addEventListener('click', () => { decalage = Math.min(AVANCE_MAX, decalage + 1); charger(); });
    // « Aujourd'hui » ouvre le calendrier : la date choisie devient le premier jour affiché
    const choix = $('choix-date');
    const borne = n => iso(jourOuvre(new Date(), n));
    choix.min = borne(-RECUL_MAX); choix.max = borne(AVANCE_MAX);
    $('btn-auj').addEventListener('click', () => {
      if (choix.showPicker) { try { choix.showPicker(); return; } catch (e) { /* calendrier indisponible */ } }
      choix.focus();
    });
    choix.addEventListener('change', () => {
      if (!REGEX_DATE.test(choix.value)) return;
      decalage = Math.max(-RECUL_MAX, Math.min(AVANCE_MAX, ecartOuvre(new Date(choix.value + 'T12:00:00'))));
      charger();
    });
    $('btn-retour-auj').addEventListener('click', () => { decalage = 0; charger(); });
    $('btn-3').addEventListener('click', () => { nbJours = 3; charger(); });
    $('btn-4').addEventListener('click', () => { nbJours = 4; charger(); });
    $('btn-plein').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
    });
    document.addEventListener('fullscreenchange', () => {
      $('btn-plein').textContent = document.fullscreenElement ? 'Quitter le plein écran' : 'Plein écran';
    });

    await charger();
    setInterval(charger, RAFRAICHISSEMENT_MS);   // rafraîchissement automatique
    setInterval(defiler, DEFILE_PAS_MS);         // défilement lent des jours qui débordent
  }

  // Exposé pour les essais
  window.LivrialMural = { ecartOuvre };

  demarrer();
})();
