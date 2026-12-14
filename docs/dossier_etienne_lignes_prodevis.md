# Lignes ProDevis dans `arc_commandes` : ce que Livrial attend du script

Dossier pour Étienne — 14/12/2026
Sujet : les lignes `arc_commandes` créées par l'application de suivi pour les commandes sans ARC (devis interne, négoce).

Livrial a été vérifié sur ces lignes (code et base de test, pas sur la base réelle). Tout fonctionne à condition que le script respecte les règles ci-dessous. Une seule évolution côté Livrial : l'adresse de livraison de la commande est maintenant lue (pull request 21, migration `supabase/migrations/20261214_adresse_livraison_prodevis.sql`).

## 1. Colonnes à remplir sur chaque ligne

| Colonne | Règle | Si elle manque |
|---|---|---|
| `reference_complete` | Clé unique de la ligne. Jamais modifiée après création. | — |
| `numero_document` | Obligatoire et propre à chaque commande (`A-C26…`, `P-C26…`, `C26…`). | Ligne ignorée partout, aucune livraison créée. Deux lignes avec le même numéro : la seconde n'aura jamais sa livraison. |
| `type_document` | `'ARC'` | Toute autre valeur : ligne ignorée. |
| `statut_suivi` | Une des valeurs du point 4. | Vide : la ligne n'apparaît sur aucun planning. |
| `date_livraison_prevue` ou `date_sortie_suivi` | Au moins une des deux. | La ligne n'apparaît pas sur le planning des sorties tant qu'elle n'a pas de livraison. |
| `societe`, `reference` | Nom du client, nom du chantier. | Affichage vide. |
| `mode_livraison` | `ATRIAL`, `TRANSPORTEUR` ou `ENLEVEMENT`. `mode_livraison_suivi` le corrige. | Traité comme `ATRIAL`. |
| `gamme` | `ALU`, `PVC`, ou `NULL` pour le négoce. | Voir point 6. |
| `adresse_facturation`, `code_postal`, `ville` | Adresse de repli. | Livraison créée avec « Adresse à compléter », signalée à l'ADV. |

## 2. Adresse de livraison

- **Colonnes lues** : `adresse_livraison` et `telephone_livraison`.
- **Format** : l'adresse complète dans `adresse_livraison`, code postal et ville inclus (exemple : `9 chemin du Chantier, 13100 AIX-EN-PROVENCE`). Livrial lit le code postal dans ce texte pour choisir la tournée. Sans code postal, la livraison naît sans tournée.
- **Ordre de priorité à la création de la livraison** : adresse saisie par l'ADV dans Livrial avant la livraison, sinon `adresse_livraison`, sinon facturation.
- **Modification dans le suivi** : écrire la nouvelle adresse dans la même colonne `adresse_livraison`. La livraison suit tant qu'elle est « à livrer ». En cours, livrée ou annulée : elle n'est pas touchée.
- **Réécriture à l'identique** : sans effet. Le script peut réécrire la ligne à chaque passage sans écraser une adresse corrigée par l'ADV dans Livrial.
- **À ne pas faire** : vider puis remplir la colonne à chaque passage. Livrial y verrait un changement et écraserait la correction de l'ADV.
- `livraison_societe` et `livraison_contact` ne sont pas lus par Livrial.

## 3. Ligne remplacée (`remplacee_par`)

Quand l'ARC arrive après la ligne ProDevis, sous une autre référence :

1. créer d'abord la nouvelle ligne ;
2. écrire ensuite `remplacee_par` sur l'ancienne (la `reference_complete` de la nouvelle).

Dans cet ordre, les livraisons de l'ancienne ligne basculent sur la nouvelle et l'ancienne disparaît de Livrial. Dans l'ordre inverse, rien n'est rattaché et le rattachement n'est pas rejoué.

Si les deux lignes n'ont pas le même `numero_document`, marquer l'ancienne avant que la nouvelle passe à `fini`. Sinon Livrial crée une seconde livraison (signalée ensuite comme doublon).

La livraison rattachée garde l'ancien numéro d'affaire. Pour le retour, rapprocher d'abord sur `arc_reference`, puis sur `numero_affaire`.

## 4. Statuts

Valeurs reconnues : `attente`, `attente_acompte`, `appro`, `planifie`, `fabrication`, `attente_solde`, `fini`, `livre`, `annule`. Toute autre valeur : ligne non affichée.

