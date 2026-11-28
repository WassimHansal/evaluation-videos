# Évaluation de vidéos

Application web légère (HTML / CSS / JavaScript purs) permettant d'évaluer rapidement une grande collection de vidéos courtes (~750 à 850 clips) dans un ordre aléatoire, avec **code de reprise** (`XXXX-XXXX`), **quota de 20 favoris**, **double lecteur vidéo préchargé** (transitions instantanées) et **raccourcis clavier**.

> **Mention transparente sur l'utilisation de l'IA** : la conception, le développement du site (interface, logique hybride, script de préparation) et sa publication sur GitHub Pages ont été réalisés avec l'assistance de l'intelligence artificielle.

## Accès en ligne (GitHub Pages)

- **Site publié** : https://wassimhansal.github.io/evaluation-videos/

## Fonctionnement en mode hybride

Le site propose 3 modes directement accessibles depuis l'écran d'accueil :

1. **Étude (Supabase)** — Mode production connecté au projet Supabase (`supabase_schema.sql`).
   - Tirage aléatoire côté base de données sans jamais reproposer une vidéo déjà notée.
   - Barème : `0` (Je n'aime pas), `+1` (Neutre), `+2` (J'aime), `+4` (Mon Favori, plafonné à 20 côté SQL).
   - File d'envoi résiliente en cas de coupure réseau.
2. **Dossier local** — Mode 100 % autonome directement dans le navigateur.
   - Permet de sélectionner directement le dossier local `tri des vidéos_` (`.mp4`, `.mov`, `.webm`) sans rien envoyer sur Internet.
   - Sauvegarde locale de l'avancement dans `localStorage` + **export du classement complet (CSV / JSON)** et **export du Top 85 (CSV)**.
3. **Démo rapide** — 3 clips synthétiques intégrés (`demo/`) reproduisant les 3 formats réellement présents dans le jeu de vidéos (**9:16 portrait**, **4:3**, **20:9 panoramique**) pour tester immédiatement toute l'interface.

## Raccourcis clavier

- `1` : Je n'aime pas (0 pt)
- `2` : Neutre (+1 pt)
- `3` : J'aime (+2 pts)
- `4` : Mon Favori (+4 pts)
- `Espace` : Lecture / Pause
- `M` : Couper / réactiver le son
- `R` : Recharger la vidéo en cours

## Mise en route Supabase (étude multi-participants)

1. Dans **Supabase → SQL Editor → New query**, collez et exécutez l'intégralité de [`supabase_schema.sql`](./supabase_schema.sql).
2. Hébergez vos vidéos (Scaleway Object Storage ou Cloudflare R2).
   - *Astuce importante* : le dossier contient des fichiers `.mov` (H.264/AAC) en plus des `.mp4`. Utilisez [`scripts/prepare_et_generer_sql.ps1`](./scripts/prepare_et_generer_sql.ps1) avec `-RemuxMov` pour les remuxer sans perte en `.mp4` (`+faststart`) et générer automatiquement le fichier SQL d'insertion exact :
   ```powershell
   .\scripts\prepare_et_generer_sql.ps1 -BaseUrl "https://VOTRE-BUCKET.s3.fr-par.scw.cloud/videos" -RemuxMov
   ```
3. Exécutez le fichier `supabase_insert_videos.sql` généré dans le **SQL Editor** de Supabase.
4. Pour la **Phase 2 (Top 85)**, utilisez la vue SQL `public.classement_phase1`.
