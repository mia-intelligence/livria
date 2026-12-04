-- ══════════════════════════════════════════════════════════════════════════════
--  Mode de livraison changé dans le suivi d'affaires (demande de Nicolas, 04/12/2026)
--
--  Le suivi d'affaires envoie le mode choisi dans arc_commandes.mode_livraison_suivi
--  (ATRIAL, TRANSPORTEUR ou ENLEVEMENT, mêmes valeurs que mode_livraison). La
--  colonne reste vide tant que personne ne change le mode dans le suivi.
--
--  Règle : le mode du suivi l'emporte sur celui de l'ARC.
--    - à la création automatique du stop : mode du suivi s'il est rempli, sinon
--      celui de l'ARC, comme avant ;
--    - quand le suivi change le mode : le stop suit s'il n'est pas encore parti
--      (statut « à livrer »). En cours, livré ou annulé : on n'y touche pas ;
--    - passage en enlèvement ou transporteur : la tournée porte ce nom ;
--    - passage en livraison Atrial : la tournée est déduite du code postal de
--      l'adresse du stop et le stop repasse « à placer » (ordre 99), pour que
--      l'ADV le range dans la tournée.
--  Un mode changé ensuite par l'ADV dans Livrial n'est pas renvoyé au suivi :
--  l'écart apparaît dans « Affaires à signaler ».
--
--  Ce fichier :
--    1. colonne arc_commandes.mode_livraison_suivi (NULL = mode de l'ARC)
--    2. creer_stop_depuis_arc : identique à 20261124_adresse_avant_stop.sql,
--       sauf le mode (repère NOUVEAU)
--    3. déclencheur : le stop suit le mode du suivi
--    4. rattrapage : les stops « à livrer » dont le suivi a déjà changé le mode
--
--  À jouer dans Supabase > SQL Editor, APRÈS 20261124_adresse_avant_stop.sql et
--  AVANT que le suivi n'envoie la colonne. Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1. Mode choisi dans le suivi d'affaires
ALTER TABLE arc_commandes ADD COLUMN IF NOT EXISTS mode_livraison_suivi TEXT;
ALTER TABLE arc_commandes DROP CONSTRAINT IF EXISTS arc_commandes_mode_livraison_suivi_valeurs;
ALTER TABLE arc_commandes ADD CONSTRAINT arc_commandes_mode_livraison_suivi_valeurs
  CHECK (mode_livraison_suivi IS NULL OR mode_livraison_suivi IN ('ATRIAL', 'TRANSPORTEUR', 'ENLEVEMENT'));
COMMENT ON COLUMN arc_commandes.mode_livraison_suivi IS
  'Mode de livraison choisi dans le suivi d''affaires (ATRIAL, TRANSPORTEUR, ENLEVEMENT). NULL : celui de l''ARC (mode_livraison).';

-- 2. Création d'un stop depuis une commande ARC
CREATE OR REPLACE FUNCTION creer_stop_depuis_arc(c arc_commandes)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id       uuid;
  v_numero   text := upper(trim(coalesce(c.numero_document, '')));
  v_adresse  text;
  v_mode     text;
  v_cp       text;
  v_tournee  text;
  v_ordre    integer := 99;
  v_saisie   arc_adresses_livraison%ROWTYPE;   -- adresse saisie par l'ADV avant le stop
  -- La date corrigée dans le suivi l'emporte sur celle de l'ARC
  v_date     date    := coalesce(c.date_sortie_suivi, c.date_livraison_prevue);
  -- Date du jour en heure française (la base tourne en UTC)
  v_aujourdhui date  := (now() AT TIME ZONE 'Europe/Paris')::date;
BEGIN
  -- Document hors sujet (devis, sans numéro)
  IF v_numero = '' THEN RETURN NULL; END IF;
  IF c.type_document IS NOT NULL AND c.type_document <> 'ARC' THEN RETURN NULL; END IF;

  -- Déjà un stop : par la clé exacte, ou par le numéro d'affaire (stops anciens)
  IF EXISTS (SELECT 1 FROM stops s
             WHERE s.arc_reference = c.reference_complete
                OR upper(trim(coalesce(s.numero_affaire, ''))) = v_numero) THEN
    RETURN NULL;
  END IF;

  -- Masquée par l'ADV (livrée hors Livrial, annulée…)
  IF to_regclass('public.arc_masques') IS NOT NULL
     AND EXISTS (SELECT 1 FROM arc_masques m WHERE m.reference_complete = c.reference_complete) THEN
    RETURN NULL;
  END IF;

  -- Adresse de facturation par défaut ; l'ADV la corrige en planifiant
  v_adresse := concat_ws(', ',
                 nullif(trim(coalesce(c.adresse_facturation, '')), ''),
                 nullif(trim(concat_ws(' ', c.code_postal, c.ville)), ''));
  IF v_adresse IS NULL OR v_adresse = '' THEN v_adresse := 'Adresse à compléter'; END IF;

  -- L'adresse de livraison saisie par l'ADV depuis le planning des
  -- sorties, avant que l'affaire soit finie, l'emporte sur celle de l'ARC.
  SELECT * INTO v_saisie FROM arc_adresses_livraison a WHERE a.reference_complete = c.reference_complete;
  IF nullif(trim(coalesce(v_saisie.adresse, '')), '') IS NOT NULL THEN
    v_adresse := trim(v_saisie.adresse);
  END IF;

  -- NOUVEAU : le mode choisi dans le suivi d'affaires l'emporte sur celui de l'ARC
  v_mode := coalesce(c.mode_livraison_suivi, c.mode_livraison);
  v_mode := CASE WHEN v_mode IN ('ATRIAL', 'ENLEVEMENT', 'TRANSPORTEUR') THEN v_mode ELSE 'ATRIAL' END;

  -- Tournée : enlèvement et transporteur ont la leur ; pour une livraison
  -- Atrial, elle vient du code postal. Adresse saisie par l'ADV avec un code
  -- postal : on le lit dedans (le chantier n'est pas forcément dans la commune
  -- de facturation) ; sinon champ de l'ARC, à défaut lu dans l'adresse.
  v_cp := CASE WHEN trim(coalesce(v_saisie.adresse, '')) ~ '\m\d{5}\M' THEN v_adresse
               ELSE coalesce(nullif(trim(coalesce(c.code_postal, '')), ''), v_adresse) END;
  v_tournee := CASE WHEN v_mode IN ('ENLEVEMENT', 'TRANSPORTEUR') THEN v_mode
                    ELSE tournee_depuis_cp(v_cp) END;

  -- Une date déjà passée n'est pas une date de tournée. Le stop part sans
  -- date et reste « à planifier » ; l'ADV en fixe une.
  IF v_date IS NOT NULL AND v_date < v_aujourdhui THEN
    v_date := NULL;
  END IF;

  -- Date à venir ET tournée connues : le stop prend la dernière place de la
  -- journée (comme le bouton « Planifier » de l'ADV). Sinon ordre 99 : il
  -- reste dans « Affaires à planifier ».
  IF v_date IS NOT NULL AND v_tournee IS NOT NULL THEN
    SELECT coalesce(max(s.ordre), 0) + 1 INTO v_ordre
    FROM stops s
    WHERE s.date_tournee = v_date AND s.ordre <> 99;
  END IF;

  INSERT INTO stops (
    societe, adresse, telephone, numero_affaire,
    societe_livraison, tournee, vehicule, lieu_livraison, adresse_verifiee,
    statut, ordre, date_tournee,
    type_produit, reference_client, arc_reference, origine
  ) VALUES (
    coalesce(nullif(trim(coalesce(c.societe, '')), ''), c.reference_complete),
    v_adresse,
    coalesce(nullif(trim(coalesce(v_saisie.telephone, '')), ''),
             nullif(trim(coalesce(c.mobile_client, c.telephone_client, '')), '')),
    c.numero_document,
    v_mode,
    v_tournee,
    'PL',
    'CHANTIER',
    FALSE,
    'A_LIVRER', v_ordre, v_date,
    CASE WHEN c.gamme IN ('PVC', 'ALU', 'MIXTE') THEN c.gamme ELSE NULL END,
    nullif(trim(coalesce(c.reference, '')), ''),
    c.reference_complete,
    'auto_fini'
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- 3. Le stop suit le mode du suivi
CREATE OR REPLACE FUNCTION stops_suivre_mode_suivi(p_reference text, p_mode text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('ATRIAL', 'TRANSPORTEUR', 'ENLEVEMENT') THEN RETURN; END IF;

  UPDATE stops s
     SET societe_livraison = p_mode,
         tournee = CASE
                     WHEN p_mode IN ('ENLEVEMENT', 'TRANSPORTEUR') THEN p_mode
                     -- Livraison Atrial : la tournée vient du code postal de l'adresse du stop
                     ELSE tournee_depuis_cp(s.adresse)
                   END,
         -- Livraison Atrial : à placer dans la tournée par l'ADV
         ordre = CASE WHEN p_mode = 'ATRIAL' THEN 99 ELSE s.ordre END,
         updated_at = now()
   WHERE s.arc_reference = p_reference
     AND s.statut = 'A_LIVRER'
     AND s.societe_livraison IS DISTINCT FROM p_mode;
END;
$$;

CREATE OR REPLACE FUNCTION arc_commandes_mode_livraison_suivi()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.mode_livraison_suivi IS NOT NULL
     AND NEW.mode_livraison_suivi IS DISTINCT FROM OLD.mode_livraison_suivi THEN
    PERFORM stops_suivre_mode_suivi(NEW.reference_complete, NEW.mode_livraison_suivi);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS arc_commandes_mode_livraison_suivi ON arc_commandes;
CREATE TRIGGER arc_commandes_mode_livraison_suivi
  AFTER UPDATE OF mode_livraison_suivi ON arc_commandes
  FOR EACH ROW EXECUTE FUNCTION arc_commandes_mode_livraison_suivi();

-- 4. Rattrapage (sans effet tant que le suivi n'a rien envoyé)
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT reference_complete, mode_livraison_suivi FROM arc_commandes WHERE mode_livraison_suivi IS NOT NULL LOOP
    PERFORM stops_suivre_mode_suivi(r.reference_complete, r.mode_livraison_suivi);
  END LOOP;
END;
$$;

-- Contrôle : les affaires dont le mode a été changé dans le suivi
-- SELECT c.numero_document, c.societe, c.mode_livraison, c.mode_livraison_suivi, s.societe_livraison, s.tournee, s.statut
--   FROM arc_commandes c LEFT JOIN stops s ON s.arc_reference = c.reference_complete
--  WHERE c.mode_livraison_suivi IS NOT NULL ORDER BY c.numero_document;
