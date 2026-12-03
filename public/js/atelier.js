/* ── LIVRIAL — Planning atelier (bêta) : affichage mural ──────────────────────
   Pages /atelier (les deux ateliers sur le même écran), /atelier/alu et
   /atelier/pvc (un écran par atelier). Écran 1920 × 1080, lecture seule,
   rafraîchi chaque minute.
   Ce que l'atelier fabrique : uniquement les affaires « en fabrication »,
   rangées par JOUR de sortie prévue (le jour de fabrication n'est pas transmis
   par le suivi d'affaires), puis par client, puis par chantier.
   Une bande par atelier ; dans chaque bande : ce qui aurait déjà dû sortir,
   cinq jours ouvrés, puis la suite.
   Les affaires planifiées, en appro ou en attente sont sur le planning
   production (production.js).
   Données : /api/stops?atelier=1 (ADV et ADMIN). */

(function () {
  'use strict';

  const RAFRAICHISSEMENT_MS = 60000;
  const JOURS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
  const JOURS_COURTS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
  const MOIS_COURTS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  const NB_JOURS = 5;                    // jours ouvrés détaillés
  const RECUL_MAX = 20, AVANCE_MAX = 60; // navigation, en jours ouvrés autour d'aujourd'hui
  const STATUT_FABRICATION = 'FAB';
  // Colonnes d'étiquettes dans un jour : une tant que tout tient, puis davantage
  // tant que les étiquettes gardent cette largeur minimale
  const LARGEUR_MIN_CARTE = 172;
  // Défilement lent d'un jour qui déborde
  const DEFILE_PAS_MS = 50, DEFILE_PX_PAR_S = 14, DEFILE_PAUSE_MS = 5000;

  const ATELIERS = ['ALU', 'PVC'];
  const FAMILLES = [['alu', 'ALU'], ['pvc', 'PVC'], ['autres', 'AUT'], ['vr', 'VR'], ['vit', 'VIT']];

  // Atelier affiché, lu dans l'adresse : '' = les deux, sinon 'ALU' ou 'PVC'
  const ADRESSES = { '': '/atelier', ALU: '/atelier/alu', PVC: '/atelier/pvc' };
  let gamme = (/\/atelier\/(alu|pvc)\/?$/i.exec(window.location.pathname) || ['', ''])[1].toUpperCase();
  let decalage = 0;     // premier jour affiché, en jours ouvrés par rapport à aujourd'hui
  let donnees = null;   // dernière réponse correcte de l'API
  let majOk = null;     // heure de la dernière mise à jour réussie
  const defilement = new Map();   // colonne → { pos, pause }

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const deux = n => String(n).padStart(2, '0');
  const iso = d => d.getFullYear() + '-' + deux(d.getMonth() + 1) + '-' + deux(d.getDate());
  const heure = d => deux(d.getHours()) + ':' + deux(d.getMinutes());
  const depuisIso = v => new Date(v + 'T12:00:00');
  const ouvre = d => d.getDay() !== 0 && d.getDay() !== 6;
  const jourCourt = d => JOURS_COURTS[d.getDay()] + ' ' + d.getDate() + ' ' + MOIS_COURTS[d.getMonth()];

  // Les jours ouvrés affichés : { iso, date, auj }. Le premier est aujourd'hui
  // (ou le lundi suivant un week-end), décalé de « decalage » jours ouvrés.
  function joursAffiches(aujourdhui) {
    const d = depuisIso(aujourdhui);
    while (!ouvre(d)) d.setDate(d.getDate() + 1);
    const pas = decalage < 0 ? -1 : 1;
    for (let reste = Math.abs(decalage); reste > 0;) { d.setDate(d.getDate() + pas); if (ouvre(d)) reste--; }
    const jours = [];
    while (jours.length < NB_JOURS) {
      if (ouvre(d)) jours.push({ iso: iso(d), date: new Date(d), auj: iso(d) === aujourdhui });
      d.setDate(d.getDate() + 1);
    }
    return jours;
  }

  // ── Mise à l'échelle : la scène 1920 × 1080 remplit l'écran ───────────────
  function ajusterEchelle() {
    const e = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
    const s = $('scene');
    s.style.transform = 'scale(' + e + ')';
    s.style.left = Math.max(0, (window.innerWidth - 1920 * e) / 2) + 'px';
    s.style.top  = Math.max(0, (window.innerHeight - 1080 * e) / 2) + 'px';
  }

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

  async function charger() {
    try {
      const res = await fetch('/api/stops?atelier=1');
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

  // ── Rendu ─────────────────────────────────────────────────────────────────
  // Par jour de sortie (le plus proche d'abord), puis par client, puis par chantier.
  function trier(liste) {
    return liste.slice().sort((a, b) =>
      String(a.date || '9999').localeCompare(String(b.date || '9999'))
      || String(a.client).localeCompare(String(b.client), 'fr')
      || String(a.chantier).localeCompare(String(b.chantier), 'fr')
      || String(a.numero).localeCompare(String(b.numero), 'fr'));
  }

  // Étiquette compacte, sur deux lignes : le chantier, puis les quantités.
  //   atelier     bande dans laquelle l'étiquette est affichée (ALU ou PVC)
  //   avecClient  le client n'a qu'une affaire ce jour-là : son nom est sur l'étiquette
  //   avecDate    colonnes « avant » et « ensuite » : le jour de sortie est rappelé
  function carte(a, atelier, avecClient, avecDate) {
    const cl = ['mu-carte', 'at', 's-fab'];
    if (a.retard) cl.push('retard');
    const qte = FAMILLES.filter(([c]) => a[c]).map(([c, lib]) => a[c] + ' ' + lib).join(' · ') || 'Contenu non détaillé';
    const sortie = a.date ? jourCourt(depuisIso(a.date)) : 'sans date';
    return '<div class="' + cl.join(' ') + '">'
      // La pastille ne sert qu'aux affaires qui ne sont pas propres à cet atelier (mixtes)
      + '<span class="mu-c1">' + (a.gamme && a.gamme !== atelier ? '<span class="gamme">' + esc(a.gamme) + '</span>' : '')
      + (avecClient ? '<span class="nom">' + esc(a.client || 'Client non renseigné') + '</span>' : '')
      + '<span class="chantier">' + esc(a.chantier || a.numero || 'Sans référence') + '</span></span>'
      + '<span class="mu-c3"><span class="qte">' + esc(qte) + '</span>'
      + (avecDate ? '<span class="' + (a.retard ? 'ret' : 'sortie') + '">' + sortie + '</span>'
          : (a.retard ? '<span class="ret">RETARD</span>' : ''))
      + '</span></div>';
  }

  // Un client qui a plusieurs affaires le même jour voit son nom écrit une seule
  // fois, ses affaires dessous. Un client qui n'en a qu'une tient sur une étiquette.
  function groupes(liste, atelier, avecDate) {
    const parClient = [];
    for (const a of liste) {
      const nom = a.client || 'Client non renseigné';
      const dernier = parClient[parClient.length - 1];
      if (dernier && dernier.nom === nom && dernier.date === a.date) dernier.affaires.push(a);
      else parClient.push({ nom, date: a.date, affaires: [a] });
    }
    return parClient.map(g => g.affaires.length === 1
      ? '<div class="mu-groupe seul">' + carte(g.affaires[0], atelier, true, avecDate) + '</div>'
      : '<div class="mu-groupe"><div class="mu-client"><span>' + esc(g.nom) + '</span><b>' + g.affaires.length + '</b></div>'
        + g.affaires.map(a => carte(a, atelier, false, avecDate)).join('') + '</div>').join('');
  }

  // Une colonne (un jour, ou « avant » / « ensuite »)
  function colonne(cle, classes, tag, titre, liste, atelier, avecDate) {
    const t = FAMILLES.map(([f]) => liste.reduce((n, a) => n + (a[f] || 0), 0));
    const totaux = FAMILLES.map(([, lib], i) => t[i] ? t[i] + ' ' + lib : '').filter(Boolean).join(' · ');
    return '<section class="mu-jour ' + classes + '">'
      + '<div class="mu-jour-haut">' + (tag ? '<span class="tag">' + tag + '</span>' : '') + '<h2>' + titre + '</h2>'
      + '<span class="nb">' + liste.length + '</span></div>'
      + '<div class="mu-totaux">' + (totaux || '&nbsp;') + '</div>'
      + '<div class="mu-cols" data-jour="' + atelier + '-' + cle + '"><div class="mu-col">'
      + (liste.length ? '<div class="mu-groupes">' + groupes(liste, atelier, avecDate) + '</div>' : '<span class="mu-vide">Rien à sortir</span>')
      + '</div></div></section>';
  }

  // La bande d'un atelier : avant, cinq jours ouvrés, ensuite
  function bande(atelier, affaires, jours) {
    // Une affaire mixte ou sans gamme concerne les deux ateliers
    const liste = trier(affaires.filter(a => a.gamme === atelier || a.gamme === 'MIXTE' || !a.gamme));
    const premier = jours[0].iso, dernier = jours[jours.length - 1].iso;
    // Une date de week-end est rangée au jour ouvré qui suit
    const jourDe = a => (jours.find(j => j.iso >= a.date) || {}).iso;
    const avant = liste.filter(a => a.date && a.date < premier);
    const ensuite = liste.filter(a => !a.date || a.date > dernier);
    return '<section class="fa-bande" aria-label="Atelier ' + atelier + '">'
      + '<div class="fa-nom"><span>' + atelier + '</span><b>' + liste.length + '</b><small>en fab.</small></div>'
      + '<div class="mu-jours">'
      + colonne('avant', 'avant', decalage === 0 ? 'RETARD' : 'AVANT', decalage === 0 ? 'À sortir' : 'Avant le ' + jours[0].date.getDate(), avant, atelier, true)
      + jours.map(j => colonne(j.iso, j.auj ? 'aujourdhui' : '', j.auj ? 'AUJ.' : '',
          JOURS[j.date.getDay()] + ' ' + j.date.getDate(),
          liste.filter(a => a.date && a.date >= premier && a.date <= dernier && jourDe(a) === j.iso), atelier, false)).join('')
      + colonne('ensuite', '', '', 'Ensuite', ensuite, atelier, true)
      + '</div></section>';
  }

  function afficher() {
    document.querySelectorAll('.at-filtre button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.gamme === gamme)));
    $('titre').textContent = 'PLANNING ATELIER' + (gamme ? ' ' + gamme : '');
    document.title = 'LIVRIAL — Planning atelier' + (gamme ? ' ' + gamme : '') + ' (bêta)';
    $('btn-prec').disabled = decalage <= -RECUL_MAX;
    $('btn-suiv').disabled = decalage >= AVANCE_MAX;
    $('btn-auj').disabled = decalage === 0;
    const zone = $('bandes');
    if (!donnees) { zone.innerHTML = ''; return; }

    const affaires = donnees.affaires.filter(a => a.statut === STATUT_FABRICATION);
    const jours = joursAffiches(donnees.aujourdhui);
    zone.innerHTML = (gamme ? [gamme] : ATELIERS).map(at => bande(at, affaires, jours)).join('');
    ajusterColonnes();

    const pour = at => affaires.filter(a => a.gamme === at || a.gamme === 'MIXTE' || !a.gamme);
    const vues = gamme ? pour(gamme) : affaires;
    const k = (v, lib, cl) => '<div class="mu-kpi ' + (cl || '') + '"><b>' + v + '</b><span>' + lib + '</span></div>';
    $('kpis').innerHTML = k(vues.length, 'en fabrication', 'k-fab')
      + (gamme ? '' : k(pour('ALU').length, 'ALU') + k(pour('PVC').length, 'PVC'))
      + k(vues.filter(a => a.retard).length, 'en retard', 'rouge');
  }

  // Après le rendu : chaque jour gagne des colonnes d'étiquettes tant qu'il déborde
  // et que les étiquettes restent assez larges. S'il déborde encore, il défile.
  function ajusterColonnes() {
    document.querySelectorAll('.fa-bande .mu-jour').forEach(jour => {
      const zone = jour.querySelector('.mu-cols');
      const max = Math.max(1, Math.floor(zone.clientWidth / LARGEUR_MIN_CARTE));
      let cols = 1;
      jour.style.setProperty('--cols', cols);
      while (cols < max && zone.scrollHeight > zone.clientHeight + 1) jour.style.setProperty('--cols', ++cols);
      const deborde = zone.scrollHeight > zone.clientHeight + 1;
      zone.classList.toggle('defile', deborde);
      const etat = defilement.get(zone.dataset.jour);
      if (deborde && etat) zone.scrollTop = etat.pos;
      if (!deborde) defilement.delete(zone.dataset.jour);
    });
  }
  // Descente lente, pause en bas, retour en haut. Le défilement s'arrête sous la souris.
  function defiler() {
    document.querySelectorAll('.mu-cols.defile').forEach(zone => {
      const max = zone.scrollHeight - zone.clientHeight;
      let etat = defilement.get(zone.dataset.jour);
      if (!etat) defilement.set(zone.dataset.jour, etat = { pos: 0, pause: DEFILE_PAUSE_MS });
      if (zone.matches(':hover')) { etat.pos = zone.scrollTop; return; }
      if (etat.pause > 0) { etat.pause -= DEFILE_PAS_MS; return; }
      if (etat.pos >= max) { etat.pos = 0; etat.pause = DEFILE_PAUSE_MS; }
      else {
        etat.pos = Math.min(max, etat.pos + DEFILE_PX_PAR_S * DEFILE_PAS_MS / 1000);
        if (etat.pos >= max) etat.pause = DEFILE_PAUSE_MS;
      }
      zone.scrollTop = etat.pos;
    });
  }

  // Change le premier jour affiché
  function allerA(rang) {
    decalage = Math.max(-RECUL_MAX, Math.min(AVANCE_MAX, rang));
    defilement.clear();
    afficher();
  }

  async function demarrer() {
    ajusterEchelle();
    window.addEventListener('resize', ajusterEchelle);
    const horloge = () => { $('horloge').textContent = heure(new Date()); };
    horloge(); setInterval(horloge, 15000);

    if (!(await verifierAcces())) return;

    document.querySelector('.at-filtre').addEventListener('click', e => {
      const b = e.target.closest('button[data-gamme]');
      if (!b) return;
      gamme = b.dataset.gamme;
      // L'adresse suit l'atelier choisi : on peut l'enregistrer en favori sur chaque écran
      window.history.replaceState(null, '', ADRESSES[gamme]);
      defilement.clear();
      afficher();
    });
    $('btn-prec').addEventListener('click', () => allerA(decalage - 1));
    $('btn-suiv').addEventListener('click', () => allerA(decalage + 1));
    $('btn-auj').addEventListener('click', () => allerA(0));

    $('btn-plein').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
    });
    document.addEventListener('fullscreenchange', () => {
      $('btn-plein').textContent = document.fullscreenElement ? 'Quitter le plein écran' : 'Plein écran';
    });

    await charger();
    setInterval(charger, RAFRAICHISSEMENT_MS);
    setInterval(defiler, DEFILE_PAS_MS);
  }

  demarrer();
})();
