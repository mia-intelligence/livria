const { getDB } = require('../../lib/db');
const { requireAuth } = require('../../lib/auth');
const { log } = require('../../lib/log');
const { geocoder } = require('../../lib/geo');

module.exports = async function handler(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const { id } = req.query;
  const db = getDB();
  const role = session.users.role;

  if (req.method === 'GET') {
    const { data, error } = await db.from('stops').select('*, stop_photos(id, photo_url, type, created_at)').eq('id', id).single();
    if (error || !data) return res.status(404).json({ error: 'Stop introuvable' });

    // Livreur : seulement les stops ATRIAL
    if (role === 'LIVREUR' && data.societe_livraison !== 'ATRIAL') {
      return res.status(403).json({ error: 'Accès refusé' });
    }
    return res.status(200).json(data);
  }

  if (req.method === 'PATCH') {
    const { statut, ordre, tournee, vehicule, lieu_livraison, adresse_verifiee, societe_livraison, nombre_colis, emplacement, photo_url, magasin_valide, magasin_valide_at, commentaire_magasin, livreur_colis_confirme, colis_livres, type_produit, groupe_livraison, reference_client, arc_reference, date_tournee, societe, adresse, telephone, numero_affaire, latitude, longitude, livre_le, sav } = req.body;
    const VALID_STATUTS  = ['A_LIVRER', 'EN_COURS', 'LIVRE', 'ANNULE'];
    const VALID_TOURNEES = ['ENLEVEMENT','TOURNEE LUNDI','MARDI T06-T83EST','MERCREDI T13','TOURNEE JEUDI','VENDREDI T83 OUEST','LIVRAISON CHANTIER','TRANSPORTEUR'];
    const VALID_VEHICULES = ['PL', 'VL'];
    const VALID_LIEUX     = ['CHANTIER', 'DEPOT'];

    const updates = {};

    // Date et heure réelles de la livraison, saisies par l'ADV ou l'admin
    // quand le livreur a oublié de cliquer « livré » sur le moment.
    let livreLeSaisi;
    if (['ADV', 'ADMIN'].includes(role) && livre_le) {
      const d = new Date(livre_le);
      if (Number.isNaN(d.getTime())) {
        return res.status(400).json({ error: 'Date de livraison invalide' });
      }
      if (d.getTime() > Date.now() + 5 * 60 * 1000) {
        return res.status(400).json({ error: 'La date de livraison ne peut pas être dans le futur' });
      }
      livreLeSaisi = d.toISOString();
    }

    let livreLeCorrige = null;

    if (statut !== undefined || livreLeSaisi) {
      if (statut !== undefined && !VALID_STATUTS.includes(statut)) {
        return res.status(400).json({ error: 'statut invalide' });
      }
      // Annuler une livraison est une décision ADV : le livreur ne peut pas.
      // Le passage en ANNULE est horodaté en base (annule_le) et remonte vers
      // le suivi d'affaires par la vue retour_suivi.
      if (statut === 'ANNULE' && !['ADV', 'ADMIN'].includes(role)) {
        return res.status(403).json({ error: 'Seule l\'ADV peut annuler une livraison' });
      }
      const { data: actuel } = await db.from('stops').select('societe_livraison, statut, livre_le').eq('id', id).single();
      if (!actuel) return res.status(404).json({ error: 'Stop introuvable' });
      if (role === 'LIVREUR' && actuel.societe_livraison !== 'ATRIAL') {
        return res.status(403).json({ error: 'Accès refusé' });
      }

      const dejaLivre   = actuel.statut === 'LIVRE' && !!actuel.livre_le;
      const statutFinal = statut !== undefined ? statut : actuel.statut;
      if (statut !== undefined) updates.statut = statut;

      // Horodatage de la livraison : c'est lui que le script de retour relit.
      //  - heure saisie par l'ADV ou l'admin : elle prime ;
      //  - passage en LIVRE sans heure saisie : heure du clic ;
      //  - stop déjà livré, réenregistré sans heure saisie : on n'y touche pas ;
      //  - retour en arrière : effacé.
      if (statutFinal !== 'LIVRE') {
        if (statut !== undefined) updates.livre_le = null;
      } else if (livreLeSaisi) {
        updates.livre_le = livreLeSaisi;
        // Correction d'un stop déjà livré : le statut ne change pas, donc le
        // déclencheur ne le signale pas. On le marque à reporter nous-mêmes
        // pour que la bonne date parte dans le suivi d'affaires.
        if (dejaLivre && new Date(actuel.livre_le).getTime() !== new Date(livreLeSaisi).getTime()) {
          updates.statut_modifie_le = new Date().toISOString();
          livreLeCorrige = { avant: actuel.livre_le, apres: livreLeSaisi };
        }
      } else if (!dejaLivre) {
        updates.livre_le = new Date().toISOString();
      }
    }

    if (ordre !== undefined && ['ADV', 'ADMIN'].includes(role)) {
      updates.ordre = ordre;
    }

    if (['ADV', 'ADMIN'].includes(role)) {
      if (tournee !== undefined) {
        if (tournee !== null && !VALID_TOURNEES.includes(tournee)) {
          return res.status(400).json({ error: 'tournee invalide' });
        }
        updates.tournee = tournee;
        // Sync societe_livraison avec la tournée
        if (tournee === 'ENLEVEMENT')        updates.societe_livraison = 'ENLEVEMENT';
        else if (tournee === 'TRANSPORTEUR') updates.societe_livraison = 'TRANSPORTEUR';
        else if (tournee)                    updates.societe_livraison = 'ATRIAL';
      }
      if (vehicule !== undefined) {
        if (vehicule !== null && !VALID_VEHICULES.includes(vehicule)) {
          return res.status(400).json({ error: 'vehicule invalide' });
        }
        updates.vehicule = vehicule;
      }
      // Lieu de livraison : chantier ou dépôt du client, affiché au livreur
      if (lieu_livraison !== undefined) {
        if (!VALID_LIEUX.includes(lieu_livraison)) {
          return res.status(400).json({ error: 'lieu_livraison invalide' });
        }
        updates.lieu_livraison = lieu_livraison;
      }
    }

    // Champs magasin — le MAGASIN et l'ADMIN ; l'ADV aussi depuis le 04/12/2026
    // (demande de Nicolas) : une livraison créée à la main ou une commande de
    // négoce ne passe pas toujours par le magasin, l'ADV la valide elle-même.
    let validationAnnulee = false;
    if (['MAGASIN', 'ADV', 'ADMIN'].includes(role)) {
      // Entier >= 0 ou null : 0 est une valeur valide (rien à charger).
      if (nombre_colis !== undefined) {
        if (nombre_colis === null || nombre_colis === '') {
          updates.nombre_colis = null;
        } else {
          const n = parseInt(nombre_colis, 10);
          if (Number.isNaN(n) || n < 0) {
            return res.status(400).json({ error: 'nombre_colis invalide' });
          }
          updates.nombre_colis = n;
        }
      }
      if (emplacement !== undefined)           updates.emplacement           = emplacement;
      if (photo_url !== undefined)             updates.photo_url             = photo_url;
      if (commentaire_magasin !== undefined)   updates.commentaire_magasin   = commentaire_magasin;
      if (magasin_valide !== undefined) {
        const valide = !!magasin_valide;
        const { data: avant } = await db.from('stops').select('statut, magasin_valide, nombre_colis').eq('id', id).single();
        if (!avant) return res.status(404).json({ error: 'Stop introuvable' });
        // Valider sans nombre de colis n'a pas de sens pour le livreur (0 est accepté)
        const colisConnus = updates.nombre_colis !== undefined ? updates.nombre_colis : avant.nombre_colis;
        if (valide && (colisConnus === null || colisConnus === undefined)) {
          return res.status(400).json({ error: 'Le nombre de colis est obligatoire pour valider (0 s’il n’y a rien à charger).' });
        }
        // Annuler une validation : seulement tant que la livraison n'est pas partie
        if (!valide && avant.magasin_valide && avant.statut !== 'A_LIVRER') {
          return res.status(409).json({ error: 'La livraison est partie ou close : la validation ne peut plus être annulée.' });
        }
        validationAnnulee = !valide && !!avant.magasin_valide;
        updates.magasin_valide = valide;
        updates.magasin_valide_at = valide ? (magasin_valide_at || new Date().toISOString()) : null;
        // Qui a validé (colonne ajoutée par 20261204_validation_adv.sql)
        updates.magasin_valide_par = valide ? role : null;
      }
    }

    // Confirmation colis livreur
    if (livreur_colis_confirme !== undefined && ['LIVREUR', 'ADMIN'].includes(role)) {
      updates.livreur_colis_confirme = livreur_colis_confirme;
    }

    // Nombre de colis réellement livrés — saisi par le livreur
    if (colis_livres !== undefined && ['LIVREUR', 'ADMIN'].includes(role)) {
      if (colis_livres !== null) {
        const n = parseInt(colis_livres, 10);
        if (Number.isNaN(n) || n < 0) {
          return res.status(400).json({ error: 'colis_livres invalide' });
        }
        updates.colis_livres = n;
      } else {
        updates.colis_livres = null;
      }
    }

    // Coordonnées du client — ADV et ADMIN. L'ADV corrige l'adresse de
    // livraison du stop créé automatiquement (il porte celle de facturation).
    if (['ADV', 'ADMIN'].includes(role)) {
      if (societe !== undefined && societe)   updates.societe   = societe;
      if (telephone !== undefined)            updates.telephone = telephone || null;
      // Vigilance adresse : l'ADV confirme (« Adresse OK ») ou corrige
      if (adresse_verifiee !== undefined) updates.adresse_verifiee = !!adresse_verifiee;
      if (adresse !== undefined && adresse) {
        updates.adresse = adresse;
        updates.adresse_verifiee = true;
        // Nouvelle adresse sans coordonnées fournies : on les recalcule
        if (latitude === undefined && longitude === undefined) {
          const geo = await geocoder(adresse);
          updates.latitude  = geo ? geo.latitude  : null;
          updates.longitude = geo ? geo.longitude : null;
        }
      }
    }

    // Champs admin complets — ADMIN uniquement
    if (role === 'ADMIN') {
      if (numero_affaire !== undefined)   updates.numero_affaire   = numero_affaire;
      if (latitude !== undefined)         updates.latitude         = latitude;
      if (longitude !== undefined)        updates.longitude        = longitude;
      if (societe_livraison !== undefined) {
        const VALID_SL = ['ATRIAL', 'ENLEVEMENT', 'TRANSPORTEUR'];
        if (!VALID_SL.includes(societe_livraison)) return res.status(400).json({ error: 'societe_livraison invalide' });
        updates.societe_livraison = societe_livraison;
      }
    }

    // Type produit et groupe livraison — ADV/ADMIN
    if (['ADV', 'ADMIN'].includes(role)) {
      // Date vide autorisée (stop automatique sans date prévue sur l'ARC)
      if (date_tournee !== undefined) updates.date_tournee = date_tournee || null;
      if (type_produit !== undefined) {
        const VALID_TYPES = ['PVC', 'ALU', 'MIXTE'];
        if (type_produit !== null && !VALID_TYPES.includes(type_produit)) {
          return res.status(400).json({ error: 'type_produit invalide' });
        }
        updates.type_produit = type_produit;
      }
      if (groupe_livraison !== undefined) updates.groupe_livraison = groupe_livraison;
      if (reference_client !== undefined) updates.reference_client = reference_client;
      // Livraison SAV (facture Prodevis, hors suivi d'affaires) et rattachement
      // à une commande (null pour détacher). Le lien d'une livraison ordinaire
      // est dans arc_reference ; celui d'un SAV dans sav_arc_reference, pour que
      // le suivi d'affaires ne le prenne pas pour la livraison de la commande.
      // Cocher ou décocher « SAV » déplace le lien d'une colonne à l'autre.
      if (sav !== undefined || arc_reference !== undefined) {
        const { data: avant } = await db.from('stops').select('*').eq('id', id).single();
        if (!avant) return res.status(404).json({ error: 'Stop introuvable' });
        const savFinal = sav !== undefined ? !!sav : !!avant.sav;
        const lien = arc_reference !== undefined
          ? (String(arc_reference || '').trim() || null)
          : (avant.arc_reference || avant.sav_arc_reference || null);
        if (sav !== undefined) updates.sav = savFinal;
        const arcFinal = savFinal ? null : lien;
        const origineFinale = savFinal ? lien : null;
        if (arcFinal !== (avant.arc_reference || null)) updates.arc_reference = arcFinal;
        if (origineFinale !== (avant.sav_arc_reference || null)) updates.sav_arc_reference = origineFinale;
      }
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'Aucun champ à mettre à jour' });
    }

    updates.updated_at = new Date().toISOString();

    const enregistrer = valeurs => db
      .from('stops')
      .update(valeurs)
      .eq('id', id)
      .select('*, stop_photos(id, photo_url, type, created_at)')
      .single();

    let { data, error } = await enregistrer(updates);
    // Colonne magasin_valide_par absente (migration 20261204_validation_adv.sql
    // pas encore jouée) : on enregistre sans elle, la validation reste possible.
    if (error && 'magasin_valide_par' in updates && String(error.message).includes('magasin_valide_par')) {
      delete updates.magasin_valide_par;
      ({ data, error } = await enregistrer(updates));
    }

    if (error && String(error.message).includes('sav_arc_reference')) {
      return res.status(500).json({ error: 'Passer en SAV une livraison rattachée à une affaire demande une mise à jour de la base (20261218_sav_affaire.sql).' });
    }
    if (error) return res.status(500).json({ error: error.message });
    if (!data) return res.status(404).json({ error: 'Stop introuvable' });

    // Log actions clés
    const userIdentifiant = session.users.identifiant;
    if (updates.statut) await log(userIdentifiant, `STOP_${updates.statut}`, { stop_id: id, societe: data.societe, ...(updates.livre_le ? { livre_le: updates.livre_le } : {}) });
    if (livreLeCorrige) await log(userIdentifiant, 'STOP_LIVRE_LE_CORRIGE', { stop_id: id, societe: data.societe, ...livreLeCorrige });
    if (updates.adresse) await log(userIdentifiant, 'STOP_ADRESSE_MODIFIEE', { stop_id: id, societe: data.societe, adresse: updates.adresse });
    if (updates.magasin_valide) await log(userIdentifiant, 'STOP_MAGASIN_VALIDE', { stop_id: id, societe: data.societe, colis: data.nombre_colis, par: role });
    if (validationAnnulee) await log(userIdentifiant, 'STOP_MAGASIN_VALIDATION_ANNULEE', { stop_id: id, societe: data.societe, par: role });
    if (updates.password_hash) await log(userIdentifiant, 'PASSWORD_RESET', { stop_id: id });

    return res.status(200).json(data);
  }

  if (req.method === 'DELETE') {
    if (!['ADV', 'ADMIN'].includes(role)) {
      return res.status(403).json({ error: 'Accès refusé' });
    }

    const { error } = await db.from('stops').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(204).end();
  }

  return res.status(405).json({ error: 'Méthode non autorisée' });
};
