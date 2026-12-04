-- ══════════════════════════════════════════════════════════════════════════════
--  ARC réémis sous un autre nom de chantier (04/12/2026)
--
--  Constat : la clé d'une commande est « numéro + nom de chantier ». Quand un ARC
--  revient avec un autre nom de chantier, le suivi d'affaires crée une nouvelle
--  ligne dans arc_commandes et laisse l'ancienne en double. Le stop Livrial
--  restait attaché à l'ancienne ligne, qui n'est plus mise à jour : il ne se
--  fermait pas quand l'affaire passait « livrée » et ne suivait ni la date ni
--  le mode. Sans stop, l'affaire apparaissait deux fois sur les plannings.
--
--  Le suivi (Étienne) renseigne maintenant arc_commandes.remplacee_par sur
--  l'ancienne ligne : la reference_complete de la ligne qui fait foi.
--
--  Règle : l'ancienne ligne ne compte plus.
--    - ses stops sont rattachés à la nouvelle ligne (le nom de chantier du stop
--      suit s'il était celui de l'ancienne ligne), puis remis d'accord avec
--      elle : statut « livrée », date de sortie, mode de livraison ;
--    - l'adresse saisie par l'ADV avant le stop et le masquage suivent aussi ;
--    - elle ne crée plus de stop ; Livrial ne l'affiche plus (plannings,
--      « Affaires à signaler », recherche d'une commande).
--
--  Ce fichier :
--    1. colonne arc_commandes.remplacee_par (créée si le suivi ne l'a pas fait)
--    2. creer_stop_depuis_arc : identique à 20261204_mode_livraison_suivi.sql,
--       sauf le refus d'une ligne remplacée (repère NOUVEAU)
--    3. fonction de rattachement + déclencheur
--    4. rattrapage des lignes déjà marquées
--
--  À jouer dans Supabase > SQL Editor, APRÈS 20261204_mode_livraison_suivi.sql.
--  Rejouable sans risque.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1. Ligne qui remplace celle-ci
ALTER TABLE arc_commandes ADD COLUMN IF NOT EXISTS remplacee_par TEXT;
COMMENT ON COLUMN arc_commandes.remplacee_par IS
  'ARC réémis sous un autre nom de chantier : reference_complete de la ligne qui fait foi. NULL : cette ligne fait foi.';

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
  -- NOUVEAU : ancienne version d'un ARC réémis sous un autre nom de chantier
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

-- 3. Rattachement des stops d'une ancienne ligne à celle qui fait foi
CREATE OR REPLACE FUNCTION arc_rattacher_remplacee(p_ancienne text, p_nouvelle text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cible   text := p_nouvelle;
  v_suite   text;
  v_tours   integer := 0;
  v_anc     arc_commandes%ROWTYPE;
  v_nouv    arc_commandes%ROWTYPE;
  v_nb      integer := 0;
  v_source  text := coalesce(current_setting('livrial.source', true), '');
  v_aujourdhui date := (now() AT TIME ZONE 'Europe/Paris')::date;
BEGIN
  IF p_ancienne IS NULL OR p_nouvelle IS NULL OR p_ancienne = p_nouvelle THEN RETURN 0; END IF;

  -- La nouvelle ligne a pu être remplacée à son tour : on va au bout de la chaîne
  LOOP
    SELECT remplacee_par INTO v_suite FROM arc_commandes WHERE reference_complete = v_cible;
    EXIT WHEN v_suite IS NULL OR v_suite = v_cible OR v_tours >= 5;
    v_cible := v_suite;
    v_tours := v_tours + 1;
  END LOOP;
  IF v_cible = p_ancienne THEN RETURN 0; END IF;   -- boucle : on ne touche à rien

  SELECT * INTO v_anc  FROM arc_commandes WHERE reference_complete = p_ancienne;
  SELECT * INTO v_nouv FROM arc_commandes WHERE reference_complete = v_cible;
  IF v_nouv.reference_complete IS NULL THEN RETURN 0; END IF;   -- ligne qui fait foi absente

  -- Les stops changent de commande ; le nom de chantier suit s'il était celui de l'ARC
  UPDATE stops s
     SET arc_reference = v_cible,
         reference_client = CASE
           WHEN nullif(trim(coalesce(v_nouv.reference, '')), '') IS NOT NULL
                AND (s.reference_client IS NULL
                     OR upper(trim(s.reference_client)) = upper(trim(coalesce(v_anc.reference, ''))))
           THEN trim(v_nouv.reference) ELSE s.reference_client END,
         updated_at = now()
   WHERE s.arc_reference = p_ancienne;
  GET DIAGNOSTICS v_nb = ROW_COUNT;

  -- Adresse saisie par l'ADV avant le stop : elle suit, sauf si la nouvelle ligne en a déjà une
  IF to_regclass('public.arc_adresses_livraison') IS NOT NULL THEN
    UPDATE arc_adresses_livraison a SET reference_complete = v_cible
     WHERE a.reference_complete = p_ancienne
       AND NOT EXISTS (SELECT 1 FROM arc_adresses_livraison b WHERE b.reference_complete = v_cible);
  END IF;
  -- Commande masquée par l'ADV : la nouvelle ligne l'est aussi
  IF to_regclass('public.arc_masques') IS NOT NULL THEN
    UPDATE arc_masques m SET reference_complete = v_cible
     WHERE m.reference_complete = p_ancienne
       AND NOT EXISTS (SELECT 1 FROM arc_masques b WHERE b.reference_complete = v_cible);
  END IF;

  IF v_nb = 0 THEN RETURN 0; END IF;

  -- Les stops rattachés se remettent d'accord avec la ligne qui fait foi.
  -- Statut : on repasse par le déclencheur du suivi (affaire déjà « livrée »).
  UPDATE arc_commandes SET statut_suivi = statut_suivi WHERE reference_complete = v_cible;
  -- Date de sortie corrigée dans le suivi (même règle que arc_commandes_date_sortie_suivi)
  IF v_nouv.date_sortie_suivi IS NOT NULL AND v_nouv.date_sortie_suivi >= v_aujourdhui THEN
    PERFORM set_config('livrial.source', 'suivi', true);
    UPDATE stops
       SET date_tournee = v_nouv.date_sortie_suivi
     WHERE arc_reference = v_cible
       AND statut = 'A_LIVRER'
       AND date_tournee IS DISTINCT FROM v_nouv.date_sortie_suivi;
    PERFORM set_config('livrial.source', v_source, true);
  END IF;
  -- Mode de livraison choisi dans le suivi
  PERFORM stops_suivre_mode_suivi(v_cible, v_nouv.mode_livraison_suivi);

  RETURN v_nb;
END;
$$;

CREATE OR REPLACE FUNCTION arc_commandes_remplacee_par()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.remplacee_par IS NOT NULL THEN
    PERFORM arc_rattacher_remplacee(NEW.reference_complete, NEW.remplacee_par);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS arc_commandes_remplacee_par ON arc_commandes;
CREATE TRIGGER arc_commandes_remplacee_par
  AFTER INSERT OR UPDATE OF remplacee_par ON arc_commandes
  FOR EACH ROW EXECUTE FUNCTION arc_commandes_remplacee_par();

-- 4. Rattrapage : les lignes déjà marquées par le suivi
DO $$
DECLARE r record; v_total integer := 0;
BEGIN
  FOR r IN SELECT reference_complete, remplacee_par FROM arc_commandes WHERE remplacee_par IS NOT NULL LOOP
    v_total := v_total + arc_rattacher_remplacee(r.reference_complete, r.remplacee_par);
  END LOOP;
  RAISE NOTICE 'Stops rattachés à la ligne qui fait foi : %', v_total;
END;
$$;

-- Contrôle : les ARC réémis, et ce qui reste attaché à l'ancienne ligne (doit être vide)
-- SELECT c.reference_complete AS ancienne, c.remplacee_par AS fait_foi,
--        (SELECT count(*) FROM stops s WHERE s.arc_reference = c.reference_complete) AS stops_restants
--   FROM arc_commandes c WHERE c.remplacee_par IS NOT NULL ORDER BY 1;
