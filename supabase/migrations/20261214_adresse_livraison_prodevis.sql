-- ══════════════════════════════════════════════════════════════════════════════
--  Adresse de livraison renseignée dans ProDevis (décision Laëtitia, 14/12/2026)
--
--  Depuis le 15/12, le suivi d'affaires crée lui-même la ligne arc_commandes des
--  commandes sans ARC (devis interne, négoce) et y écrit l'adresse de livraison
--  de ProDevis : arc_commandes.adresse_livraison et telephone_livraison.
--  Livrial ne lisait pas ces colonnes : le stop partait toujours avec l'adresse
--  de facturation.
--
--  Règle : l'adresse de livraison de la commande l'emporte sur la facturation.
--    - à la création automatique du stop : adresse saisie par l'ADV avant le
--      stop, sinon adresse de livraison de la commande, sinon facturation ;
--      idem pour le téléphone. Un stop né avec une adresse de livraison n'est
--      pas « à vérifier » ;
--    - quand le suivi d'affaires change l'adresse de livraison : le stop suit
--      s'il n'est pas encore parti (statut « à livrer »). En cours, livré ou
--      annulé : on n'y touche pas. La position GPS est recalculée, et une
--      tournée déduite du code postal est recalculée (le stop repasse alors
--      « à placer ») ; une tournée choisie à la main (lundi, jeudi, chantier)
--      est gardée ;
--    - pas encore de stop : l'adresse du suivi remplace celle que l'ADV avait
--      saisie depuis le planning des sorties (la dernière modification compte) ;
--    - une ligne réécrite avec la même adresse ne change rien : une adresse
--      corrigée dans Livrial n'est pas écrasée par le passage suivant du script.
--
--  Ce fichier :
--    1. colonnes arc_commandes.adresse_livraison / telephone_livraison (créées
--       si le suivi ne l'a pas fait)
--    2. creer_stop_depuis_arc : identique à 20261204_arc_remplacee_par.sql,
--       sauf l'adresse et le téléphone (repères NOUVEAU)
--    3. déclencheur : le stop suit l'adresse de livraison du suivi
--    4. rattrapage : stops automatiques « à livrer », adresse jamais vérifiée,
--       des lignes ProDevis déjà créées
--
--  À jouer dans Supabase > SQL Editor, APRÈS 20261204_arc_remplacee_par.sql.
--  Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1. Adresse de livraison de la commande
ALTER TABLE arc_commandes ADD COLUMN IF NOT EXISTS adresse_livraison   TEXT;
ALTER TABLE arc_commandes ADD COLUMN IF NOT EXISTS telephone_livraison TEXT;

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
  -- NOUVEAU : adresse de livraison de la commande (ProDevis, suivi d'affaires)
  v_livraison text := nullif(trim(coalesce(c.adresse_livraison, '')), '');
  v_verifiee  boolean := FALSE;
  -- La date corrigée dans le suivi l'emporte sur celle de l'ARC
  v_date     date    := coalesce(c.date_sortie_suivi, c.date_livraison_prevue);
  -- Date du jour en heure française (la base tourne en UTC)
  v_aujourdhui date  := (now() AT TIME ZONE 'Europe/Paris')::date;
BEGIN
  -- Document hors sujet (devis, sans numéro)
  IF v_numero = '' THEN RETURN NULL; END IF;
  IF c.type_document IS NOT NULL AND c.type_document <> 'ARC' THEN RETURN NULL; END IF;
  -- Ancienne version d'un ARC réémis sous un autre nom de chantier
  IF c.remplacee_par IS NOT NULL THEN RETURN NULL; END IF;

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

  -- NOUVEAU : l'adresse de livraison de la commande l'emporte sur la
  -- facturation ; c'est une vraie adresse de livraison, pas « à vérifier ».
  IF v_livraison IS NOT NULL THEN
    v_adresse  := v_livraison;
    v_verifiee := TRUE;
  END IF;

  -- L'adresse de livraison saisie par l'ADV depuis le planning des
  -- sorties, avant que l'affaire soit finie, l'emporte sur celle de l'ARC.
  SELECT * INTO v_saisie FROM arc_adresses_livraison a WHERE a.reference_complete = c.reference_complete;
  IF nullif(trim(coalesce(v_saisie.adresse, '')), '') IS NOT NULL THEN
    v_adresse := trim(v_saisie.adresse);
  END IF;

  -- Le mode choisi dans le suivi d'affaires l'emporte sur celui de l'ARC
  v_mode := coalesce(c.mode_livraison_suivi, c.mode_livraison);
  v_mode := CASE WHEN v_mode IN ('ATRIAL', 'ENLEVEMENT', 'TRANSPORTEUR') THEN v_mode ELSE 'ATRIAL' END;

  -- Tournée : enlèvement et transporteur ont la leur ; pour une livraison
  -- Atrial, elle vient du code postal. Adresse saisie par l'ADV avec un code
  -- postal : on le lit dedans (le chantier n'est pas forcément dans la commune
  -- de facturation) ; sinon champ de l'ARC, à défaut lu dans l'adresse.
  -- NOUVEAU : avec une adresse de livraison sans saisie de l'ADV, le code
  -- postal est lu dans cette adresse seulement (celui de la facturation
  -- enverrait le stop dans la mauvaise tournée).
  v_cp := CASE WHEN trim(coalesce(v_saisie.adresse, '')) ~ '\m\d{5}\M' THEN v_adresse
               WHEN nullif(trim(coalesce(v_saisie.adresse, '')), '') IS NULL AND v_livraison IS NOT NULL THEN v_adresse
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
             nullif(trim(coalesce(c.telephone_livraison, '')), ''),   -- NOUVEAU
             nullif(trim(coalesce(c.mobile_client, c.telephone_client, '')), '')),
    c.numero_document,
    v_mode,
    v_tournee,
    'PL',
    'CHANTIER',
    v_verifiee,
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

-- 3. Le stop suit l'adresse de livraison du suivi
CREATE OR REPLACE FUNCTION stops_suivre_adresse_suivi(p_reference text, p_adresse text, p_telephone text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_adresse   text := nullif(trim(coalesce(p_adresse, '')), '');
  v_telephone text := nullif(trim(coalesce(p_telephone, '')), '');
  v_tournee   text;
  v_nb        integer := 0;
BEGIN
  IF p_reference IS NULL OR v_adresse IS NULL THEN RETURN 0; END IF;
  v_tournee := tournee_depuis_cp(v_adresse);

  UPDATE stops s
     SET adresse = v_adresse,
         adresse_verifiee = TRUE,
         -- Position à recalculer (géocodage des adresses sans position)
         latitude = NULL,
         longitude = NULL,
         telephone = coalesce(v_telephone, s.telephone),
         -- Livraison Atrial dont la tournée vient du code postal : elle suit la
         -- nouvelle adresse et le stop repasse « à placer ». Une tournée choisie
         -- à la main est gardée.
         tournee = CASE WHEN s.societe_livraison = 'ATRIAL' AND v_tournee IS NOT NULL
                             AND (s.tournee IS NULL OR s.tournee IN ('MARDI T06-T83EST', 'MERCREDI T13', 'VENDREDI T83 OUEST'))
                        THEN v_tournee ELSE s.tournee END,
         ordre = CASE WHEN s.societe_livraison = 'ATRIAL' AND v_tournee IS NOT NULL
                           AND (s.tournee IS NULL OR s.tournee IN ('MARDI T06-T83EST', 'MERCREDI T13', 'VENDREDI T83 OUEST'))
                           AND s.tournee IS DISTINCT FROM v_tournee
                      THEN 99 ELSE s.ordre END,
         updated_at = now()
   WHERE s.arc_reference = p_reference
     AND s.statut = 'A_LIVRER'
     AND s.adresse IS DISTINCT FROM v_adresse;
  GET DIAGNOSTICS v_nb = ROW_COUNT;
  RETURN v_nb;
END;
$$;

CREATE OR REPLACE FUNCTION arc_commandes_adresse_livraison()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Seulement un vrai changement d'adresse : le script réécrit la ligne à
  -- chaque passage, la même adresse ne doit pas écraser une correction de l'ADV.
  IF nullif(trim(coalesce(NEW.adresse_livraison, '')), '') IS NOT NULL
     AND trim(NEW.adresse_livraison) IS DISTINCT FROM trim(coalesce(OLD.adresse_livraison, '')) THEN
    PERFORM stops_suivre_adresse_suivi(NEW.reference_complete, NEW.adresse_livraison, NEW.telephone_livraison);
    -- Pas encore de stop : l'adresse du suivi remplace la saisie de l'ADV
    UPDATE arc_adresses_livraison a SET adresse = NULL
     WHERE a.reference_complete = NEW.reference_complete AND a.adresse IS NOT NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS arc_commandes_adresse_livraison ON arc_commandes;
CREATE TRIGGER arc_commandes_adresse_livraison
  AFTER UPDATE OF adresse_livraison ON arc_commandes
  FOR EACH ROW EXECUTE FUNCTION arc_commandes_adresse_livraison();

-- 4. Rattrapage : les lignes ProDevis déjà créées. Seulement les stops
--    automatiques dont l'ADV n'a jamais vérifié ni corrigé l'adresse.
DO $$
DECLARE r record; v_total integer := 0;
BEGIN
  FOR r IN
    SELECT DISTINCT c.reference_complete, c.adresse_livraison, c.telephone_livraison
      FROM arc_commandes c
      JOIN stops s ON s.arc_reference = c.reference_complete
     WHERE c.fichier_source ILIKE 'ProDevis%'
       AND nullif(trim(coalesce(c.adresse_livraison, '')), '') IS NOT NULL
       AND s.statut = 'A_LIVRER' AND s.origine = 'auto_fini' AND s.adresse_verifiee = FALSE
  LOOP
    v_total := v_total + stops_suivre_adresse_suivi(r.reference_complete, r.adresse_livraison, r.telephone_livraison);
  END LOOP;
  RAISE NOTICE 'Stops mis à l''adresse de livraison ProDevis : %', v_total;
END;
$$;

-- Contrôle : les lignes ProDevis, leur adresse et celle de leur stop
-- SELECT c.reference_complete, c.statut_suivi, c.adresse_livraison, c.adresse_facturation, s.adresse AS adresse_stop, s.statut
--   FROM arc_commandes c LEFT JOIN stops s ON s.arc_reference = c.reference_complete
--  WHERE c.fichier_source ILIKE 'ProDevis%' ORDER BY 1;

NOTIFY pgrst, 'reload schema';
