/* ── LIVRIAL — Planning atelier (bêta) : affichage mural ──────────────────────
   Pages /atelier (tous les ateliers), /atelier/alu et /atelier/pvc : un écran
   par atelier, chacun ouvert directement sur le sien. Écran 1920 × 1080,
   lecture seule, rafraîchi chaque minute.
   Ce que l'atelier a devant lui : les affaires en fabrication, planifiées, en
   appro et en attente, rangées par semaine de SORTIE prévue (la semaine de
   fabrication n'est pas transmise par le suivi d'affaires). Lecture par client
   puis par chantier, comme le planning des sorties.
   Données : /api/stops?atelier=1 (ADV et ADMIN). */

(function () {
  'use strict';

  const RAFRAICHISSEMENT_MS = 60000;
  const JOURS_COURTS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
  const MOIS_COURTS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  // Colonnes : cette semaine, les deux suivantes, puis tout le reste
  const NB_SEMAINES = 3;
  // Colonnes d'étiquettes dans une semaine : une tant que tout tient, puis deux, puis trois
  const COLS_MIN = 1, COLS_MAX = 3;
  // Défilement lent d'une semaine qui déborde même sur trois colonnes
  const DEFILE_PAS_MS = 50, DEFILE_PX_PAR_S = 14, DEFILE_PAUSE_MS = 5000;

  // Blocs d'une semaine, dans l'ordre de lecture
  const BLOCS = [['FAB', 'EN FABRICATION', 'fab'], ['PLANIFIE', 'PLANIFIÉES', 'planifie'], ['APPRO', 'EN APPRO', 'appro'], ['ATTENTE', 'EN ATTENTE', 'attente']];
  const FAMILLES = [['alu', 'ALU'], ['pvc', 'PVC'], ['autres', 'AUT'], ['vr', 'VR']];

  // Atelier affiché, lu dans l'adresse : '' = tous, sinon 'ALU' ou 'PVC'
  const ADRESSES = { '': '/atelier', ALU: '/atelier/alu', PVC: '/atelier/pvc' };
  let gamme = (/\/atelier\/(alu|pvc)\/?$/i.exec(window.location.pathname) || ['', ''])[1].toUpperCase();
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

  // Les colonnes affichées : { cle, titre, sous, debut, fin } (bornes AAAA-MM-JJ incluses)
  function colonnes(aujourdhui) {
    const l0 = lundi(depuisIso(aujourdhui));
    const cols = [];
    for (let i = 0; i < NB_SEMAINES; i++) {
      const debut = new Date(l0); debut.setDate(l0.getDate() + 7 * i);
      const fin = new Date(debut); fin.setDate(debut.getDate() + 6);
      const ven = new Date(debut); ven.setDate(debut.getDate() + 4);
      cols.push({
        cle: 's' + i, courante: i === 0,
        tag: i === 0 ? 'CETTE SEMAINE' : 'S+' + i,
        titre: 'Semaine ' + numeroSemaine(debut),
        sous: 'du ' + debut.getDate() + ' ' + MOIS_COURTS[debut.getMonth()] + ' au ' + ven.getDate() + ' ' + MOIS_COURTS[ven.getMonth()],
        // La semaine en cours reprend aussi ce qui aurait dû sortir avant (retard)
        debut: i === 0 ? '0000-00-00' : iso(debut), fin: iso(fin),
      });
    }
    return cols.concat([{ cle: 'tard', tag: 'ENSUITE', titre: 'Plus tard', sous: 'et affaires sans date', debut: cols[cols.length - 1].fin + '~', fin: '9999-99-99', sansDate: true }]);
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
  // Par client, puis par date de sortie (la plus proche d'abord), puis par chantier.
  function trier(liste) {
    return liste.slice().sort((a, b) =>
      String(a.client).localeCompare(String(b.client), 'fr')
      || String(a.date || '9999').localeCompare(String(b.date || '9999'))
      || String(a.chantier).localeCompare(String(b.chantier), 'fr'));
  }

  function carte(a) {
    const cl = ['mu-carte', 'at', 's-' + a.statut.toLowerCase()];
    if (a.retard) cl.push('retard');
    const qte = FAMILLES.filter(([c]) => a[c]).map(([c, lib]) => a[c] + ' ' + lib).join(' · ') || 'Contenu non détaillé';
    return '<div class="' + cl.join(' ') + '">'
      + '<span class="mu-c1">' + (a.gamme ? '<span class="gamme">' + a.gamme + '</span>' : '')
      + '<span class="chantier">' + esc(a.chantier || a.numero || 'Sans référence') + '</span></span>'
      + '<span class="mu-c2">' + esc(qte) + '</span>'
      + '<span class="mu-c3"><span class="statuts sortie">' + (a.date ? 'Sortie ' + jourCourt(depuisIso(a.date)) : 'Sans date de sortie') + '</span>'
      + (a.retard ? '<span class="ret">RETARD</span>' : '') + '</span></div>';
  }

  function groupes(liste) {
    const parClient = [];
    for (const a of liste) {
      const nom = a.client || 'Client non renseigné';
      const dernier = parClient[parClient.length - 1];
      if (dernier && dernier.nom === nom) dernier.affaires.push(a); else parClient.push({ nom, affaires: [a] });
    }
    return parClient.map(g => '<div class="mu-groupe"><div class="mu-client"><span>' + esc(g.nom) + '</span>'
      + (g.affaires.length > 1 ? '<b>' + g.affaires.length + '</b>' : '') + '</div>' + g.affaires.map(carte).join('') + '</div>').join('');
  }

  function afficher() {
    document.querySelectorAll('.at-filtre button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.gamme === gamme)));
    $('titre').textContent = 'PLANNING ATELIER' + (gamme ? ' ' + gamme : '');
    document.title = 'LIVRIAL — Planning atelier' + (gamme ? ' ' + gamme : '') + ' (bêta)';
    const zone = $('jours');
    if (!donnees) { zone.innerHTML = ''; return; }

    // Filtre d'atelier : une affaire mixte ou sans gamme reste visible des deux côtés
    const affaires = donnees.affaires.filter(a => !gamme || a.gamme === gamme || a.gamme === 'MIXTE' || !a.gamme);
    const cols = colonnes(donnees.aujourdhui);
    zone.style.gridTemplateColumns = 'repeat(' + cols.length + ', minmax(0, 1fr))';

    zone.innerHTML = cols.map(c => {
      const dans = trier(affaires.filter(a => a.date ? (a.date >= c.debut && a.date <= c.fin) : !!c.sansDate));
      const t = FAMILLES.map(([f]) => dans.reduce((n, a) => n + (a[f] || 0), 0));
      const blocs = BLOCS.map(([statut, titre, type]) => [titre, type, dans.filter(a => a.statut === statut)]).filter(b => b[2].length);
      return '<section class="mu-jour' + (c.courante ? ' aujourdhui' : '') + '">'
        + '<div class="mu-jour-haut"><span class="tag">' + c.tag + '</span><h2>' + c.titre + '</h2>'
        + '<span class="nb">' + dans.length + '</span><span class="lib">' + (dans.length > 1 ? 'affaires' : 'affaire') + '</span></div>'
        + '<div class="mu-totaux">' + c.sous + ' · ' + t[0] + ' ALU · ' + t[1] + ' PVC · ' + t[2] + ' autres · ' + t[3] + ' VR</div>'
        + '<div class="mu-cols" data-jour="' + c.cle + '"><div class="mu-col">'
        + (blocs.length ? blocs.map(b => '<div class="mu-bloc b-' + b[1] + '"><div class="mu-bloc-haut"><span>' + b[0] + '</span><b>' + b[2].length + '</b></div>'
            + '<div class="mu-groupes">' + groupes(b[2]) + '</div></div>').join('')
          : '<div class="mu-bloc"><span class="mu-vide">Aucune affaire</span></div>')
        + '</div></div></section>';
    }).join('');
    ajusterColonnes();

    const nb = s => affaires.filter(a => a.statut === s).length;
    const k = (v, lib, cl) => '<div class="mu-kpi ' + (cl || '') + '"><b>' + v + '</b><span>' + lib + '</span></div>';
    $('kpis').innerHTML = k(nb('FAB'), 'en fabrication', 'k-fab') + k(nb('PLANIFIE'), 'planifiées', 'k-planifie')
      + k(nb('APPRO'), 'en appro', 'k-appro') + k(affaires.filter(a => a.retard).length, 'en retard', 'rouge');
  }

  // Après le rendu : chaque semaine passe sur deux puis trois colonnes tant qu'elle
  // déborde. Si elle déborde encore, elle défile lentement.
  function ajusterColonnes() {
    document.querySelectorAll('.mu-jour').forEach(jour => {
      const zone = jour.querySelector('.mu-cols');
      let cols = COLS_MIN;
      jour.style.setProperty('--cols', cols);
      while (cols < COLS_MAX && zone.scrollHeight > zone.clientHeight + 1) jour.style.setProperty('--cols', ++cols);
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
