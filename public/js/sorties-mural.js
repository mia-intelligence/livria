/* ── LIVRIAL — Planning des sorties (bêta) : vue 3 jours / affichage mural ────
   Vue principale de l'onglet (/sorties). Écran 1920 × 1080 en lecture seule, sans défilement. Jours ouvrés glissants
   à partir d'aujourd'hui, rafraîchissement automatique toutes les minutes.
   Mêmes données que la vue bureau : /api/stops?sorties=1 (ADV et ADMIN). */

(function () {
  'use strict';

  const RAFRAICHISSEMENT_MS = 60000;
  const JOURS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
  // Bornes de la navigation, en jours ouvrés autour d'aujourd'hui
  const RECUL_MAX = 5, AVANCE_MAX = 15;

  // Géométrie des étiquettes (doit rester identique à sorties.css)
  const HAUT_CARTE = 54, ECART = 3;
  const HAUT_BLOC = 24 + 3 + 3 + 3;   // titre + marges intérieures haut et bas + écart sous le titre
  const ECART_BLOCS = 6;

  // Libellés courts de l'affichage mural (expliqués dans la légende)
  const PROD   = { GAGNEE: 'GAG.', APPRO: 'APPRO', FAB: 'FAB', FINI: 'FINI' };
  const SORTIE = { NON_PRETE: 'NON PRÊTE', PREPARATION: 'PRÉPA.', PRETE: 'PRÊTE', EN_LIVRAISON: 'EN LIV.', LIVREE: 'LIVRÉE', ENLEVEE: 'ENLEVÉE' };
  const FAMILLES = [['alu', 'ALU'], ['pvc', 'PVC'], ['autres', 'AUT'], ['vr', 'VR']];
  const ORDRE_MODE = { PL: 1, VL: 2, TRANS: 3, ENLEV: 4 };

  let nbJours = 3;      // 3 ou 4 jours affichés
  let decalage = 0;     // en jours ouvrés par rapport à aujourd'hui
  let donnees = null;   // dernière réponse correcte de l'API
  let majOk = null;     // heure de la dernière mise à jour réussie

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const deux = n => String(n).padStart(2, '0');
  const iso = d => d.getFullYear() + '-' + deux(d.getMonth() + 1) + '-' + deux(d.getDate());
  const heure = d => deux(d.getHours()) + ':' + deux(d.getMinutes());
  const ouvre = d => d.getDay() !== 0 && d.getDay() !== 6;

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
  async function charger() {
    const jours = joursAffiches();
    const auj = iso(jourOuvre(new Date(), 0));
    const from = [jours[0].iso, auj].sort()[0];
    const to   = [jours[jours.length - 1].iso, auj].sort()[1];
    try {
      const res = await fetch('/api/stops?sorties=1&from=' + from + '&to=' + to);
      if (res.status === 401 || res.status === 403) { window.location.href = '/'; return; }
      const corps = await res.json();
      if (!res.ok) throw new Error(corps.error || 'Erreur ' + res.status);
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

  // ── Répartition en colonnes ───────────────────────────────────────────────
  // Les blocs d'un jour sont empilés sur toute la largeur du jour : LIVRAISONS
  // ATRIAL en premier, puis TRANSPORTEUR et ENLÈVEMENT CLIENT à la suite (demande
  // de Michel, 30/11/2026 : plus de colonne à part pour un seul transporteur).
  // Tous les blocs ont le même nombre de colonnes d'étiquettes, de largeur égale.
  const COLS_MIN = 2, COLS_MAX = 4;

  // Nombre de lignes d'étiquettes à partager entre n blocs empilés dans une hauteur h.
  const capacite = (h, n) => {
    const blocs = n || 1;
    return Math.max(0, Math.floor((h - blocs * (HAUT_BLOC - ECART) - (blocs - 1) * ECART_BLOCS) / (HAUT_CARTE + ECART)));
  };

  // Décide, pour un jour, du nombre de colonnes et des lignes accordées à chaque bloc.
  //   h : hauteur disponible sous l'en-tête du jour
  // Règle : deux colonnes égales tant que tout tient ; sinon trois, puis quatre.
  // Au-delà, le surplus est tronqué et annoncé (« + n sorties non affichées »).
  function repartir(atrial, trans, enlev, h) {
    const blocs = [['LIVRAISONS ATRIAL', atrial, 'atrial'], ['TRANSPORTEUR', trans, 'trans'], ['ENLÈVEMENT CLIENT', enlev, 'enlev']]
      .filter(([, cartes], i) => i === 0 || cartes.length)      // ATRIAL toujours affiché, même vide
      .map(([titre, cartes, type]) => ({ titre, cartes, type }));
    const dispo = capacite(h, blocs.length);
    // Un bloc vide occupe une ligne (« Aucune livraison ATRIAL »)
    const lignes = (b, cols) => Math.max(1, Math.ceil(b.cartes.length / cols));
    const total = cols => blocs.reduce((n, b) => n + lignes(b, cols), 0);

    let cols = COLS_MIN;
    while (cols < COLS_MAX && total(cols) > dispo) cols++;

    // Lignes accordées à chaque bloc : chacun garde au moins une ligne
    let reste = dispo;
    blocs.forEach((b, i) => {
      b.cols = cols;
      b.lignes = Math.max(1, Math.min(lignes(b, cols), reste - (blocs.length - 1 - i)));
      reste -= b.lignes;
    });
    return { cols, blocs };
  }

  // ── Rendu ─────────────────────────────────────────────────────────────────
  function trier(liste) {
    return liste.slice().sort((a, b) =>
      (ORDRE_MODE[a.mode] - ORDRE_MODE[b.mode])
      || String(a.client).localeCompare(String(b.client), 'fr')
      || String(a.numero).localeCompare(String(b.numero), 'fr'));
  }

  function carte(s) {
    // Couleur du type de sortie (nom du client et pastille) : voir --mode-* dans sorties.css.
    // La bande de gauche reste réservée à l'état (prête, retard, réalisée).
    const cl = ['mu-carte', 'm-' + String(s.mode || '').toLowerCase()];
    if (s.realisee) cl.push('realisee'); else if (s.retard) cl.push('retard'); else if (s.prete_au_depart) cl.push('prete');
    const qte = FAMILLES.filter(([c]) => s[c]).map(([c, lib]) => s[c] + ' ' + lib).join(' · ') || 'Contenu non détaillé';
    const cp = s.production === 'FINI' ? 'ok' : '';
    const cs = s.sortie === 'PRETE' ? 'ok' : (s.sortie === 'EN_LIVRAISON' ? 'cours' : '');
    return '<div class="' + cl.join(' ') + '" data-cle="' + esc(s.cle) + '" role="button" tabindex="0" aria-label="Ouvrir la fiche '
      + esc(s.numero) + ', ' + esc(s.client) + '">'
      + '<span class="mu-c1">' + (s.mode === 'PL' || s.mode === 'VL' ? '<span class="mode">' + s.mode + '</span>' : '')
      + '<span class="client">' + esc(s.client || 'Client non renseigné') + '</span><span class="chantier">' + esc(s.chantier) + '</span></span>'
      + '<span class="mu-c2">' + esc(qte) + '</span>'
      + '<span class="mu-c3"><span class="statuts"><span class="' + cp + '">' + (PROD[s.production] || esc(s.production)) + '</span>'
      + ' <span class="pt">·</span> <span class="' + cs + '">' + (SORTIE[s.sortie] || esc(s.sortie)) + '</span></span>'
      + (s.retard ? '<span class="ret">RETARD</span>' : '') + '</span></div>';
  }

  function bloc(b) {
    const place = b.cols * b.lignes;
    let cartes = b.cartes.map(carte);
    // Trop d'étiquettes même sur quatre colonnes : la dernière case annonce le reste
    if (cartes.length > place) {
      const cachees = cartes.length - (place - 1);
      cartes = cartes.slice(0, place - 1);
      cartes.push('<div class="mu-carte reste">+ ' + cachees + ' sorties non affichées</div>');
    }
    return '<div class="mu-bloc b-' + b.type + '"><div class="mu-bloc-haut"><span>' + b.titre + '</span><b>' + b.cartes.length + '</b></div>'
      + (cartes.length
          ? '<div class="mu-cartes" style="grid-template-columns:repeat(' + b.cols + ',minmax(0,1fr))">' + cartes.join('') + '</div>'
          : '<span class="mu-vide">Aucune livraison ATRIAL</span>')
      + '</div>';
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

    if (!donnees) { zone.innerHTML = ''; return; }
    const sorties = donnees.sorties;

    // Hauteur disponible pour les colonnes d'un jour (identique pour tous les jours)
    // scène 1080 − marges 20 − en-tête 54 − légende 24 − écarts 16 = 966 ;
    // jour : − bordures 2 − marges 12 − titre 28 − totaux 18 − écarts 8 = 898.
    const HAUT_COLS = 898;

    zone.innerHTML = jours.map(j => {
      const duJour = trier(sorties.filter(s => s.date === j.iso));
      const t = FAMILLES.map(([c]) => duJour.reduce((n, s) => n + (s[c] || 0), 0));
      const r = repartir(
        duJour.filter(s => s.mode === 'PL' || s.mode === 'VL'),
        duJour.filter(s => s.mode === 'TRANS'),
        duJour.filter(s => s.mode === 'ENLEV'), HAUT_COLS);
      return '<section class="mu-jour' + (j.rang === 0 ? ' aujourdhui' : '') + '">'
        + '<div class="mu-jour-haut"><span class="tag">' + etiquetteRang(j.rang) + '</span>'
        + '<h2>' + JOURS[j.date.getDay()] + ' ' + j.date.getDate() + '</h2>'
        + '<span class="nb">' + duJour.length + '</span><span class="lib">' + (duJour.length > 1 ? 'sorties' : 'sortie') + '</span></div>'
        + '<div class="mu-totaux">' + t[0] + ' ALU · ' + t[1] + ' PVC · ' + t[2] + ' autres · ' + t[3] + ' VR</div>'
        + '<div class="mu-cols"><div class="mu-col">' + r.blocs.map(bloc).join('') + '</div>'
        + '</div></section>';
    }).join('');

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
    $('jours').addEventListener('click', e => {
      const c = e.target.closest('.mu-carte[data-cle]');
      if (c) fiche.ouvrir(c.dataset.cle);
    });
    $('jours').addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const c = e.target.closest('.mu-carte[data-cle]');
      if (c) { e.preventDefault(); fiche.ouvrir(c.dataset.cle); }
    });

    $('btn-prec').addEventListener('click', () => { decalage = Math.max(-RECUL_MAX, decalage - 1); charger(); });
    $('btn-suiv').addEventListener('click', () => { decalage = Math.min(AVANCE_MAX, decalage + 1); charger(); });
    $('btn-auj').addEventListener('click', () => { decalage = 0; charger(); });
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
  }

  // Exposé pour les essais (seuils de passage sur trois puis quatre colonnes)
  window.LivrialMural = { capacite, repartir };

  demarrer();
})();
