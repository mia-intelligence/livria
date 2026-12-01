-- ══════════════════════════════════════════════════════════════════════════════
--  Commentaire de l'ADV sur une livraison (demande de Michel, 30/11/2026)
--
--  Dans « Nouvelle livraison », l'ADV note ce que l'on livre et les précisions
--  utiles à la facturation (surtout pour une livraison SAV). Le commentaire
--  s'affiche dans la fiche du planning des sorties et dans l'historique de la
--  console.
--
--  Ce fichier :
--    1. colonne stops.commentaire_adv (vide par défaut : rien ne change pour
--       l'existant)
--    2. vue retour_suivi : le commentaire est ajouté EN DERNIÈRE COLONNE, pour
--       que le script Atrial puisse le reporter dans le suivi d'affaires. Les
--       autres colonnes et les conditions sont inchangées (identiques à
--       20261118_stop_sav.sql). Le script doit être adapté pour le lire.
--
--  À jouer dans Supabase > SQL Editor, de préférence AVANT la mise en ligne.
--  Sans la colonne : l'enregistrement d'une livraison AVEC commentaire est
--  refusé ; le reste de Livrial fonctionne normalement. Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1. Commentaire libre de l'ADV
ALTER TABLE stops ADD COLUMN IF NOT EXISTS commentaire_adv TEXT;
ALTER TABLE stops DROP CONSTRAINT IF EXISTS stops_commentaire_adv_longueur;
ALTER TABLE stops ADD CONSTRAINT stops_commentaire_adv_longueur CHECK (char_length(commentaire_adv) <= 500);
COMMENT ON COLUMN stops.commentaire_adv IS 'Commentaire libre de l''ADV saisi dans « Nouvelle livraison » : ce que l''on livre, précisions de facturation.';

-- 2. Vue lue par le script Atrial : identique à 20261118, plus le commentaire
--    en dernière colonne.
CREATE OR REPLACE VIEW retour_suivi AS
SELECT
  s.id                                   AS stop_id,
  s.numero_affaire,
  s.arc_reference,
  s.societe,
  s.statut,                              -- A_LIVRER | EN_COURS | LIVRE | ANNULE
  s.livre_le,
  s.annule_le,
  s.date_tournee,
  (s.statut_modifie_le IS NOT NULL
     AND s.statut_modifie_le > coalesce(s.retour_suivi_le, '-infinity'))   AS statut_a_reporter,
  (s.date_tournee_adv_le IS NOT NULL
     AND s.date_tournee_adv_le > coalesce(s.retour_suivi_le, '-infinity')) AS date_a_reporter,
  greatest(s.statut_modifie_le, s.date_tournee_adv_le)                     AS modifie_le,
  s.retour_suivi_le,
  s.commentaire_adv
FROM stops s
WHERE NOT (s.sav AND s.arc_reference IS NULL)
  AND greatest(s.statut_modifie_le, s.date_tournee_adv_le)
        > coalesce(s.retour_suivi_le, '-infinity')
ORDER BY greatest(s.statut_modifie_le, s.date_tournee_adv_le);

COMMENT ON VIEW retour_suivi IS 'Lignes que le script Atrial doit reporter dans le suivi d''affaires, puis acquitter avec retour_suivi_ack(ids). Les livraisons SAV sans commande ARC en sont exclues. commentaire_adv : commentaire de l''ADV, à reporter avec la ligne.';

REVOKE ALL ON retour_suivi FROM PUBLIC, anon, authenticated;
GRANT SELECT ON retour_suivi TO service_role;

NOTIFY pgrst, 'reload schema';
