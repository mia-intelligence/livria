/* ── LIVRIAL — Vue Livreur ─────────────────────────────────── */

let stops = [];
let map = null;
let markerById = {};
let activeStopId = null;
let photoGallery = [];  // photos du stop actif pour le modal
let photoGalleryIndex = 0;
let livreurTab = 'liste';   // 'liste' | 'demain' | 'route'
let stopsDemain = null;     // stops de la prochaine tournée (chargés à la demande)
let routeLoaded = false;
let pendingDepotPhotos = [];   // {base64, type} — photos du dépôt pas encore envoyées

const STATUS_LABEL = { A_LIVRER: 'À livrer', EN_COURS: 'En cours', LIVRE: 'Livré', ANNULE: 'Annulé' };
const STATUS_CLASS = { A_LIVRER: 'todo',     EN_COURS: 'now',      LIVRE: 'done',  ANNULE: 'cancel' };

// Lieu de livraison et véhicule, choisis par l'ADV
const LIEU_LABEL     = { CHANTIER: '🏗 Chantier', DEPOT: '🏭 Dépôt' };
const VEHICULE_LABEL = { PL: '🚛 Poids lourd', VL: '🚗 Véhicule léger' };
// Adresse absente : rien sur l'ARC, l'ADV doit la saisir.
function adresseManquante(s) {
  const a = (s.adresse || '').trim();
  return !a || /^adresse à compléter/i.test(a);
}
function lieuBadge(s) {
  const lieu = s.lieu_livraison || 'CHANTIER';
  return `<span class="lieu-badge ${lieu.toLowerCase()}">${LIEU_LABEL[lieu] || esc(lieu)}</span>`;
}

// ── Init ──────────────────────────────────────────────────────
async function init() {
  await checkAuth();
  setTodayDate();
  document.getElementById('lv-tab-demain').textContent = libelleDemain();
  await loadStops();
  demarrerRafraichissement();
}

async function checkAuth() {
  try {
    const res = await fetch('/api/auth/me');
    if (!res.ok) { window.location.href = '/'; return; }
    const user = await res.json();
    if (user.role !== 'LIVREUR') { window.location.href = '/'; }
  } catch {
    window.location.href = '/';
  }
}

function setTodayDate() {
  const d = new Date();
  document.getElementById('today-date').textContent = d.toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long',
  });
}

// ── Prochaine tournée ─────────────────────────────────────────
// Le lendemain ouvré : le vendredi et le samedi renvoient le lundi.
function prochaineTournee() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d;
}
function fmtIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function libelleDemain() {
  const d = prochaineTournee();
  const demain = new Date(); demain.setDate(demain.getDate() + 1);
  if (d.getDate() === demain.getDate() && d.getMonth() === demain.getMonth()) return 'Demain';
  const j = d.toLocaleDateString('fr-FR', { weekday: 'long' });
  return j.charAt(0).toUpperCase() + j.slice(1);
}
// Un stop peut venir de la tournée du jour ou de la prochaine
function trouverStop(id) {
  return stops.find(s => s.id === id) || (stopsDemain || []).find(s => s.id === id);
}
function estDemain(id) {
  return !stops.some(s => s.id === id) && (stopsDemain || []).some(s => s.id === id);
}

async function loadStopsDemain() {
  const container = document.getElementById('stops-list');
  container.innerHTML = '<div style="text-align:center;padding:40px 20px;color:var(--ink-mute);">Chargement…</div>';
  try {
    const res = await fetch(`/api/stops?date=${fmtIso(prochaineTournee())}`);
    if (res.status === 401) { window.location.href = '/'; return; }
    stopsDemain = await res.json();
    renderStopsList();
  } catch {
    container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--danger)">Erreur de chargement. Actualisez la page.</div>';
  }
}

// ── Load stops ────────────────────────────────────────────────
async function loadStops() {
  try {
    const res = await fetch('/api/stops');
    if (res.status === 401) { window.location.href = '/'; return; }
    stops = await res.json();
    renderStopsList();
    updateSummary();
    renderMap(stops);
  } catch {
    document.getElementById('stops-list').innerHTML =
      '<div style="text-align:center;padding:40px;color:var(--danger)">Erreur de chargement. Actualisez la page.</div>';
  }
}

// ── Rechargement automatique ──────────────────────────────────
// Une livraison ajoutée, modifiée ou retirée par l'ADV dans la journée arrive
// sans que le livreur recharge la page : toutes les minutes, et dès qu'il
// revient sur l'application. Rien ne bouge pendant qu'une fiche est ouverte
// (saisie des colis, photos en cours) : le rechargement attend sa fermeture.
const RAFRAICHIR_MS = 60000;
let rafraichissementEnCours = false;

function ecranOccupe() {
  return ['stop-sheet', 'photo-sheet'].some(id => document.getElementById(id).classList.contains('open'));
}

async function lireStops(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (res.status === 401) { window.location.href = '/'; return null; }
  if (!res.ok) return null;
  const liste = await res.json();
  return Array.isArray(liste) ? liste : null;
}

