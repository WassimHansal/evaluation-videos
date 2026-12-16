# Évaluation de vidéos (Phase 1 + Phase 2 automatique)

Application web légère (HTML / CSS / JavaScript purs) permettant d'évaluer une collection de vidéos courtes en **2 étapes automatiques**, avec **code de reprise** (`XXXX-XXXX`), **double lecteur vidéo préchargé** (transitions instantanées) et **stockage complet dans Supabase** prêt pour l'analyse statistique.

> **Mention transparente sur l'utilisation de l'IA** : la conception, le développement du site (interface, logique hybride, schéma SQL Phase 1 / Phase 2 automatique) et sa publication sur GitHub Pages ont été réalisés avec l'assistance de l'intelligence artificielle.

## Accès en ligne (GitHub Pages)

- **Site publié** : https://wassimhansal.github.io/evaluation-videos/

## Déroulé en 2 phases (activation automatique)

1. **Phase 1 — Tri rapide (`0 / +1 / +2 / +4 Favori`)**
   - Barème : `0` (Je n'aime pas), `+1` (Neutre), `+2` (J'aime), `+4` (Mon Favori, plafonné à 40 côté SQL).
   - Tirage aléatoire sans doublon pour chaque participant.
2. **Phase 2 — Notation fine (`1 à 100`) sur le Top 10 % (automatique)**
   - Dès que **toutes les vidéos actives ont reçu au moins 8 votes** (soit au moins 8 participants complets), PostgreSQL sélectionne et fige **automatiquement** le **Top 10 %** (86 vidéos sur 854, classées par moyenne de points, puis favoris, puis total).
   - Le site bascule automatiquement les participants sur la **Phase 2** avec une **échelle de 1 à 100** (curseur, saisie directe, raccourcis `10 / 25 / 50 / 75 / 90 / 100` et touches `←`/`→` + `Entrée`).
   - *(Option admin dans le SQL Editor si besoin : `select public.activer_phase2(8, 0.10, true);` permet aussi de déclencher manuellement la Phase 2 sur les seules vidéos ayant déjà ≥ 8 votes.)*

## Base de données prête pour l'analyse (Supabase)

Toutes les données brutes et agrégées sont stockées dans PostgreSQL et exportables en **CSV** en 1 clic depuis Supabase (`Table Editor` ou `SQL Editor`) pour Python (`pandas`), R, Excel ou SPSS :

| Vue SQL | Contenu |
|---|---|
| `public.etat_etude` | État global (phase active, nb de participants complets, vidéos ≥ 8 votes, nb de vidéos en Phase 2) |
| `public.classement_phase1` | Classement Phase 1 (nb votes, moyenne, écart-type, détail `0/1/2/4`, éligibilité, sélection Phase 2) |
| `public.classement_phase2` | Classement Phase 2 sur le Top 10 % (moyenne `/100`, médiane, écart-type, min, max, rang) |
| `public.export_analyse_votes` | **Table plate « tidy data »** (1 ligne = 1 vote, Phase 1 + Phase 2 réunies) |
| `public.export_analyse_videos` | **Synthèse par vidéo** (1 ligne = 1 vidéo, colonnes Phase 1 + Phase 2 côte à côte) |
| `public.suivi_utilisateurs` | Progression de chaque participant (`code_reprise`, votes Phase 1, favoris, votes Phase 2, moyenne) |

## Mode hybride

- **Étude (Supabase)** : mode production multi-participants.
- **Dossier local** : lecture directe d'un dossier vidéo sur PC (`.mp4`, `.mov`, `.webm`) avec sauvegarde locale et exports CSV / Top 10 % / JSON.
- **Démo rapide** : boutons dédiés pour tester immédiatement la **Phase 1 (0–4 pts)** et la **Phase 2 (échelle 1–100)** sur 3 clips synthétiques (`9:16`, `4:3`, `20:9`).

## Raccourcis clavier

- **Phase 1** : `1` (0 pt), `2` (+1 pt), `3` (+2 pts), `4` (+4 Favori)
- **Phase 2** : `←` / `→` (±1), `Shift + ←` / `→` (±10), `Entrée` (valider la note)
- **Mes favoris** : `F` (ouvrir la visionneuse de ses propres vidéos favorites, avec possibilité de retirer un favori pour récupérer le crédit), `←` / `→` (naviguer entre favoris), `Échap` (revenir à l'évaluation)
- **Navigation & lecteur** : `Retour arrière` (`⌫`) ou `Z` (revenir à la vidéo précédente pour modifier le vote), `Espace` (pause), `M` (son), `R` (recharger)