- Négoce : `appro` tant que toutes les lignes fournisseur ne sont pas reçues, puis `fini`.
- La livraison est créée au passage à `fini` (insertion directe en `fini` ou mise à jour).
- `livre` ferme les livraisons ouvertes de la ligne.

## 5. Retour Livrial vers le suivi

Mécanisme inchangé : vue `retour_suivi`, puis `retour_suivi_ack(ids)`. Les colonnes `arc_reference` et `numero_affaire` portent les nouvelles références telles quelles (avec ou sans préfixe `A-` / `P-`).

## 6. Lignes d'articles (`arc_articles`)

Livrial classe chaque désignation par son début. Avec une gamme `NULL` :

- une désignation qui commence par « Fenêtre », « Porte », « Coulissant », « Châssis »… est comptée comme menuiserie ALU fabriquée ;
- une désignation inconnue des règles n'est pas comptée.

**Demande** : envoyer à Laëtitia quelques exemples réels de désignations de négoce issues de ProDevis, pour ajuster les règles de classement.

## 7. Trois points à confirmer

1. L'adresse modifiée dans le suivi est bien écrite dans `adresse_livraison` (pas dans une colonne à part).
2. `adresse_livraison` contient bien le code postal et la ville.
3. `numero_document` est rempli et unique sur les 13 lignes déjà créées.

## 8. Requêtes de contrôle

```sql
-- Les lignes ProDevis et leur livraison
SELECT c.reference_complete, c.numero_document, c.gamme, c.statut_suivi,
       c.adresse_livraison, c.adresse_facturation,
       s.adresse AS adresse_livraison_livrial, s.statut, s.tournee
  FROM arc_commandes c
  LEFT JOIN stops s ON s.arc_reference = c.reference_complete
 WHERE c.fichier_source ILIKE 'ProDevis%'
 ORDER BY 1;

-- Numéros manquants ou en double parmi les commandes suivies (doit être vide).
-- Les devis, proformas et documents sans statut sont ignorés par Livrial : on ne les compte pas.
SELECT numero_document, count(*)
  FROM arc_commandes
 WHERE remplacee_par IS NULL
   AND (type_document = 'ARC' OR type_document IS NULL)
   AND statut_suivi IS NOT NULL
 GROUP BY 1
HAVING count(*) > 1 OR numero_document IS NULL OR numero_document = '';

-- Lignes remplacées qui gardent une livraison (doit être vide)
SELECT c.reference_complete, c.remplacee_par
  FROM arc_commandes c
  JOIN stops s ON s.arc_reference = c.reference_complete
 WHERE c.remplacee_par IS NOT NULL;
```

## 9. Constat du 14/12/2026 sur la base réelle

Contrôle lancé par Laëtitia. Aucune ligne ProDevis n'est concernée et rien ne bloque Livrial : dans chaque paire ci-dessous, une seule ligne est suivie (`livre`), l'autre n'a pas de statut.

| Numéro | Lignes | À faire |
|---|---|---|
| `P-IN260404` | `CARO` (livrée) et `PERRIN` (fichier `DEMO_ARC_260404.pdf`) | Supprimer la ligne de démonstration. |
| `P-IN260408` | `HINTENOCH` (livrée) et `PLATANES` (fichier `DEMO_ARC_260408.pdf`) | Supprimer la ligne de démonstration. |
| `P-IN260494` | `BOUDAREL` (livrée, RENOV DISTRI) et `VOISIN` (sans statut, ALU PASSION) | Deux clients différents sous le même numéro, le même jour : vérifier le numéro de l'ARC VOISIN. |
| `P-IN260233` | `PERSO` (livrée) et `URGENT` (sans statut), client HOSSEIN | Vérifier si `URGENT` est une vraie commande à suivre. |
| `P-IN260820` | `BRUN NEW` (ARC livré) et `BRUNI NEW` (devis) | Rien : devis et son ARC. |

Attention : si `VOISIN` ou `URGENT` passe un jour à `fini`, Livrial ne créera pas sa livraison, car une livraison existe déjà sous le même numéro.

Six lignes sans numéro ni statut (proformas, fichier de fabrication, deux « COMMANDE : A-IN260686 / A-IN261671 SOLLIES PONT… ») sont ignorées par Livrial. Les deux « COMMANDE : … » ressemblent à des ARC dont le numéro n'a pas été lu : à vérifier.