async function rafraichir() {
  if (rafraichissementEnCours || document.hidden || ecranOccupe()) return;
  rafraichissementEnCours = true;
  try {
    setTodayDate();
    document.getElementById('lv-tab-demain').textContent = libelleDemain();

    const nouveaux = await lireStops('/api/stops');
    // Une fiche ouverte pendant la lecture : on ne touche à rien, prochain passage.
    if (nouveaux && !ecranOccupe() && JSON.stringify(nouveaux) !== JSON.stringify(stops)) {
      const connus  = new Set(stops.map(s => s.id));
      const ajoutes = nouveaux.filter(s => !connus.has(s.id)).length;
      // Mêmes stops aux mêmes endroits : seuls les statuts ou les textes ont changé
      const avant = Object.fromEntries(stops.map(s => [s.id, s]));
      const memeListe = ajoutes === 0 && nouveaux.length === stops.length
        && nouveaux.every(s => s.latitude === avant[s.id].latitude && s.longitude === avant[s.id].longitude);
      stops = nouveaux;
      updateSummary();
      if (livreurTab === 'liste') renderStopsList();
      if (memeListe) stops.forEach(updateMapMarker); else renderMap(stops);
      if (!memeListe) {
        // L'itinéraire affiché ne correspond plus : il sera recalculé à la demande
        if (livreurTab !== 'route') routeLoaded = false;
        annoncerMaj(ajoutes
          ? (ajoutes > 1 ? `${ajoutes} nouvelles livraisons ajoutées à votre tournée` : 'Une nouvelle livraison ajoutée à votre tournée')
          : 'Votre tournée a été modifiée');
      }
    }

    if (stopsDemain !== null) {
      const demain = await lireStops(`/api/stops?date=${fmtIso(prochaineTournee())}`);
      if (demain && !ecranOccupe() && JSON.stringify(demain) !== JSON.stringify(stopsDemain)) {
        stopsDemain = demain;
        if (livreurTab === 'demain') renderStopsList();
      }
    }
  } catch {
    // Pas de réseau : la liste affichée reste en place, on réessaiera.
  } finally {
    rafraichissementEnCours = false;
  }
}

// Bandeau affiché jusqu'à ce que le livreur le touche.
function annoncerMaj(message) {
  const b = document.getElementById('maj-bandeau');
  if (!b) return;
  b.textContent = `🔔 ${message} · toucher pour fermer`;
  b.style.display = 'block';
}

function demarrerRafraichissement() {
  setInterval(rafraichir, RAFRAICHIR_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) rafraichir(); });
  window.addEventListener('online', rafraichir);
}

// ── Onglets Liste / Itinéraire ────────────────────────────────
function switchLivreurTab(tab) {
  livreurTab = tab;
  const isRoute  = tab === 'route';
  const isDemain = tab === 'demain';

  document.getElementById('lv-tab-liste').classList.toggle('active', tab === 'liste');
  document.getElementById('lv-tab-demain').classList.toggle('active', isDemain);
  document.getElementById('lv-tab-route').classList.toggle('active', isRoute);
  document.getElementById('stops-list').style.display = isRoute ? 'none' : 'flex';
  document.getElementById('route-panel').classList.toggle('active', isRoute);

  // Prochaine tournée : consultation seulement, l'optimisation reste sur aujourd'hui
  const bandeau = document.getElementById('demain-bandeau');
  bandeau.style.display = isDemain ? 'block' : 'none';
  if (isDemain) {
    const d = prochaineTournee().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    bandeau.textContent = `📅 Tournée du ${d} · consultation seulement, les actions s'ouvrent le jour même`;
  }
  const fab = document.getElementById('btn-optimize');
  if (fab) fab.style.display = isDemain ? 'none' : '';

  if (isRoute && !routeLoaded) loadRoute();
  if (isDemain) { if (stopsDemain === null) loadStopsDemain(); else renderStopsList(); }
  if (tab === 'liste') renderStopsList();
}

// ── Feuille de route turn-by-turn ─────────────────────────────
async function loadRoute() {
  const panel = document.getElementById('route-panel');
  panel.innerHTML = '<div style="text-align:center;padding:40px 20px;color:var(--ink-mute)">Calcul de l\'itinéraire…</div>';

  // Position actuelle si le livreur l'autorise → l'itinéraire démarre de là
  const start = await getCurrentPosition();

  try {
    const date = new Date().toISOString().split('T')[0];
    const qs   = new URLSearchParams({ date });
    if (start) qs.set('start', start);

    const res  = await fetch(`/api/routing/optimize?${qs}`);
    const data = await res.json();

    if (!res.ok) {
      panel.innerHTML = `<div style="text-align:center;padding:40px 20px;color:var(--danger)">${esc(data.error || 'Impossible de calculer l\'itinéraire.')}</div>`;
      return;
    }
    if (!data.legs || !data.legs.length) {
      panel.innerHTML = `<div style="text-align:center;padding:40px 20px;color:var(--ink-mute)">${esc(data.message || 'Aucun itinéraire à afficher.')}</div>`;
      return;
    }

    routeLoaded = true;
    renderRoute(data);
  } catch {
    panel.innerHTML = '<div style="text-align:center;padding:40px 20px;color:var(--danger)">Erreur réseau. Réessayez.</div>';
  }
}

function getCurrentPosition() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve(`${p.coords.latitude},${p.coords.longitude}`),
      () => resolve(null),
      { timeout: 6000, maximumAge: 60000 }
    );
  });
}

function renderRoute(data) {
  const panel = document.getElementById('route-panel');
  const veh   = data.vehicule === 'PL' ? '🚛 Poids lourd' : '🚗 Véhicule léger';

  let html = `
    <div class="route-summary">
      <div class="rs-item">
        <span class="rs-label">Distance totale</span>
        <span class="rs-value">${fmtKm(data.total.distance_m)}</span>
      </div>
      <div class="rs-item">
        <span class="rs-label">Durée estimée</span>
        <span class="rs-value">${fmtDuree(data.total.duree_s)}</span>
      </div>
      <div class="rs-item">
        <span class="rs-label">Véhicule</span>
        <span class="rs-value" style="font-size:14px">${veh}</span>
      </div>
    </div>
    <div style="font-size:12px;color:var(--ink-mute);margin-bottom:12px">
      Départ : ${esc(data.depart)} · touchez une étape pour dérouler les instructions
    </div>`;

  data.legs.forEach((leg, i) => {
    html += `
      <div class="route-leg" id="leg-${i}">
        <div class="route-leg-head" onclick="toggleLeg(${i})">
          <div class="rl-num">${i + 1}</div>
          <div class="rl-body">
            <div class="rl-name">${esc(leg.societe)}</div>
            <div class="rl-meta">${fmtKm(leg.distance_m)} · ${fmtDuree(leg.duree_s)}${leg.adresse ? ' · ' + esc(leg.adresse) : ''}</div>
          </div>
          <div class="rl-chev">›</div>
        </div>
        <div class="route-steps">
          ${leg.steps.length
            ? leg.steps.map(s => `
                <div class="route-step">
                  <span class="rs-icon">${maneuverIcon(s.maneuver)}</span>
                  <span>${esc(s.text)}${s.rue ? `<div class="rs-dist">${esc(s.rue)}</div>` : ''}</span>
                </div>`).join('')
            : '<div class="route-step"><span class="rs-icon">•</span><span>Aucune instruction détaillée pour ce tronçon.</span></div>'}
        </div>
      </div>`;
  });

  panel.innerHTML = html;
}

