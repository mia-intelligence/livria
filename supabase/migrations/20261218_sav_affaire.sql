-- ══════════════════════════════════════════════════════════════════════════════
--  SAV rattaché à son affaire d'origine (remarque de Michel, 18/12/2026)
--
--  Constat : un SAV rattaché à une commande (stops.arc_reference) était pris
--  pour la livraison de cette commande. Sur le planning des sorties il
--  s'affichait « LIVRÉE », grisé, avec tout le contenu de la commande, parce
--  que l'affaire d'origine est déjà livrée dans le suivi d'affaires. Et le
--  suivi pouvait le fermer tout seul (20261123_stop_livre_par_suivi.sql).
--
--  Règle : le lien d'un SAV avec son affaire d'origine a sa propre colonne,
--  stops.sav_arc_reference. Un SAV ne porte jamais arc_reference. Ainsi, sans
--  rien changer aux déclencheurs ni à la vue retour_suivi :
--    - la fermeture automatique par le suivi ne le touche pas (elle cherche
--      arc_reference) ;
--    - la vue retour_suivi ne le propose pas au script Atrial (elle exclut
--      déjà « sav ET arc_reference vide ») ;
--    - la création automatique du stop d'une affaire (creer_stop_depuis_arc)
--      n'est plus empêchée par un SAV.
--
--  Ce fichier :
--    1. colonne stops.sav_arc_reference (vide par défaut : rien ne change pour
--       l'existant)
--    2. rattrapage : les stops DÉJÀ cochés « SAV » qui portent une commande
--       voient leur lien déplacé dans la nouvelle colonne. Les autres stops ne
--       sont pas touchés.
--
--  Ce fichier ne modifie aucune fonction, aucun déclencheur, aucune vue, et
--  n'écrit rien dans arc_commandes.
--
--  À jouer dans Supabase > SQL Editor, APRÈS 20261118_stop_sav.sql. Sans la
--  colonne, Livrial fonctionne comme avant ; seul le rattachement d'un SAV à
--  une affaire est refusé, avec un message. Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

-- Contrôle AVANT (lecture seule) : les stops que le rattrapage va déplacer
-- SELECT id, societe, numero_affaire, arc_reference, statut, date_tournee
--   FROM stops WHERE sav AND arc_reference IS NOT NULL ORDER BY date_tournee;

-- 1. Affaire d'origine d'un SAV
ALTER TABLE stops ADD COLUMN IF NOT EXISTS sav_arc_reference TEXT;
COMMENT ON COLUMN stops.sav_arc_reference IS
  'Livraison SAV : reference_complete de l''affaire d''origine (arc_commandes). Simple repère pour l''ADV : ni statut, ni contenu, ni retour vers le suivi d''affaires. Un SAV ne porte pas arc_reference.';

CREATE INDEX IF NOT EXISTS stops_sav_arc_reference_idx ON stops (sav_arc_reference) WHERE sav_arc_reference IS NOT NULL;

-- 2. Rattrapage : SAV déjà rattachés à une commande par arc_reference
UPDATE stops
   SET sav_arc_reference = arc_reference,
       arc_reference     = NULL
 WHERE sav
   AND arc_reference IS NOT NULL;

-- Contrôle APRÈS : les SAV rattachés à une affaire
-- SELECT id, societe, numero_affaire, sav_arc_reference, statut, date_tournee
--   FROM stops WHERE sav_arc_reference IS NOT NULL ORDER BY date_tournee;

NOTIFY pgrst, 'reload schema';
