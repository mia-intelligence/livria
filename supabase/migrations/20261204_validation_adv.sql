-- ══════════════════════════════════════════════════════════════════════════════
--  Préparation validée par l'ADV (demande de Nicolas, 04/12/2026)
--
--  Une livraison créée à la main dans Livrial, ou une commande de négoce sans
--  fabrication, ne passe pas toujours par le magasin. L'ADV peut maintenant
--  valider la préparation elle-même (nombre de colis obligatoire) et annuler
--  une validation tant que la livraison n'est pas partie.
--
--  Ce fichier : colonne stops.magasin_valide_par, pour savoir qui a validé
--  (MAGASIN, ADV ou ADMIN). Vide pour les validations antérieures.
--
--  À jouer dans Supabase > SQL Editor. Sans la colonne, la validation
--  fonctionne quand même : seul le « validée par… » n'est pas enregistré.
--  Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

ALTER TABLE stops ADD COLUMN IF NOT EXISTS magasin_valide_par TEXT;
ALTER TABLE stops DROP CONSTRAINT IF EXISTS stops_magasin_valide_par_valeurs;
ALTER TABLE stops ADD CONSTRAINT stops_magasin_valide_par_valeurs
  CHECK (magasin_valide_par IS NULL OR magasin_valide_par IN ('MAGASIN', 'ADV', 'ADMIN'));
COMMENT ON COLUMN stops.magasin_valide_par IS
  'Rôle qui a validé la préparation : MAGASIN, ADV ou ADMIN. NULL : non validée, ou validée avant le 04/12/2026.';