function toggleLeg(i) {
  document.getElementById(`leg-${i}`)?.classList.toggle('open');
}

// Traduction des manœuvres TomTom en pictos
function maneuverIcon(m) {
  if (!m) return '➡';
  if (m.includes('LEFT'))     return '⬅';
  if (m.includes('RIGHT'))    return '➡';
  if (m.includes('ROUNDABOUT')) return '🔄';
  if (m.includes('UTURN'))    return '↩';
  if (m.includes('ARRIVE'))   return '🏁';
  if (m.includes('DEPART'))   return '🚩';
  if (m.includes('MOTORWAY') || m.includes('FREEWAY')) return '🛣';
  return '⬆';
}

function fmtKm(m) {
  if (!m) return '0 km';
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

function fmtDuree(s) {
  if (!s) return '0 min';
  const h = Math.floor(s / 3600);
  const min = Math.round((s % 3600) / 60);
  return h ? `${h} h ${String(min).padStart(2, '0')}` : `${min} min`;
}

// ── Summary strip ─────────────────────────────────────────────
function updateSummary() {
  const total = stops.length;
  const done  = stops.filter(s => s.statut === 'LIVRE').length;
  document.getElementById('sum-total').innerHTML     = `<em>${total}</em>`;
  document.getElementById('sum-done').innerHTML      = `<em>${done}</em>`;
  document.getElementById('sum-remaining').innerHTML = `<em>${total - done}</em>`;
}

// ── Render stop list ──────────────────────────────────────────
function renderStopsList() {
  const container = document.getElementById('stops-list');
  const demain = livreurTab === 'demain';
  const liste  = demain ? (stopsDemain || []) : stops;

  if (!liste.length) {
    container.innerHTML = demain
      ? '<div style="text-align:center;padding:40px 20px;color:var(--ink-mute);">Rien de prêt pour la prochaine tournée.<br><span style="font-size:12px">Les stops apparaissent une fois validés par le magasin et placés en tournée par l\'ADV.</span></div>'
      : '<div style="text-align:center;padding:40px 20px;color:var(--ink-mute);">Aucun stop prévu aujourd\'hui.</div>';
    return;
  }

  // Grouper visuellement : reference_client en priorité, sinon societe
  const groupCount = {};
  liste.forEach(s => {
    const key = s.reference_client
      ? `ref:${s.reference_client.trim().toLowerCase()}`
      : `soc:${(s.societe || '').trim().toLowerCase()}`;
    groupCount[key] = (groupCount[key] || 0) + 1;
  });

  container.innerHTML = liste.map((s, i) => {
    const sc  = STATUS_CLASS[s.statut] || 'todo';
    const lbl = STATUS_LABEL[s.statut] || s.statut;
    const num = s.ordre ?? (i + 1);

    // Badge type produit (PVC/ALU)
    const typeBadge = s.type_produit
      ? `<span style="display:inline-flex;align-items:center;background:${s.type_produit === 'PVC' ? '#E8F4FD' : '#FDF0E8'};color:${s.type_produit === 'PVC' ? '#1A6FA8' : '#A85A1A'};border-radius:6px;padding:1px 7px;font-size:11px;font-weight:700;margin-left:4px">${esc(s.type_produit)}</span>`
      : '';

    // Indicateur groupe livraison (reference_client ou société)
    const groupKey = s.reference_client
      ? `ref:${s.reference_client.trim().toLowerCase()}`
      : `soc:${(s.societe || '').trim().toLowerCase()}`;
    const isGrouped = (groupCount[groupKey] || 0) > 1;
    const groupBadge = isGrouped
      ? `<span style="display:inline-flex;align-items:center;gap:3px;font-size:11px;color:var(--ink-mute);margin-left:6px">🔗 Livraison groupée</span>`
      : '';

    // Info magasin
    const notReady = s.magasin_valide === false;
    const warning  = notReady
      ? `<div style="margin-top:6px;font-size:11.5px;color:#8A5A12;background:var(--warn-soft);border-radius:8px;padding:3px 10px;display:inline-block;">⏳ En attente de préparation magasin</div>`
      : '';

    const extras = [];
    if (hasColis(s)) {
      extras.push(`<span style="display:inline-flex;align-items:center;gap:5px;background:var(--turquoise-soft);color:var(--turquoise-dark);border-radius:99px;padding:2px 10px;font-size:11.5px;font-weight:600;">${esc(String(s.nombre_colis))} colis</span>`);
    }
    if (s.emplacement) {
      extras.push(`<span style="font-size:11.5px;color:var(--ink-mute);">${esc(s.emplacement)}</span>`);
    }
    if (s.colis_livres !== null && s.colis_livres !== undefined) {
      const ecart = hasColis(s) && s.colis_livres !== s.nombre_colis;
      extras.push(`<span style="display:inline-flex;align-items:center;gap:5px;background:${ecart ? 'var(--warn-soft)' : 'var(--status-done-bg)'};color:${ecart ? '#8A5A12' : 'var(--status-done-fg)'};border-radius:99px;padding:2px 10px;font-size:11.5px;font-weight:600;">${ecart ? '⚠ ' : '✓ '}${esc(String(s.colis_livres))} livré${s.colis_livres > 1 ? 's' : ''}</span>`);
    }

    const photos = s.stop_photos || (s.photo_url ? [{ photo_url: s.photo_url }] : []);
    if (photos.length) {
      const label = photos.length === 1 ? 'Photo' : `${photos.length} photos`;
      extras.push(`<button onclick="event.stopPropagation();openPhotoGallery('${s.id}')" style="display:inline-flex;align-items:center;gap:5px;background:var(--canvas);border:1px solid var(--line);border-radius:8px;padding:3px 10px;font:600 11.5px 'Inter',sans-serif;color:var(--ink-soft);cursor:pointer;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="13" r="4" stroke="currentColor" stroke-width="2"/></svg>${label}</button>`);
    }

    // Consigne de l'ADV (« poignée à ajouter », « 3 châssis à récupérer »)
    if (s.commentaire_adv) {
      extras.push(`<div style="width:100%;margin-top:2px;font-size:12px;font-weight:600;color:#8A5A12;background:var(--warn-soft);border-radius:8px;padding:5px 10px;">📝 ADV : ${esc(s.commentaire_adv)}</div>`);
    }

    if (s.commentaire_magasin) {
      extras.push(`<div style="width:100%;margin-top:2px;font-size:11.5px;color:var(--ink-soft);background:var(--canvas);border-radius:8px;padding:4px 10px;">💬 ${esc(s.commentaire_magasin)}</div>`);
    }

    const magasinSection = (warning || extras.length)
      ? `<div style="margin-top:8px;display:flex;flex-wrap:wrap;align-items:center;gap:6px;">${warning}${extras.join('')}</div>`
      : '';

    // Lieu de livraison (chantier / dépôt) et véhicule, fixés par l'ADV.
    // Adresse absente (l'adresse de facturation de l'ARC vaut adresse de
    // livraison tant que l'ADV ne la corrige pas) : le livreur appelle avant de partir.
    const adresseWarn = adresseManquante(s)
      ? `<span style="font-size:11px;font-weight:700;color:#8A5A12;background:var(--warn-soft);border-radius:6px;padding:2px 7px">⚠ Adresse manquante</span>` : '';
    const livraisonLine = `<div style="margin-top:5px;display:flex;flex-wrap:wrap;align-items:center;gap:6px">
      ${lieuBadge(s)}${adresseWarn}
      ${s.vehicule ? `<span style="font-size:11.5px;color:var(--ink-mute)">${VEHICULE_LABEL[s.vehicule] || esc(s.vehicule)}</span>` : ''}
    </div>`;

    return `
    <div class="stop-card" onclick="openSheet('${s.id}')">
      <div class="stop-num ${sc}">${num}</div>
      <div class="stop-info">
        <div class="stop-name">${esc(s.societe)} ${s.sav ? '<span style="display:inline-block;font-size:10.5px;background:#FDE9D9;color:#A2541A;border-radius:99px;padding:1px 8px;font-weight:700;vertical-align:middle">SAV</span>' : ''}${typeBadge}${groupBadge}</div>
        <div class="stop-addr">${esc(s.adresse)}</div>
        <div class="stop-meta">
          ${s.numero_affaire ? `N° ${esc(s.numero_affaire)}` : ''}
          ${s.reference_client ? ` · Réf. <b>${esc(s.reference_client)}</b>` : ''}
          ${s.sav && s.affaire_origine ? ` · SAV de l'affaire <b>${esc(s.affaire_origine.numero_document || s.affaire_origine.reference_complete)}</b>${s.affaire_origine.reference ? ' ' + esc(s.affaire_origine.reference) : ''}` : ''}
          ${s.telephone ? ` · <a href="tel:${esc(s.telephone)}" onclick="event.stopPropagation()">${esc(s.telephone)}</a>` : ''}
        </div>
        ${livraisonLine}
        ${magasinSection}
      </div>
      <div class="stop-status"><span class="pill ${sc}">${lbl}</span></div>
    </div>`;
  }).join('');
}

// ── Carte Leaflet/OSM ─────────────────────────────────────────
function renderMap(stopsData) {
  if (!map) {
    map = L.map('livreur-map', { zoomControl: true, attributionControl: false });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
    }).addTo(map);
  }

  // Supprimer marqueurs existants
  Object.values(markerById).forEach(m => map.removeLayer(m));
  markerById = {};

  const located = stopsData.filter(s => s.latitude && s.longitude);
  if (!located.length) return;

  const bounds = [];

  stopsData.forEach((s, i) => {
    if (!s.latitude || !s.longitude) return;
    const sc    = STATUS_CLASS[s.statut] || 'todo';
    const color = { done: '#3DBE7A', now: '#F2A93B', todo: '#9AA3AD' }[sc];
    const num   = s.ordre ?? (i + 1);

    const icon = L.divIcon({
      className: '',
      html: `<div style="width:28px;height:28px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:12px;font-family:Inter,sans-serif">${num}</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });

    const m = L.marker([s.latitude, s.longitude], { icon })
      .addTo(map)
      .on('click', () => openSheet(s.id));

    markerById[s.id] = m;
    bounds.push([s.latitude, s.longitude]);
  });

  if (bounds.length > 1) map.fitBounds(bounds, { padding: [40, 40] });
  else if (bounds.length === 1) map.setView(bounds[0], 13);
}

