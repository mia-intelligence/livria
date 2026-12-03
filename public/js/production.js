/* ── LIVRIAL — Planning production (bêta) : affichage mural ───────────────────
   (ancien « planning atelier », renommé le 03/12/2026 : le planning atelier ne
   montre plus que la fabrication, voir atelier.js)
   Pages /production (tous les ateliers), /production/alu et /production/pvc : un
   écran par atelier, chacun ouvert directement sur le sien. Écran 1920 × 1080,
   lecture seule, rafraîchi chaque minute. Trois semaines détaillées, à partir de
   la semaine en cours ou d'un jour choisi au calendrier ; la suite est résumée
   dans une colonne étroite, semaine par semaine.
   Ce que la production a devant elle : les affaires en fabrication, planifiées, en
   appro et en attente, rangées par semaine de SORTIE prévue (la semaine de
   fabrication n'est pas transmise par le suivi d'affaires). Dans chaque bloc :
   par jour de sortie, puis par client, puis par chantier.
   Données : /api/stops?atelier=1 (ADV et ADMIN). */

(function () {
  'use strict';

  const RAFRAICHISSEMENT_MS = 60000;
  const JOURS_COURTS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
  const MOIS_COURTS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  // Semaines détaillées ; la suite est résumée dans une colonne étroite
  const NB_SEMAINES = 3;
  // Navigation au calendrier, en semaines autour de la semaine en cours
  const RECUL_MAX = 26, AVANCE_MAX = 52;
  // Largeur d'une semaine : proportionnelle au nombre de colonnes d'étiquettes dont
  // elle a besoin. Hauteurs en pixels, identiques à sorties.css.
  const HAUT_ZONE = 898, HAUT_TITRE_BLOC = 39, HAUT_CLIENT = 27, HAUT_CARTE = 45, MARGE = 1.12;
  // Colonnes d'étiquettes dans une semaine : une tant que tout tient, puis davantage
  // tant que les étiquettes gardent cette largeur minimale
  const LARGEUR_MIN_CARTE = 172;
  const NB_SEMAINES_RESUME = 9;   // lignes du résumé « Ensuite »
  // Défilement lent d'une semaine qui déborde même sur trois colonnes
  const DEFILE_PAS_MS = 50, DEFILE_PX_PAR_S = 14, DEFILE_PAUSE_MS = 5000;

  // Blocs d'une semaine, dans l'ordre de lecture
  const BLOCS = [['FAB', 'EN FABRICATION', 'fab'], ['PLANIFIE', 'PLANIFIÉES', 'planifie'], ['APPRO', 'EN APPRO', 'appro'], ['ATTENTE', 'EN ATTENTE', 'attente']];
  const FAMILLES = [['alu', 'ALU'], ['pvc', 'PVC'], ['autres', 'AUT'], ['vr', 'VR'], ['vit', 'VIT']];

  // Atelier affiché, lu dans l'adresse : '' = tous, sinon 'ALU' ou 'PVC'
  const ADRESSES = { '': '/production', ALU: '/production/alu', PVC: '/production/pvc' };
  let gamme = (/\/production\/(alu|pvc)\/?$/i.exec(window.location.pathname) || ['', ''])[1].toUpperCase();
  let decalage = 0;     // première semaine affichée, en semaines par rapport à la semaine en cours
  let donnees = null;   // dernière réponse correcte de l'API
  let majOk = null;     // heure de la dernière mise à jour réussie
  const defilement = new Map();   // colonne → { pos, pause }

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const deux = n => String(n).padStart(2, '0');
  const iso = d => d.getFullYear() + '-' + deux(d.getMonth() + 1) + '-' + deux(d.getDate());
  const heure = d => deux(d.getHours()) + ':' + deux(d.getMinutes());
  const depuisIso = v => new Date(v + 'T12:00:00');

  // Lundi de la semaine d'une date
  function lundi(d) {
    const r = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
    r.setDate(r.getDate() - ((r.getDay() + 6) % 7));
    return r;
  }
  // Numéro de semaine ISO
  function numeroSemaine(d) {
    const j = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    j.setUTCDate(j.getUTCDate() + 4 - (j.getUTCDay() || 7));
    return Math.ceil(((j - Date.UTC(j.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  }
  const jourCourt = d => JOURS_COURTS[d.getDay()] + ' ' + d.getDate() + ' ' + MOIS_COURTS[d.getMonth()];

  // Les semaines détaillées : { cle, rang, lundi, titre, sous, debut, fin } (bornes AAAA-MM-JJ incluses)
  function semaines(aujourdhui) {
    const l0 = lundi(depuisIso(aujourdhui));
    return Array.from({ length: NB_SEMAINES }, (_, i) => {
      const rang = decalage + i;
      const debut = new Date(l0); debut.setDate(l0.getDate() + 7 * rang);
      const fin = new Date(debut); fin.setDate(debut.getDate() + 6);
      const ven = new Date(debut); ven.setDate(debut.getDate() + 4);
      return {
        cle: 's' + rang, rang, lundi: debut,
        tag: rang === 0 ? 'EN COURS' : (rang > 0 ? 'S+' + rang : 'S' + rang),
        titre: 'Semaine ' + numeroSemaine(debut),
        sous: 'du ' + debut.getDate() + ' ' + MOIS_COURTS[debut.getMonth()] + ' au ' + ven.getDate() + ' ' + MOIS_COURTS[ven.getMonth()],
        // La semaine en cours reprend aussi ce qui aurait dû sortir avant (retard)
        debut: rang === 0 ? '0000-00-00' : iso(debut), fin: iso(fin),
      };
    });
  }
  // Écart en semaines entre la semaine en cours et celle d'une date
  function ecartSemaines(aujourdhui, cible) {
    return Math.round((lundi(cible) - lundi(depuisIso(aujourdhui))) / (7 * 86400000));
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
      || String(a.chantier).localeCompare(String(b.chantier), 'fr'));
  }

  // Étiquette compacte, sur deux lignes : le chantier, puis les quantités et la date
  // de sortie. avecClient : le client n'a qu'une affaire dans ce bloc, son nom est
  // alors écrit sur l'étiquette elle-même (pas de ligne de titre à part).
  function carte(a, avecClient) {
    const cl = ['mu-carte', 'at', 's-' + a.statut.toLowerCase()];
    if (a.retard) cl.push('retard');
    const qte = FAMILLES.filter(([c]) => a[c]).map(([c, lib]) => a[c] + ' ' + lib).join(' · ') || 'Contenu non détaillé';
    const sortie = a.date ? jourCourt(depuisIso(a.date)) : 'sans date';
    return '<div class="' + cl.join(' ') + '">'
      // Sur l'écran d'un atelier, la pastille ALU / PVC serait redondante avec le titre
      + '<span class="mu-c1">' + (a.gamme && (!gamme || a.gamme !== gamme) ? '<span class="gamme">' + a.gamme + '</span>' : '')
      + (avecClient ? '<span class="nom">' + esc(a.client || 'Client non renseigné') + '</span>' : '')
      + '<span class="chantier">' + esc(a.chantier || a.numero || 'Sans référence') + '</span></span>'
      + '<span class="mu-c3"><span class="qte">' + esc(qte) + '</span>'
      + '<span class="' + (a.retard ? 'ret' : 'sortie') + '">' + (a.retard ? 'RETARD · ' : '') + sortie + '</span></span></div>';
  }

  // Un client qui a plusieurs affaires le même jour dans le bloc voit son nom écrit
  // une seule fois, ses affaires dessous (la liste est triée par jour puis par client).
  // Un client qui n'en a qu'une tient sur une seule étiquette.
  function groupes(liste) {
    const parClient = [];
    for (const a of liste) {
      const nom = a.client || 'Client non renseigné';
      const dernier = parClient[parClient.length - 1];
      if (dernier && dernier.nom === nom && dernier.date === a.date) dernier.affaires.push(a); else parClient.push({ nom, date: a.date, affaires: [a] });
    }
    return parClient.map(g => g.affaires.length === 1
      ? '<div class="mu-groupe seul">' + carte(g.affaires[0], true) + '</div>'
      : '<div class="mu-groupe"><div class="mu-client"><span>' + esc(g.nom) + '</span><b>' + g.affaires.length + '</b></div>'
        + g.affaires.map(a => carte(a, false)).join('') + '</div>').join('');
  }

  // Résumé de ce qui vient après les semaines détaillées : une ligne par semaine
  // (un clic l'affiche en détail), puis les affaires sans date.
  function resume(affaires, apres, aujourdhui) {
    const suite = affaires.filter(a => !a.date || a.date > apres);
    const parSemaine = new Map();
    for (const a of suite.filter(x => x.date)) {
      const r = ecartSemaines(aujourdhui, depuisIso(a.date));
      parSemaine.set(r, (parSemaine.get(r) || 0) + 1);
    }
    const rangs = [...parSemaine.keys()].sort((x, y) => x - y);
    const l0 = lundi(depuisIso(aujourdhui));
    const ligne = r => { const d = new Date(l0); d.setDate(l0.getDate() + 7 * r);
      return '<button type="button" class="at-ligne" data-rang="' + r + '"><span>S' + numeroSemaine(d) + '</span><small>' + d.getDate() + ' ' + MOIS_COURTS[d.getMonth()] + '</small><b>' + parSemaine.get(r) + '</b></button>'; };
    const cachees = rangs.slice(NB_SEMAINES_RESUME);
    const sansDate = suite.filter(a => !a.date).length;
    const nb = s => suite.filter(a => a.statut === s).length;
    return '<section class="mu-jour at-resume"><div class="mu-jour-haut"><span class="tag">ENSUITE</span><span class="nb">' + suite.length + '</span></div>'
      + '<div class="mu-totaux">' + (suite.length > 1 ? 'affaires' : 'affaire') + ' après ces semaines</div>'
      + '<div class="at-statuts">' + BLOCS.map(([s, titre, type]) => nb(s) ? '<span class="t-' + type + '"><b>' + nb(s) + '</b>' + titre.toLowerCase() + '</span>' : '').join('') + '</div>'
      + '<div class="at-lignes">' + rangs.slice(0, NB_SEMAINES_RESUME).map(ligne).join('')
      + (cachees.length ? '<span class="at-ligne fixe"><span>Au-delà</span><b>' + cachees.reduce((n, r) => n + parSemaine.get(r), 0) + '</b></span>' : '')
      + (sansDate ? '<span class="at-ligne fixe"><span>Sans date</span><b>' + sansDate + '</b></span>' : '')
      + '</div><span class="at-aide">Cliquez sur une semaine pour l’afficher</span></section>';
  }

  function afficher() {
    document.querySelectorAll('.at-filtre button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.gamme === gamme)));
    $('titre').textContent = 'PLANNING PRODUCTION' + (gamme ? ' ' + gamme : '');
    document.title = 'LIVRIAL — Planning production' + (gamme ? ' ' + gamme : '') + ' (bêta)';
    $('btn-prec').disabled = decalage <= -RECUL_MAX;
    $('btn-suiv').disabled = decalage >= AVANCE_MAX;
    $('btn-retour-sem').hidden = decalage === 0;
    const zone = $('jours');
    if (!donnees) { zone.innerHTML = ''; return; }

    // Filtre d'atelier : une affaire mixte ou sans gamme reste visible des deux côtés
    const affaires = donnees.affaires.filter(a => !gamme || a.gamme === gamme || a.gamme === 'MIXTE' || !a.gamme);
    const cols = semaines(donnees.aujourdhui);
    // Le bouton du calendrier rappelle la première semaine affichée
    $('btn-sem').firstChild.textContent = decalage === 0 ? 'Cette semaine' : 'Semaine ' + numeroSemaine(cols[0].lundi);
    $('choix-date').value = iso(cols[0].lundi);

    const contenus = cols.map(c => trier(affaires.filter(a => a.date && a.date >= c.debut && a.date <= c.fin)));
    // Une semaine chargée prend plus de largeur qu'une semaine légère
    const poids = contenus.map(l => {
      const blocs = new Set(l.map(a => a.statut)).size;
      // Seuls les clients qui ont plusieurs affaires dans un bloc ont une ligne de titre
      const parClient = {};
      for (const a of l) { const k = a.statut + '|' + a.date + '|' + a.client; parClient[k] = (parClient[k] || 0) + 1; }
      const titres = Object.values(parClient).filter(n => n > 1).length;
      const hauteur = blocs * HAUT_TITRE_BLOC + titres * HAUT_CLIENT + l.length * HAUT_CARTE;
      return Math.max(1, Math.ceil(hauteur * MARGE / HAUT_ZONE));
    });
    // 340 px au moins : en dessous, le titre de la semaine ne tient plus
    zone.style.gridTemplateColumns = poids.map(p => 'minmax(340px, ' + p + 'fr)').join(' ') + ' 250px';

    zone.innerHTML = cols.map((c, i) => {
      const dans = contenus[i];
      const t = FAMILLES.map(([f]) => dans.reduce((n, a) => n + (a[f] || 0), 0));
      const blocs = BLOCS.map(([statut, titre, type]) => [titre, type, dans.filter(a => a.statut === statut)]).filter(b => b[2].length);
      return '<section class="mu-jour' + (c.rang === 0 ? ' aujourdhui' : '') + '">'
        + '<div class="mu-jour-haut"><span class="tag">' + c.tag + '</span><h2>' + c.titre + '</h2>'
        + '<span class="nb">' + dans.length + '</span><span class="lib">' + (dans.length > 1 ? 'affaires' : 'affaire') + '</span></div>'
        + '<div class="mu-totaux">' + c.sous + ' · ' + t[0] + ' ALU · ' + t[1] + ' PVC · ' + t[2] + ' autres · ' + t[3] + ' VR · ' + t[4] + ' VIT</div>'
        + '<div class="mu-cols" data-jour="' + c.cle + '"><div class="mu-col">'
        + (blocs.length ? blocs.map(b => '<div class="mu-bloc b-' + b[1] + '"><div class="mu-bloc-haut"><span>' + b[0] + '</span><b>' + b[2].length + '</b></div>'
            + '<div class="mu-groupes">' + groupes(b[2]) + '</div></div>').join('')
          : '<div class="mu-bloc"><span class="mu-vide">Aucune affaire</span></div>')
        + '</div></div></section>';
    }).join('') + resume(affaires, cols[cols.length - 1].fin, donnees.aujourdhui);
    ajusterColonnes();

    const nb = s => affaires.filter(a => a.statut === s).length;
    const k = (v, lib, cl) => '<div class="mu-kpi ' + (cl || '') + '"><b>' + v + '</b><span>' + lib + '</span></div>';
    $('kpis').innerHTML = k(nb('FAB'), 'en fabrication', 'k-fab') + k(nb('PLANIFIE'), 'planifiées', 'k-planifie')
      + k(nb('APPRO'), 'en appro', 'k-appro') + k(affaires.filter(a => a.retard).length, 'en retard', 'rouge');
  }

  // Après le rendu : chaque semaine gagne des colonnes d'étiquettes tant qu'elle
  // déborde et que les étiquettes restent assez larges. Si elle déborde encore,
  // elle défile lentement.
  function ajusterColonnes() {
    document.querySelectorAll('.mu-jour:not(.at-resume)').forEach(jour => {
      const zone = jour.querySelector('.mu-cols');
      const max = Math.max(1, Math.floor(zone.clientWidth / LARGEUR_MIN_CARTE));
      let cols = 1;
      jour.style.setProperty('--cols', cols);
      while (cols < max && zone.scrollHeight > zone.clientHeight + 1) jour.style.setProperty('--cols', ++cols);
      const deborde = zone.scrollHeight > zone.clientHeight + 1;
      zone.classList.toggle('defile', deborde);
      jour.classList.toggle('defile', deborde);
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

  // Change la première semaine affichée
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
    // Navigation : flèches semaine par semaine, calendrier, lignes du résumé
    $('btn-prec').addEventListener('click', () => allerA(decalage - 1));
    $('btn-suiv').addEventListener('click', () => allerA(decalage + 1));
    $('btn-retour-sem').addEventListener('click', () => allerA(0));
    const choix = $('choix-date');
    $('btn-sem').addEventListener('click', () => {
      if (choix.showPicker) { try { choix.showPicker(); return; } catch (e) { /* calendrier indisponible */ } }
      choix.focus();
    });
    // Le jour choisi au calendrier : sa semaine devient la première affichée
    choix.addEventListener('change', () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(choix.value) || !donnees) return;
      allerA(ecartSemaines(donnees.aujourdhui, depuisIso(choix.value)));
    });
    $('jours').addEventListener('click', e => {
      const l = e.target.closest('.at-ligne[data-rang]');
      if (l) allerA(Number(l.dataset.rang));
    });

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