// ── Stop detail sheet ─────────────────────────────────────────
function openSheet(id) {
  const stop = trouverStop(id);
  if (!stop) return;
  activeStopId = id;
  const lectureSeule = estDemain(id);

  document.getElementById('sheet-title').textContent   = stop.societe;
  document.getElementById('sheet-affaire').textContent = [
    stop.numero_affaire  ? `Affaire N° ${stop.numero_affaire}` : null,
    stop.reference_client ? `Réf. ${stop.reference_client}`    : null,
    stop.sav && stop.affaire_origine ? `SAV de l'affaire ${stop.affaire_origine.numero_document || stop.affaire_origine.reference_complete}${stop.affaire_origine.reference ? ' ' + stop.affaire_origine.reference : ''}` : null,
  ].filter(Boolean).join(' · ');
  document.getElementById('sheet-lieu').innerHTML =
    `${lieuBadge(stop)}${stop.vehicule ? ` <span style="font-size:12.5px;color:var(--ink-soft)">${VEHICULE_LABEL[stop.vehicule] || esc(stop.vehicule)}</span>` : ''}`;
  document.getElementById('sheet-adresse').innerHTML = esc(stop.adresse)
    + (adresseManquante(stop)
        ? '<div style="margin-top:4px;font-size:12px;font-weight:600;color:#8A5A12">⚠ Adresse manquante : vérifiez avec le client avant de partir.</div>'
        : '');
  document.getElementById('sheet-tel').innerHTML = stop.telephone
    ? `<a href="tel:${esc(stop.telephone)}">${esc(stop.telephone)}</a>`
    : '—';

  const sc  = STATUS_CLASS[stop.statut] || 'todo';
  const lbl = STATUS_LABEL[stop.statut] || stop.statut;
  document.getElementById('sheet-statut-current').innerHTML = `<span class="pill ${sc}">${lbl}</span>`;

  // Règlement lu sur l'ARC : le livreur encaisse le solde à la livraison.
  renderReglement(stop);

  // Info magasin
  renderMagasinInfo(stop);

  if (lectureSeule) {
    // Prochaine tournée : on consulte, on n'agit pas. Rien ne doit pouvoir
    // passer un stop en « livré » la veille.
    ['sheet-colis-confirm', 'sheet-colis-livres', 'sheet-photo-depot'].forEach(i => {
      document.getElementById(i).style.display = 'none';
    });
    const d = new Date(stop.date_tournee + 'T00:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    document.getElementById('status-actions').innerHTML =
      `<div style="text-align:center;font-size:13px;color:var(--ink-mute);padding:10px 0">📅 Livraison prévue le ${d}.<br>Les actions seront disponibles ce jour-là.</div>`;
  } else {
    // Checkbox colis
    renderColisConfirm(stop);

    // Phrase à trous « J'ai livré ___ colis »
    renderColisLivres(stop);

    // Photo du dépôt (facultative)
    pendingDepotPhotos = [];
    renderPhotoDepot(stop);

    renderStatusActions(stop);
  }

  document.getElementById('sheet-overlay').classList.add('open');
  document.getElementById('stop-sheet').classList.add('open');
}

function renderReglement(stop) {
  const row = document.getElementById('sheet-reglement-row');
  const el  = document.getElementById('sheet-reglement');
  const arc = stop.arc;
  if (!arc) { row.style.display = 'none'; return; }

  const euro = n => Number(n).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
  const parts = [];
  if (arc.acompte_present === 'oui') {
    parts.push(`Acompte versé${arc.montant_acompte != null ? ' : ' + euro(arc.montant_acompte) : ''}`);
  } else {
    parts.push('Aucun acompte');
  }
  if (arc.montant_solde != null) {
    parts.push(`<strong style="color:#A14444">Reste dû : ${euro(arc.montant_solde)}</strong>`);
  } else if (arc.acompte_present !== 'oui' && arc.montant_ttc != null) {
    parts.push(`<strong style="color:#A14444">Reste dû : ${euro(arc.montant_ttc)}</strong> (total TTC)`);
  }
  el.innerHTML = parts.join(' · ');
  row.style.display = '';
}

function closeSheet() {
  document.getElementById('sheet-overlay').classList.remove('open');
  document.getElementById('stop-sheet').classList.remove('open');
  activeStopId = null;
  pendingDepotPhotos = [];
  // Le rechargement automatique a attendu la fermeture de la fiche
  setTimeout(rafraichir, 500);
}

// Photos du magasin seulement (type colissage ou ancien enregistrement sans type)
function photosColissage(stop) {
  const toutes = stop.stop_photos || (stop.photo_url ? [{ photo_url: stop.photo_url }] : []);
  return toutes.filter(p => !p.type || p.type === 'colissage');
}

// ── Photo du dépôt ────────────────────────────────────────────
// Visible dès que la livraison est démarrée. Facultative : elle n'empêche
// jamais de marquer livré. Envoyée juste après le passage en LIVRE, ou tout
// de suite si le stop est déjà livré.
function renderPhotoDepot(stop) {
  const el = document.getElementById('sheet-photo-depot');
  if (!stop || stop.statut === 'A_LIVRER') { el.style.display = 'none'; return; }

  const existantes = (stop.stop_photos || []).filter(p => p.type === 'livraison');
  const grid = document.getElementById('depot-photos-grid');
  grid.innerHTML = existantes.map(p => `
    <a href="${esc(p.photo_url)}" target="_blank" rel="noopener" style="display:block;width:64px;height:64px;border-radius:10px;overflow:hidden;border:1px solid var(--line)">
      <img src="${esc(p.photo_url)}" alt="Photo du dépôt" style="width:100%;height:100%;object-fit:cover">
    </a>`).join('')
  + pendingDepotPhotos.map((p, i) => `
    <div style="position:relative;width:64px;height:64px;border-radius:10px;overflow:hidden;border:2px solid var(--turquoise)">
      <img src="${p.base64}" alt="Nouvelle photo" style="width:100%;height:100%;object-fit:cover">
      <button type="button" onclick="removeDepotPhoto(${i})" title="Retirer"
        style="position:absolute;top:2px;right:2px;width:20px;height:20px;border-radius:50%;border:none;background:rgba(0,0,0,.6);color:#fff;font-size:13px;line-height:20px;cursor:pointer">×</button>
    </div>`).join('');

  const status = document.getElementById('depot-photo-status');
  if (pendingDepotPhotos.length && stop.statut !== 'LIVRE') {
    status.textContent = `${pendingDepotPhotos.length} photo(s) prête(s), envoyée(s) quand vous marquerez le stop livré.`;
  } else {
    status.textContent = '';
  }
  el.style.display = 'block';
}

function removeDepotPhoto(i) {
  pendingDepotPhotos.splice(i, 1);
  const stop = stops.find(s => s.id === activeStopId);
  if (stop) renderPhotoDepot(stop);
}

// Réduit la photo (1280 px max, JPEG 82 %) : même réglage que le magasin.
function compresserImage(file) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = e => {
      const img = new Image();
      img.onload = () => {
        const MAX = 1280;
        let w = img.width, h = img.height;
        if (w > MAX || h > MAX) {
          if (w > h) { h = Math.round(h * MAX / w); w = MAX; }
          else       { w = Math.round(w * MAX / h); h = MAX; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => resolve(null);
      img.src = e.target.result;
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function handleDepotPhoto(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const stop = stops.find(s => s.id === activeStopId);
  if (!stop) return;

  const base64 = await compresserImage(file);
  if (!base64) { alert('Photo illisible. Réessayez.'); return; }
  pendingDepotPhotos.push({ base64, type: 'image/jpeg' });

  // Stop déjà livré : on envoie tout de suite
  if (stop.statut === 'LIVRE') {
    document.getElementById('depot-photo-status').textContent = 'Envoi…';
    const echecs = await uploadDepotPhotos(stop.id);
    if (echecs) alert(`${echecs} photo(s) non envoyée(s). Vérifiez le réseau et réessayez.`);
  }
  renderPhotoDepot(stops.find(s => s.id === activeStopId) || stop);
}

// Envoie les photos en attente. Renvoie le nombre d'échecs ; les photos
// envoyées sont retirées de la file, les autres y restent.
async function uploadDepotPhotos(stopId) {
  let echecs = 0;
  const restantes = [];
  for (const photo of pendingDepotPhotos) {
    try {
      const r = await fetch('/api/stops/photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stop_id: stopId, image: photo.base64, content_type: photo.type, type: 'livraison' }),
      });
      if (!r.ok) throw new Error();
      const d = await r.json();
      const stop = stops.find(s => s.id === stopId);
      if (stop) {
        if (!stop.stop_photos) stop.stop_photos = [];
        stop.stop_photos.push({ photo_url: d.photo_url, type: 'livraison' });
      }
    } catch {
      echecs++;
      restantes.push(photo);
    }
  }
  pendingDepotPhotos = restantes;
  return echecs;
}


// Un nombre de colis est renseigné dès qu'il est saisi, y compris 0.
function hasColis(s) {
  return s.nombre_colis !== null && s.nombre_colis !== undefined;
}

function renderMagasinInfo(stop) {
  const container = document.getElementById('sheet-magasin-info');
  const photos = photosColissage(stop);
  const items = [];

  if (hasColis(stop)) {
    items.push(`<span style="background:var(--turquoise-soft);color:var(--turquoise-dark);border-radius:99px;padding:2px 12px;font-size:12px;font-weight:700;">${stop.nombre_colis} colis</span>`);
  }
  if (stop.emplacement) {
    items.push(`<span style="font-size:12.5px;color:var(--ink-soft);">📍 ${esc(stop.emplacement)}</span>`);
  }
  if (photos.length) {
    const label = photos.length === 1 ? 'Voir la photo' : `Voir les ${photos.length} photos`;
    items.push(`<button onclick="openPhotoGallery('${stop.id}')" style="display:inline-flex;align-items:center;gap:5px;background:var(--canvas);border:1px solid var(--line);border-radius:8px;padding:4px 12px;font:600 12.5px 'Inter',sans-serif;color:var(--ink-soft);cursor:pointer;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="13" r="4" stroke="currentColor" stroke-width="2"/></svg>${label}</button>`);
  }

  if (!items.length && !stop.commentaire_magasin && !stop.commentaire_adv) {
    container.innerHTML = '';
    return;
  }

  let html = '';
  // Consigne de l'ADV : en premier, c'est ce que le livreur doit faire sur place
  if (stop.commentaire_adv) {
    html += `<div style="background:var(--warn-soft);border-radius:10px;padding:10px 14px;font-size:13.5px;color:#8A5A12;border-left:3px solid #E0A030;margin-bottom:10px"><div style="font-size:11px;font-weight:700;letter-spacing:.04em;margin-bottom:3px">CONSIGNE ADV</div><div style="font-weight:600;white-space:pre-wrap">${esc(stop.commentaire_adv)}</div></div>`;
  }
  if (items.length) {
    html += `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:${stop.commentaire_magasin ? '10px' : '0'}">${items.join('')}</div>`;
  }
  if (stop.commentaire_magasin) {
    html += `<div style="background:var(--canvas);border-radius:10px;padding:10px 14px;font-size:13px;color:var(--ink-soft);border-left:3px solid var(--turquoise)">💬 ${esc(stop.commentaire_magasin)}</div>`;
  }

  container.innerHTML = `<div style="margin:12px 0">${html}</div>`;
}

function renderColisConfirm(stop) {
  const el = document.getElementById('sheet-colis-confirm');
  const cb = document.getElementById('cb-colis-confirme');

  if (stop.magasin_valide && stop.nombre_colis > 0 && stop.statut === 'A_LIVRER') {
    const empText = stop.emplacement ? ` (${stop.emplacement})` : '';
    document.getElementById('cb-colis-label').textContent =
      `J'ai bien pris les ${stop.nombre_colis} colis${empText}`;
    cb.checked = stop.livreur_colis_confirme || false;
    el.style.display = 'block';
  } else {
    el.style.display = 'none';
  }
}

function onColisCheckChange() {
  // Re-render actions to update disabled state
  const stop = stops.find(s => s.id === activeStopId);
  if (stop) renderStatusActions(stop);
}

// ── « J'ai livré ___ colis » ──────────────────────────────────
// Visible dès que la livraison est démarrée. La saisie conditionne le
// passage en LIVRE : c'est elle qui valide la livraison.
function renderColisLivres(stop) {
  const el   = document.getElementById('sheet-colis-livres');
  const inp  = document.getElementById('in-colis-livres');
  const att  = document.getElementById('colis-livres-attendu');
  const prep = document.getElementById('colis-livres-prepare');

  if (stop.statut === 'A_LIVRER') {
    el.style.display = 'none';
    return;
  }

  // Rappel du colissage saisi par le magasin — toujours affiché, y
  // compris quand l'information manque : le livreur doit savoir ce qui
  // était attendu, ou qu'il n'y a rien d'annoncé.
  prep.style.display = 'block';
  if (hasColis(stop)) {
    const bits = [`<b style="color:var(--turquoise-dark)">${stop.nombre_colis} colis à livrer</b>`];
    if (stop.emplacement) bits.push(esc(stop.emplacement));
    prep.innerHTML = `Annoncé par le magasin : ${bits.join(' · ')}`;
  } else if (stop.emplacement) {
    prep.innerHTML = `Annoncé par le magasin : ${esc(stop.emplacement)} — `
                   + '<span style="color:#8A5A12">nombre de colis non renseigné</span>';
  } else {
    prep.innerHTML = '<span style="color:#8A5A12">⚠ Le magasin n\'a pas renseigné '
                   + 'le nombre de colis pour ce stop.</span>';
  }

  att.textContent = hasColis(stop) ? ` sur les ${stop.nombre_colis} prévus` : '';
  inp.value = (stop.colis_livres ?? '') === '' ? '' : String(stop.colis_livres);
  el.style.display = 'block';
  renderColisEcart(stop);
}

// Saisie valide = entier >= 0. Conditionne le bouton « Marquer comme livré ».
function colisLivresValue() {
  const inp = document.getElementById('in-colis-livres');
  if (!inp) return null;
  const val = inp.value.trim();
  if (val === '') return null;
  const n = parseInt(val, 10);
  return Number.isNaN(n) || n < 0 ? null : n;
}

function renderColisEcart(stop) {
  const box = document.getElementById('colis-livres-ecart');
  const val = document.getElementById('in-colis-livres').value.trim();

  if (!val || !hasColis(stop)) { box.style.display = 'none'; return; }

  const n = parseInt(val, 10);
  if (Number.isNaN(n) || n === stop.nombre_colis) { box.style.display = 'none'; return; }

  const diff = stop.nombre_colis - n;
  box.textContent = diff > 0
    ? `⚠ ${diff} colis non livré${diff > 1 ? 's' : ''} sur ${stop.nombre_colis}. Signalez-le à l'ADV.`
    : `⚠ ${-diff} colis de plus que prévu (${stop.nombre_colis} annoncés).`;
  box.style.display = 'block';
}

function onColisLivresInput() {
  const stop = stops.find(s => s.id === activeStopId);
  if (!stop) return;
  renderColisEcart(stop);
  renderStatusActions(stop);   // débloque « Marquer comme livré »
}

// Renvoie true si la livraison peut être clôturée.
async function saveColisLivres(id) {
  const n = colisLivresValue();
  if (n === null) return false;   // le bouton est déjà désactivé dans ce cas

  try {
    const res = await fetch(`/api/stops/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ colis_livres: n }),
    });
    if (!res.ok) throw new Error();
    const stop = stops.find(s => s.id === id);
    if (stop) stop.colis_livres = n;
    return true;
  } catch {
    // Ne pas perdre l'information en silence : le livreur tranche.
    return confirm(
      'Le nombre de colis livrés n\'a pas pu être enregistré (problème réseau ou serveur).\n\n' +
      'Marquer quand même le stop comme livré ?'
    );
  }
}

function renderStatusActions(stop) {
  const container = document.getElementById('status-actions');
  const cbChecked = document.getElementById('cb-colis-confirme')?.checked;
  const needsCheck = stop.magasin_valide && stop.nombre_colis > 0 && stop.statut === 'A_LIVRER';

  // La phrase « J'ai livré ___ colis » vaut validation de la livraison :
  // sans nombre saisi, on ne peut pas clôturer le stop.
  const needsColis = stop.statut === 'EN_COURS' && colisLivresValue() === null;
  const requisEl = document.getElementById('colis-livres-requis');
  if (requisEl) requisEl.style.display = needsColis ? 'block' : 'none';

  const transitions = {
    A_LIVRER: [{ statut: 'EN_COURS', label: 'Démarrer la livraison', cls: 'active-now' }],
    EN_COURS: [{ statut: 'LIVRE',    label: 'Marquer comme livré',   cls: 'active-done' },
               { statut: 'A_LIVRER', label: 'Remettre en attente',   cls: '' }],
    LIVRE:    [{ statut: 'A_LIVRER', label: 'Annuler la livraison', cls: '' }],
  };
  const actions = transitions[stop.statut] || [];

  if (!actions.length) return;

  container.innerHTML = actions.map(a => {
    const isStart = a.statut === 'EN_COURS';
    const isDone  = a.statut === 'LIVRE';

    const blockStart = isStart && needsCheck && !cbChecked;
    const blockDone  = isDone  && needsColis;

    const disabled = blockStart || blockDone ? 'disabled' : '';
    let title = '';
    if (blockStart) title = 'Confirmez la prise en charge des colis d\'abord';
    if (blockDone)  title = 'Indiquez le nombre de colis livrés d\'abord';

    return `<button class="status-btn ${a.cls}" onclick="changeStatus('${stop.id}','${a.statut}')" ${disabled} title="${title}">${a.label}</button>`;
  }).join('');
}

async function changeStatus(id, newStatut) {
  const stop = stops.find(s => s.id === id);
  const cb = document.getElementById('cb-colis-confirme');

  // Si on démarre la livraison et checkbox cochée → sauvegarder la confirmation
  if (newStatut === 'EN_COURS' && cb && cb.checked && stop && !stop.livreur_colis_confirme) {
    try {
      await fetch(`/api/stops/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ livreur_colis_confirme: true }),
      });
    } catch { /* non-bloquant */ }
  }

  // Le nombre de colis livrés valide la livraison : il doit être
  // enregistré avant que le stop passe en LIVRE.
  if (newStatut === 'LIVRE') {
    const saved = await saveColisLivres(id);
    if (!saved) return;
  }

  try {
    const res = await fetch(`/api/stops/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statut: newStatut }),
    });
    if (!res.ok) throw new Error();
    const updated = await res.json();
    const idx = stops.findIndex(s => s.id === id);
    if (idx !== -1) stops[idx] = { ...updated, stop_photos: stops[idx]?.stop_photos || [] };
    renderStopsList();
    updateSummary();
    updateMapMarker(updated);
    routeLoaded = false;   // la tournée a changé → itinéraire à recalculer
    const sc  = STATUS_CLASS[updated.statut] || 'todo';
    const lbl = STATUS_LABEL[updated.statut] || updated.statut;
    document.getElementById('sheet-statut-current').innerHTML = `<span class="pill ${sc}">${lbl}</span>`;
    renderColisConfirm(updated);
    renderColisLivres(updated);
    renderStatusActions(updated);

    // Photo du dépôt : envoyée APRÈS le passage en LIVRE, pour que la
    // livraison soit enregistrée même si la photo échoue.
    if (newStatut === 'LIVRE' && pendingDepotPhotos.length) {
      document.getElementById('depot-photo-status').textContent = 'Envoi de la photo…';
      const echecs = await uploadDepotPhotos(id);
      if (echecs) alert(`Livraison enregistrée. ${echecs} photo(s) non envoyée(s) : rouvrez le stop pour réessayer.`);
    }
    renderPhotoDepot(stops[idx] || updated);
  } catch {
    alert('Erreur lors de la mise à jour. Réessayez.');
  }
}

function updateMapMarker(stop) {
  if (!map || !markerById[stop.id]) return;
  const sc    = STATUS_CLASS[stop.statut] || 'todo';
  const color = { done: '#3DBE7A', now: '#F2A93B', todo: '#9AA3AD' }[sc];
  const i     = stops.findIndex(s => s.id === stop.id);
  const num   = stop.ordre ?? (i + 1);
  const icon  = L.divIcon({
    className: '',
    html: `<div style="width:28px;height:28px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:12px;font-family:Inter,sans-serif">${num}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
  markerById[stop.id].setIcon(icon);
}

// ── Galerie photos ────────────────────────────────────────────
function openPhotoGallery(id) {
  const stop = trouverStop(id);
  if (!stop) return;

  const photos = photosColissage(stop);
  if (!photos.length) return;

  photoGallery = photos;
  photoGalleryIndex = 0;
  renderPhotoGallery();

  if (stop.magasin_valide_at) {
    const expiresAt = new Date(new Date(stop.magasin_valide_at).getTime() + 30 * 24 * 60 * 60 * 1000);
    document.getElementById('photo-notice').textContent =
      `Supprimée automatiquement le ${expiresAt.toLocaleDateString('fr-FR')}`;
  } else {
    document.getElementById('photo-notice').textContent = 'Supprimée automatiquement après 30 jours';
  }

  document.getElementById('photo-overlay').classList.add('open');
  document.getElementById('photo-sheet').classList.add('open');
}

function renderPhotoGallery() {
  const img = document.getElementById('photo-img');
  const nav = document.getElementById('photo-nav');
  const current = photoGallery[photoGalleryIndex];
  if (!current) return;

  img.src = current.photo_url;

  if (photoGallery.length > 1) {
    nav.style.display = 'flex';
    document.getElementById('photo-nav-label').textContent = `${photoGalleryIndex + 1} / ${photoGallery.length}`;
    document.getElementById('photo-prev').disabled = photoGalleryIndex === 0;
    document.getElementById('photo-next').disabled = photoGalleryIndex === photoGallery.length - 1;
  } else {
    nav.style.display = 'none';
  }
}

function photoNavPrev() {
  if (photoGalleryIndex > 0) { photoGalleryIndex--; renderPhotoGallery(); }
}

function photoNavNext() {
  if (photoGalleryIndex < photoGallery.length - 1) { photoGalleryIndex++; renderPhotoGallery(); }
}

function closePhotoModal() {
  document.getElementById('photo-overlay').classList.remove('open');
  document.getElementById('photo-sheet').classList.remove('open');
  document.getElementById('photo-img').src = '';
  photoGallery = [];
  photoGalleryIndex = 0;
}

// Garder l'ancienne fonction pour la compat avec la liste (bouton Photo dans la card)
function openPhotoModal(id) { openPhotoGallery(id); }

// ── Optimiser itinéraire TomTom ───────────────────────────────
async function optimizeRoute() {
  const btn = document.getElementById('btn-optimize');
  btn.disabled = true;
  btn.textContent = 'Calcul en cours…';

  try {
    const date = new Date().toISOString().split('T')[0];
    const res = await fetch('/api/routing/optimize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date }),
    });
    const data = await res.json();

    if (!res.ok) {
      alert(data.error || 'Erreur lors de l\'optimisation.');
      return;
    }

    if (data.stops && data.stops.length) {
      stops = data.stops;
      renderStopsList();
      updateSummary();
      if (map) { Object.values(markerById).forEach(m => map.removeLayer(m)); markerById = {}; renderMap(stops); }
    }

    // L'ordre a changé → la feuille de route doit être recalculée
    routeLoaded = false;
    if (livreurTab === 'route') loadRoute();

    const veh = data.vehicule === 'PL' ? '🚛 PL' : '🚗 VL';
    btn.textContent = `✓ Optimisé (${veh})`;
    setTimeout(() => {
      btn.textContent = 'Optimiser l\'itinéraire';
      btn.disabled = false;
    }, 3000);
  } catch {
    alert('Erreur réseau. Réessayez.');
    btn.textContent = 'Optimiser l\'itinéraire';
    btn.disabled = false;
  }
}

// ── Auth ──────────────────────────────────────────────────────
async function logout() {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/';
}

// ── Utils ─────────────────────────────────────────────────────
function esc(str) {
  if (!str) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Boot ──────────────────────────────────────────────────────
init();
