/* =====================================================================
   app.js – Logique complète (Phase 1 + Phase 2 automatique 1–100)
   Mode hybride : Supabase + Dossier local + Démo
   ---------------------------------------------------------------------
   Sommaire :
     1. CONFIGURATION            (clés publiques Supabase & paramètres)
     2. ÉTAT DE L'APPLICATION    (variables partagées)
     3. OUTILS                   (helpers UI, échelle 1–100, stockage local)
     4. COMMUNICATION SUPABASE   (appels aux 5 fonctions SQL RPC)
     5. MOTEUR LOCAL & DÉMO      (dossier PC / démo Phase 1 & 2 + exports)
     6. LECTEUR VIDÉO            (double lecteur préchargé + timeline + pause)
     7. FILE D'ATTENTE DES VIDÉOS
     8. VOTES PHASE 1 & PHASE 2  (envoi fiable avec nouvelles tentatives)
     9. ÉCRANS ET SESSION        (accueil, reprise, transition Phase 2, fin)
    10. DÉMARRAGE
   ===================================================================== */

"use strict";

/* ---------------------------------------------------------------------
   1. CONFIGURATION
   Clé PUBLIQUE Supabase ("publishable" / "anon") : conçue pour être
   exposée côté navigateur. Les tables restent verrouillées par RLS et
   seules les 5 fonctions SQL publiques sont accessibles.
   --------------------------------------------------------------------- */
const SUPABASE_URL = "https://memrayhvcmezjioxptot.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_PqZ-zwWfGEFODOEyd6EfTg_u3Z9HTvh";

const TAILLE_FILE = 3;
const QUOTA_FAVORIS_INIT = 40;
const NOTE_P2_DEFAUT = 50;

const CLE_STOCKAGE_CODE = "evaluation_videos_code";
const CLE_STOCKAGE_LOCAL = "evaluation_videos_session_locale_v1";

// Clips de démonstration intégrés (mêmes formats que le dossier réel : 9:16, 4:3, 20:9)
const CLIPS_DEMO = [
  { id: 1, nom: "demo_01_portrait.mp4 (9:16)", url: "demo/demo_01_portrait.mp4" },
  { id: 2, nom: "demo_02_4x3.mp4 (4:3)",       url: "demo/demo_02_4x3.mp4" },
  { id: 3, nom: "demo_03_wide.mp4 (20:9)",     url: "demo/demo_03_wide.mp4" }
];

/* ---------------------------------------------------------------------
   2. ÉTAT DE L'APPLICATION
   --------------------------------------------------------------------- */
const etat = {
  mode: "supabase",     // "supabase" | "local" | "demo"
  phase: 1,             // 1 (0/1/2/4 pts) | 2 (échelle 1 à 100 sur Top 10 %)
  phase2Active: false,  // true dès que le seuil automatique (>= 8 votes/vidéo) est atteint
  code: "",
  favoris: QUOTA_FAVORIS_INIT,
  total: 0,
  restantes: 0,
  totalPhase1: 0,
  totalPhase2: 0,
  minParticipantsP2: 8,
  participantsComplets: 0,
  videosPretesP2: 0,
  noteP2Courante: NOTE_P2_DEFAUT,
  sonCoupe: false,
  enPause: false,
  stats: { 0: 0, 1: 0, 2: 0, 4: 0 },
  notesP2Session: []
};

const MAX_HISTORIQUE = 50;
const MAX_SAUTS_AUTO = 5;

let file = [];                  // [{id, url, nom, fileObj?, _ancienVote?}, ...]
let historique = [];            // [{video, valeur, phase}, ...] pour revenir en arrière
let videosIgnorees = new Set(); // vidéos illisibles/404 écartées pour cette session (sans vote)
let erreursConsecutives = 0;
let serveurEpuise = false;
let promesseRemplissage = null;
let votesEnAttente = [];        // [{ phase, video_id, valeur, deltaFavori, tentatives }]
let promesseEnvoi = null;
let verrouVote = false;
let lecteurPret = false;
let actif = 0;
let timerToast = null;
let derniereSession = null;

// État dédié aux modes Local & Démo
let fichiersLocaux = [];
let reserveLocale = [];
let votesLocaux = {};           // { [cleVideo]: { nom, valeur, phase, date } }
const urlsObjetActives = new Map();

// État dédié à l'écran "Mes favoris"
let listeFavoris = [];          // [{id, url, nom, fileObj?, voteLe?}, ...]
let indexFavori = 0;
let ecranAvantFavoris = "vote"; // "vote" | "fin"
let statutFinSauve = "";
let etaitEnPauseAvantFav = false;
let favEnPause = false;
let favModifEnCours = false;
let favBlobUrl = null;

/* ---------------------------------------------------------------------
   3. OUTILS
   --------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);

const slots = [$("video-a"), $("video-b")];
const videoFav = $("video-fav");
const btnFavori = $("btn-favori");

const attendre = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function montrerEcran(nom) {
  for (const id of ["accueil", "code", "vote", "favoris", "fin"]) {
    $("ecran-" + id).hidden = (id !== nom);
  }
}

function toast(message, duree = 3800) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(timerToast);
  timerToast = setTimeout(() => { el.hidden = true; }, duree);
}

function statutEnvoi(message) {
  const el = $("statut-envoi");
  el.textContent = message || "";
  el.hidden = !message;
}

function normaliserCode(saisie) {
  let c = String(saisie || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length === 8) c = c.slice(0, 4) + "-" + c.slice(4);
  return c;
}

function formaterTemps(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function bornerNoteP2(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return NOTE_P2_DEFAUT;
  return Math.max(1, Math.min(100, n));
}

function libelleVotePhase1(pts) {
  const labels = {
    0: "Je n'aime pas (0 pt)",
    1: "Neutre (+1 pt)",
    2: "J'aime (+2 pts)",
    4: "★ Mon Favori (+4 pts)"
  };
  return labels[pts] || String(pts);
}

function sauverCode(code) {
  try { localStorage.setItem(CLE_STOCKAGE_CODE, code); } catch (e) { /* ignoré */ }
}
function lireCodeSauve() {
  try { return localStorage.getItem(CLE_STOCKAGE_CODE) || ""; } catch (e) { return ""; }
}

function melangerTableau(arr) {
  const copie = arr.slice();
  for (let i = copie.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copie[i], copie[j]] = [copie[j], copie[i]];
  }
  return copie;
}

function genererCodeLocal(prefixe) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let fin = "";
  for (let i = 0; i < 4; i++) {
    fin += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return prefixe + "-" + fin;
}

function nbFavorisUtilises() {
  if (etat.mode !== "supabase") {
    return compterFavorisUtilises(votesLocaux);
  }
  const enEditionFavori = (etat.phase === 1 && file[0] && file[0]._ancienVote === 4) ? 1 : 0;
  return Math.max(0, Math.min(QUOTA_FAVORIS_INIT, QUOTA_FAVORIS_INIT - etat.favoris + enEditionFavori));
}

function majInterfacePhase() {
  const estP2 = etat.phase === 2;
  $("votes-phase1").hidden = estP2;
  $("votes-phase2").hidden = !estP2;

  const badge = $("badge-phase-vote");
  badge.textContent = estP2 ? "Phase 2 · Top 10 %" : "Phase 1";
  badge.classList.toggle("phase-2", estP2);

  $("legende-clavier").innerHTML = estP2
    ? "Raccourcis : <kbd>←</kbd>/<kbd>→</kbd> ajuster · <kbd>Shift</kbd>+<kbd>←</kbd>/<kbd>→</kbd> ±10 · <kbd>Entrée</kbd> valider · <kbd>⌫</kbd>/<kbd>Z</kbd> précédente · <kbd>F</kbd> favoris · <kbd>Espace</kbd> pause"
    : "Raccourcis : <kbd>1</kbd>–<kbd>4</kbd> voter · <kbd>⌫</kbd>/<kbd>Z</kbd> précédente · <kbd>F</kbd> favoris · <kbd>Espace</kbd> pause · <kbd>M</kbd> son · <kbd>R</kbd> recharger";
}

function majBoutonRetour() {
  const peutRevenir = historique.length > 0 && historique[historique.length - 1].phase === etat.phase;
  $("btn-retour").disabled = !peutRevenir;
}

function majIndicateurEdition() {
  const courante = file[0];
  const enEdition = Boolean(courante && typeof courante._ancienVote === "number");
  const banniere = $("banniere-edition");

  for (const btn of document.querySelectorAll(".btn-vote")) {
    btn.classList.toggle("vote-precedent", enEdition && etat.phase === 1 && Number(btn.dataset.points) === courante._ancienVote);
  }

  if (!enEdition) {
    banniere.hidden = true;
    return;
  }

  $("banniere-edition-texte").textContent = etat.phase === 2
    ? "Modification de la note précédente (" + courante._ancienVote + " / 100) — ajustez puis validez"
    : "Modification du vote précédent (« " + libelleVotePhase1(courante._ancienVote) + " ») — choisissez un nouveau vote";
  banniere.hidden = false;
}

function majNoteP2(val) {
  const note = bornerNoteP2(val);
  etat.noteP2Courante = note;

  $("note-p2-slider").value = String(note);
  if (document.activeElement !== $("note-p2-input")) {
    $("note-p2-input").value = String(note);
  }
  $("valider-p2-valeur").textContent = note + " / 100";

  const bloc = $("p2-score-bloc");
  bloc.classList.remove("score-bas", "score-moyen", "score-bon", "score-top");
  if (note < 35) bloc.classList.add("score-bas");
  else if (note < 65) bloc.classList.add("score-moyen");
  else if (note < 85) bloc.classList.add("score-bon");
  else bloc.classList.add("score-top");

  for (const btn of document.querySelectorAll(".btn-preset")) {
    btn.classList.toggle("actif", Number(btn.dataset.note) === note);
  }
}

function majCompteurs() {
  const faites = Math.max(0, etat.total - etat.restantes);
  const pct = etat.total ? Math.round((faites / etat.total) * 100) : 0;

  $("progression-texte").textContent = faites + " / " + etat.total + " évaluées";
  $("progression-pourcent").textContent = pct + " %";
  $("progression-barre").style.width = (etat.total ? (faites / etat.total) * 100 : 0) + "%";
  $("progression-aria").setAttribute("aria-valuenow", String(pct));

  const epuise = etat.favoris <= 0;
  btnFavori.disabled = epuise;
  btnFavori.classList.toggle("epuise", epuise);
  $("favoris-texte").innerHTML = epuise
    ? "Plus de favori disponible"
    : "+4 pts · " + etat.favoris + " restant" + (etat.favoris > 1 ? "s" : "") + " · <kbd>4</kbd>";

  $("nb-favoris-badge").textContent = String(nbFavorisUtilises());
}

function majBoutonSon() {
  $("icone-son-on").hidden = etat.sonCoupe;
  $("icone-son-off").hidden = !etat.sonCoupe;
  $("btn-son").setAttribute("aria-pressed", String(etat.sonCoupe));

  $("icone-fav-son-on").hidden = etat.sonCoupe;
  $("icone-fav-son-off").hidden = !etat.sonCoupe;
  $("btn-fav-son").setAttribute("aria-pressed", String(etat.sonCoupe));
}

function majBoutonPause() {
  $("icone-pause").hidden = etat.enPause;
  $("icone-play").hidden = !etat.enPause;
  $("indicateur-pause").hidden = !etat.enPause;
}

function majBoutonPauseFavori() {
  $("icone-fav-pause").hidden = favEnPause;
  $("icone-fav-play").hidden = !favEnPause;
  $("fav-indicateur-pause").hidden = !favEnPause;
}

function animerBoutonVote(points) {
  const btn = document.querySelector('.btn-vote[data-points="' + points + '"]');
  if (!btn || btn.disabled) return;
  btn.classList.add("is-pressed");
  setTimeout(() => btn.classList.remove("is-pressed"), 150);
}

/* ---------------------------------------------------------------------
   4. COMMUNICATION AVEC SUPABASE
   --------------------------------------------------------------------- */
const configOk = Boolean(
  window.supabase &&
  SUPABASE_URL && !SUPABASE_URL.includes("VOTRE-PROJET") &&
  SUPABASE_ANON_KEY && !SUPABASE_ANON_KEY.includes("VOTRE_CLE")
);

const db = configOk
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    })
  : null;

async function rpc(nom, params) {
  if (!db) throw new Error("SUPABASE_NON_CONFIGURE");
  const { data, error } = await db.rpc(nom, params);
  if (error) throw error;
  return data;
}

const messageErreur = (e) => String((e && e.message) || e || "");

/* ---------------------------------------------------------------------
   5. MOTEUR LOCAL & DÉMO (persistance navigateur + exports CSV/JSON)
   --------------------------------------------------------------------- */
function lireSessionLocaleStockee() {
  try {
    const brut = localStorage.getItem(CLE_STOCKAGE_LOCAL);
    if (!brut) return null;
    const obj = JSON.parse(brut);
    if (obj && typeof obj === "object" && obj.votes) return obj;
  } catch (e) { /* ignoré */ }
  return null;
}

function sauverSessionLocaleStockee() {
  if (etat.mode !== "local") return;
  try {
    localStorage.setItem(CLE_STOCKAGE_LOCAL, JSON.stringify({
      code: etat.code,
      votes: votesLocaux,
      maj: new Date().toISOString()
    }));
  } catch (e) { /* ignoré */ }
}

function valeurVoteLocal(v) {
  return typeof v.valeur === "number" ? v.valeur : Number(v.points || 0);
}

function compterFavorisUtilises(votesMap) {
  return Object.values(votesMap).filter((v) => (v.phase || 1) === 1 && valeurVoteLocal(v) === 4).length;
}

function calculerStatsDepuisVotes(votesMap) {
  const s = { 0: 0, 1: 0, 2: 0, 4: 0 };
  for (const v of Object.values(votesMap)) {
    const val = valeurVoteLocal(v);
    if ((v.phase || 1) === 1 && val in s) s[val]++;
  }
  return s;
}

function gererSelectionFichiersLocaux(fileList) {
  const extensionsValides = /\.(mp4|mov|webm|m4v)$/i;
  const valides = Array.from(fileList || []).filter((f) =>
    extensionsValides.test(f.name) || (f.type && f.type.startsWith("video/"))
  );

  if (valides.length === 0) {
    erreurAccueil("Aucune vidéo (.mp4, .mov, .webm) trouvée dans cette sélection.");
    return;
  }

  erreurAccueil("");
  valides.sort((a, b) => a.name.localeCompare(b.name, "fr", { numeric: true }));
  fichiersLocaux = valides;

  const nbMp4 = valides.filter((f) => /\.mp4$/i.test(f.name)).length;
  const nbMov = valides.filter((f) => /\.mov$/i.test(f.name)).length;
  const poidsMo = Math.round(valides.reduce((acc, f) => acc + (f.size || 0), 0) / 1048576);

  const sauvegardee = lireSessionLocaleStockee();
  const dejaVotes = sauvegardee
    ? valides.filter((f) => Boolean(sauvegardee.votes[f.name])).length
    : 0;

  $("local-nb-videos").textContent = valides.length + " vidéo" + (valides.length > 1 ? "s" : "") + " détectée" + (valides.length > 1 ? "s" : "");
  const morceaux = [nbMp4 + " MP4"];
  if (nbMov > 0) morceaux.push(nbMov + " MOV");
  morceaux.push("~" + poidsMo + " Mo");
  if (dejaVotes > 0) morceaux.push(dejaVotes + " déjà évaluée" + (dejaVotes > 1 ? "s" : ""));
  $("local-detail-videos").textContent = morceaux.join(" · ");

  $("btn-lancer-local").textContent = dejaVotes > 0 && dejaVotes < valides.length
    ? "Reprendre l'évaluation locale (" + dejaVotes + " / " + valides.length + ")"
    : "Lancer l'évaluation locale";

  $("btn-export-local-partiel").hidden = dejaVotes === 0;
  $("btn-reinitialiser-local").hidden = dejaVotes === 0;
  $("resume-local").hidden = false;

  if (nbMov > 0 && /firefox/i.test(navigator.userAgent)) {
    toast("Astuce : Firefox lit parfois mal les fichiers .mov ; Chrome/Edge ou un remux MP4 est conseillé.", 6500);
  }
}

function demarrerModeLocal() {
  if (fichiersLocaux.length === 0) {
    erreurAccueil("Sélectionnez d'abord un dossier contenant vos vidéos.");
    return;
  }
  etat.mode = "local";
  const sauvegardee = lireSessionLocaleStockee();
  votesLocaux = sauvegardee && sauvegardee.votes ? { ...sauvegardee.votes } : {};
  const codeLocal = (sauvegardee && sauvegardee.code) || genererCodeLocal("LOCL");

  const nonNotes = fichiersLocaux
    .filter((f) => !votesLocaux[f.name])
    .map((f, idx) => ({ id: f.name, nom: f.name, fileObj: f, index: idx }));

  reserveLocale = melangerTableau(nonNotes);
  const favUtilises = compterFavorisUtilises(votesLocaux);

  etat.stats = calculerStatsDepuisVotes(votesLocaux);
  etat.notesP2Session = [];
  sauverSessionLocaleStockee();

  demarrer({
    code_reprise: codeLocal,
    phase_active: 1,
    phase2_active: false,
    favoris_restants: Math.max(0, QUOTA_FAVORIS_INIT - favUtilises),
    total_videos: fichiersLocaux.length,
    restantes: reserveLocale.length
  });
}

function demarrerModeDemo(phase = 1) {
  etat.mode = "demo";
  votesLocaux = {};
  reserveLocale = melangerTableau(CLIPS_DEMO.map((c) => ({ ...c })));
  etat.stats = { 0: 0, 1: 0, 2: 0, 4: 0 };
  etat.notesP2Session = [];

  demarrer({
    code_reprise: genererCodeLocal(phase === 2 ? "DMP2" : "DEMO"),
    phase_active: phase,
    phase2_active: phase === 2,
    favoris_restants: QUOTA_FAVORIS_INIT,
    total_videos: CLIPS_DEMO.length,
    restantes: CLIPS_DEMO.length
  });
}

function obtenirClassementLocal() {
  return Object.entries(votesLocaux)
    .map(([cle, v]) => {
      const val = valeurVoteLocal(v);
      const phase = v.phase || 1;
      return {
        nom: v.nom || cle,
        phase: phase,
        valeur: val,
        favori: phase === 1 && val === 4 ? "Oui" : "Non",
        date: v.date || ""
      };
    })
    .sort((a, b) => b.valeur - a.valeur || a.nom.localeCompare(b.nom, "fr", { numeric: true }));
}

function telechargerFichier(nom, contenu, mime) {
  const blob = new Blob([contenu], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = nom;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exporterCSV(pourcentTop = 0) {
  const lignes = obtenirClassementLocal();
  const limite = pourcentTop > 0 ? Math.max(1, Math.ceil(lignes.length * pourcentTop)) : 0;
  const subset = limite > 0 ? lignes.slice(0, limite) : lignes;
  const estP2 = subset.length > 0 && subset[0].phase === 2;
  const entete = estP2 ? "rang;fichier;phase;note_sur_100;date" : "rang;fichier;phase;points;favori;date";
  const corps = subset.map((item, i) => {
    const nomEchappe = '"' + String(item.nom).replace(/"/g, '""') + '"';
    return estP2
      ? [i + 1, nomEchappe, item.phase, item.valeur, item.date].join(";")
      : [i + 1, nomEchappe, item.phase, item.valeur, item.favori, item.date].join(";");
  });
  const csv = "\uFEFF" + [entete, ...corps].join("\n");
  const nomFichier = limite > 0
    ? "top_10_pourcent_videos_" + etat.code + ".csv"
    : "classement_videos_" + etat.code + ".csv";
  telechargerFichier(nomFichier, csv, "text/csv;charset=utf-8");
  toast("Export CSV téléchargé (" + subset.length + " lignes).");
}

function exporterJSON() {
  const payload = {
    code_session: etat.code,
    mode: etat.mode,
    phase: etat.phase,
    date_export: new Date().toISOString(),
    total_votes: Object.keys(votesLocaux).length,
    classement: obtenirClassementLocal()
  };
  telechargerFichier(
    "classement_videos_" + etat.code + ".json",
    JSON.stringify(payload, null, 2),
    "application/json;charset=utf-8"
  );
  toast("Export JSON téléchargé.");
}

/* ---------------------------------------------------------------------
   6. LECTEUR VIDÉO : DEUX balises <video> qui se relaient (double-buffer)
   --------------------------------------------------------------------- */
function libererUrlObjet(slot) {
  const existante = urlsObjetActives.get(slot);
  if (existante) {
    URL.revokeObjectURL(existante);
    urlsObjetActives.delete(slot);
  }
}

function charger(slot, video) {
  libererUrlObjet(slot);
  slot.dataset.id = String(video.id);
  slot.dataset.nom = video.nom || "";
  delete slot.dataset.erreur;
  delete slot.dataset.retente;
  slot.preload = "auto";

  if (video.fileObj) {
    const blobUrl = URL.createObjectURL(video.fileObj);
    urlsObjetActives.set(slot, blobUrl);
    slot.src = blobUrl;
  } else {
    slot.src = video.url;
  }
  slot.load();
}

function jouer(slot) {
  etat.enPause = false;
  majBoutonPause();
  slot.muted = etat.sonCoupe;
  const promesse = slot.play();
  if (promesse && promesse.catch) {
    promesse.catch((err) => {
      if (err && err.name === "NotAllowedError" && !slot.muted) {
        slot.muted = true;
        etat.sonCoupe = true;
        majBoutonSon();
        toast("Le navigateur a coupé le son automatiquement. Touchez l'icône son pour le réactiver.");
        slot.play().catch(() => {});
      }
    });
  }
}

function basculerPause() {
  if ($("ecran-vote").hidden || !lecteurPret) return;
  const s = slots[actif];
  if (!s.dataset.id) return;
  if (s.paused) {
    etat.enPause = false;
    s.play().catch(() => {});
  } else {
    etat.enPause = true;
    s.pause();
  }
  majBoutonPause();
}

function majBarreTempsVideo() {
  const s = slots[actif];
  if (!s || !s.dataset.id) return;
  const d = s.duration;
  const t = s.currentTime;
  const pct = Number.isFinite(d) && d > 0 ? Math.min(100, (t / d) * 100) : 0;
  $("barre-video-progres").style.width = pct + "%";
  $("video-temps").textContent = formaterTemps(t) + " / " + formaterTemps(d);
}

function majBadgeFormatVideo(slot) {
  if (slot !== slots[actif]) return;
  const badge = $("video-info-format");
  const w = slot.videoWidth;
  const h = slot.videoHeight;
  if (!w || !h) {
    badge.hidden = true;
    return;
  }
  const ratio = w / h;
  let etiquette = "16:9";
  if (ratio < 0.8) etiquette = "9:16";
  else if (ratio < 1.15) etiquette = "1:1";
  else if (ratio < 1.5) etiquette = "4:3";
  else if (ratio > 2.0) etiquette = "20:9";

  const nom = slot.dataset.nom;
  badge.textContent = nom && etat.mode !== "supabase" ? nom : etiquette;
  badge.hidden = false;
}

function synchroniserPrechargement() {
  if (!lecteurPret) return;
  const cache = slots[1 - actif];
  const suivante = file[1];
  if (suivante) {
    if (cache.dataset.id !== String(suivante.id)) charger(cache, suivante);
  } else if (cache.dataset.id) {
    cache.pause();
    libererUrlObjet(cache);
    cache.removeAttribute("src");
    delete cache.dataset.id;
    delete cache.dataset.nom;
    cache.load();
  }
}

function nomVideo(videoOuSlot) {
  if (!videoOuSlot) return "";
  const brut = videoOuSlot.nom || (videoOuSlot.dataset && videoOuSlot.dataset.nom) || videoOuSlot.url || videoOuSlot.src || "";
  if (!brut) return "";
  try {
    const clean = brut.split("?")[0];
    return clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  } catch (e) {
    return brut;
  }
}

function cacherErreurVideo() {
  $("erreur-video").hidden = true;
}

function afficherErreurVideo(message) {
  slots[actif].pause();
  $("chargement").hidden = true;
  $("erreur-video-texte").textContent = message;
  $("erreur-video").hidden = false;
}

function initialiserLecteur() {
  cacherErreurVideo();
  actif = 0;
  for (const s of slots) {
    s.pause();
    libererUrlObjet(s);
    s.removeAttribute("src");
    delete s.dataset.id;
    delete s.dataset.nom;
    delete s.dataset.erreur;
    delete s.dataset.retente;
    s.classList.remove("visible");
  }
  charger(slots[0], file[0]);
  slots[0].classList.add("visible");
  $("barre-video-progres").style.width = "0%";
  $("video-temps").textContent = "0:00 / 0:00";
  $("video-info-format").hidden = true;
  if (etat.phase === 2) {
    const noteInit = typeof file[0]._ancienVote === "number" ? file[0]._ancienVote : NOTE_P2_DEFAUT;
    $("note-p2-input").value = String(noteInit);
    majNoteP2(noteInit);
  }
  majIndicateurEdition();
  majBoutonRetour();
  jouer(slots[0]);
  lecteurPret = true;
  synchroniserPrechargement();
}

function passerALaSuivante() {
  cacherErreurVideo();
  const ancien = slots[actif];
  actif = 1 - actif;
  const nouveau = slots[actif];

  if (nouveau.dataset.id !== String(file[0].id) || nouveau.dataset.erreur === "1") {
    charger(nouveau, file[0]);
  }

  ancien.classList.remove("visible");
  ancien.pause();
  nouveau.classList.add("visible");
  try { nouveau.currentTime = 0; } catch (e) { /* pas encore chargé */ }
  $("barre-video-progres").style.width = "0%";
  if (etat.phase === 2) {
    const noteInit = typeof file[0]._ancienVote === "number" ? file[0]._ancienVote : NOTE_P2_DEFAUT;
    $("note-p2-input").value = String(noteInit);
    majNoteP2(noteInit);
  }
  majIndicateurEdition();
  majBoutonRetour();
  majBadgeFormatVideo(nouveau);
  majBarreTempsVideo();
  jouer(nouveau);

  synchroniserPrechargement();
}

/** Écarte la vidéo illisible courante SANS enregistrer de vote et passe à la suivante. */
async function ignorerVideoCourante(automatique = false) {
  if (file.length === 0 || $("ecran-vote").hidden) return;

  cacherErreurVideo();
  const video = file.shift();
  const nom = nomVideo(video);

  // Si on était en train de rééditer une vidéo, on annule proprement l'édition locale
  if (typeof video._ancienVote === "number") {
    const ancien = video._ancienVote;
    delete video._ancienVote;
    etat.restantes = Math.max(0, etat.restantes - 1);
    if (etat.phase === 1 && ancien === 4) etat.favoris = Math.max(0, etat.favoris - 1);
    majCompteurs();
  } else {
    videosIgnorees.add(video.id);
  }

  if (automatique) {
    toast("Vidéo illisible (" + (nom || "#" + video.id) + ") ignorée — passage à la suivante.", 4200);
  } else {
    erreursConsecutives = 0;
  }

  if (file.length === 0 && !serveurEpuise) {
    $("chargement").hidden = false;
    slots[actif].pause();
    await remplirFile();
    $("chargement").hidden = true;
  }

  if (file.length === 0) {
    afficherErreurVideo(
      "Aucune autre vidéo lisible n'est disponible pour le moment (les vidéos restantes sont peut-être dans un format non pris en charge par ce navigateur)."
    );
    return;
  }

  passerALaSuivante();
  remplirFile();
}

/** Gère une erreur de lecture / codec sans jamais bloquer l'utilisateur sur un écran noir. */
function gererErreurLecture(slot, raison) {
  if (slot !== slots[actif] || !slot.dataset.id || $("ecran-vote").hidden) return;

  // Une tentative silencieuse si l'erreur peut venir d'un micro-timeout réseau
  if (raison === "erreur" && slot.dataset.retente !== "1") {
    slot.dataset.retente = "1";
    slot.load();
    jouer(slot);
    return;
  }

  slot.dataset.erreur = "1";
  erreursConsecutives++;
  const nom = nomVideo(slot) || nomVideo(file[0]);
  const estMov = /\.mov$/i.test(nom || slot.src);

  const peutSauterAuto = erreursConsecutives <= MAX_SAUTS_AUTO && (file.length > 1 || !serveurEpuise);
  if (peutSauterAuto) {
    ignorerVideoCourante(true);
    return;
  }

  const detail = raison === "sans-image"
    ? "Cette vidéo (" + nom + ") n'a pas d'image affichable (codec HEVC/H.265 non supporté par ce navigateur)."
    : estMov
      ? "Impossible de lire " + nom + " (fichier .mov ou manquant sur le serveur, ou format non supporté par ce navigateur)."
      : "Impossible de charger " + (nom || "cette vidéo") + ". Vérifiez votre connexion ou passez à la suivante.";

  afficherErreurVideo(detail);
}

/* ---------------------------------------------------------------------
   7. FILE D'ATTENTE DES VIDÉOS
   --------------------------------------------------------------------- */
function remplirFile() {
  if (etat.mode !== "supabase") {
    while (file.length < TAILLE_FILE && reserveLocale.length > 0) {
      const suivante = reserveLocale.shift();
      if (!videosIgnorees.has(suivante.id)) file.push(suivante);
    }
    if (reserveLocale.length === 0) serveurEpuise = true;
    synchroniserPrechargement();
    return Promise.resolve();
  }

  if (!promesseRemplissage) {
    promesseRemplissage = (async () => {
      try {
        while (file.length < TAILLE_FILE && !serveurEpuise) {
          const demande = TAILLE_FILE - file.length;
          const exclure = file.map((v) => v.id)
            .concat(votesEnAttente.filter((v) => v.phase === etat.phase).map((v) => v.video_id))
            .concat(Array.from(videosIgnorees).filter((id) => typeof id === "number"));

          const lignes = await rpc("tirer_videos", {
            p_code: etat.code,
            p_nb: demande,
            p_exclure: exclure
          });

          const recues = (lignes || []).map((l) => ({ id: Number(l.id_video), url: l.url_video }));
          for (const v of recues) {
            if (!file.some((x) => x.id === v.id) && !videosIgnorees.has(v.id)) file.push(v);
          }
          if (recues.length < demande) serveurEpuise = true;

          synchroniserPrechargement();
        }
      } catch (e) {
        if (messageErreur(e).includes("SESSION_INVALIDE")) {
          sessionInvalide();
        } else {
          statutEnvoi("⚠️ Connexion instable : nouvelle tentative au prochain vote.");
          setTimeout(() => { if (votesEnAttente.length === 0) statutEnvoi(""); }, 4000);
        }
      } finally {
        promesseRemplissage = null;
      }
    })();
  }
  return promesseRemplissage;
}

function sessionInvalide() {
  try { localStorage.removeItem(CLE_STOCKAGE_CODE); } catch (e) { /* ignoré */ }
  toast("Session introuvable. Merci de saisir à nouveau votre code.", 7000);
  setTimeout(() => location.reload(), 2500);
}

/* ---------------------------------------------------------------------
   8. VOTES (Phase 1 : 0/1/2/4 pts ; Phase 2 : note de 1 à 100)
   --------------------------------------------------------------------- */
async function soumettreEvaluation(valeur) {
  if (verrouVote || file.length === 0 || $("ecran-vote").hidden) return;

  const estP2 = etat.phase === 2;
  if (!estP2 && valeur === 4 && etat.favoris <= 0) return;

  const valPropre = estP2 ? bornerNoteP2(valeur) : Number(valeur);

  verrouVote = true;
  setTimeout(() => { verrouVote = false; }, 260);
  if (!estP2) animerBoutonVote(valPropre);

  const video = file.shift();
  const ancienVote = typeof video._ancienVote === "number" ? video._ancienVote : undefined;
  delete video._ancienVote;

  // Calcul du delta de favoris pour la synchronisation fiable avec le serveur
  let deltaFavori = 0;
  if (!estP2) {
    if (ancienVote === undefined) {
      deltaFavori = valPropre === 4 ? -1 : 0;
    } else if (ancienVote !== 4 && valPropre === 4) {
      deltaFavori = -1;
    } else if (ancienVote === 4 && valPropre !== 4) {
      deltaFavori = 1;
    }
  }

  if (!estP2 && valPropre === 4) etat.favoris = Math.max(0, etat.favoris - 1);
  etat.restantes = Math.max(0, etat.restantes - 1);

  if (estP2) {
    etat.notesP2Session.push(valPropre);
  } else if (valPropre in etat.stats) {
    etat.stats[valPropre]++;
  }

  // Enregistre dans l'historique de session pour permettre de revenir en arrière
  historique.push({ video: video, valeur: valPropre, phase: etat.phase });
  if (historique.length > MAX_HISTORIQUE) historique.shift();

  if (etat.mode === "supabase") {
    votesEnAttente.push({
      phase: etat.phase,
      video_id: video.id,
      valeur: valPropre,
      deltaFavori: deltaFavori,
      tentatives: 0
    });
    traiterVotes();
  } else {
    votesLocaux[video.id] = {
      nom: video.nom || String(video.id),
      phase: etat.phase,
      valeur: valPropre,
      date: new Date().toISOString()
    };
    sauverSessionLocaleStockee();
  }

  majCompteurs();
  majBoutonRetour();

  if (ancienVote !== undefined && ancienVote !== valPropre) {
    toast(
      estP2
        ? "Note modifiée : " + valPropre + " / 100"
        : "Vote modifié : " + libelleVotePhase1(valPropre),
      2600
    );
  }

  if (file.length === 0 && serveurEpuise) {
    await finaliserEtape();
    return;
  }

  if (file.length === 0) {
    $("chargement").hidden = false;
    slots[actif].pause();
    while (file.length === 0 && !serveurEpuise) {
      await remplirFile();
      if (file.length === 0 && !serveurEpuise) await attendre(2000);
    }
    $("chargement").hidden = true;
    if (file.length === 0) {
      await finaliserEtape();
      return;
    }
  }

  passerALaSuivante();
  remplirFile();
}

/** Revient à la vidéo précédente pour revoir / modifier son vote (ex. passer en Favori). */
function revenirEnArriere() {
  if (verrouVote) return;
  if (historique.length === 0) return;

  const dernier = historique[historique.length - 1];
  if (dernier.phase !== etat.phase) return;

  verrouVote = true;
  setTimeout(() => { verrouVote = false; }, 220);

  historique.pop();
  const videoPrec = dernier.video;
  videoPrec._ancienVote = dernier.valeur;

  // Remet la vidéo en tête de file sans perdre les suivantes déjà chargées
  file.unshift(videoPrec);

  etat.restantes = Math.min(etat.total, etat.restantes + 1);
  if (etat.phase === 2) {
    if (etat.notesP2Session.length > 0) etat.notesP2Session.pop();
  } else {
    if (dernier.valeur === 4) {
      etat.favoris = Math.min(QUOTA_FAVORIS_INIT, etat.favoris + 1);
    }
    if (dernier.valeur in etat.stats) {
      etat.stats[dernier.valeur] = Math.max(0, etat.stats[dernier.valeur] - 1);
    }
  }

  majCompteurs();
  majBoutonRetour();

  const venaitDeFin = !$("ecran-fin").hidden;
  if (venaitDeFin) {
    montrerEcran("vote");
    initialiserLecteur();
  } else {
    passerALaSuivante();
  }
}

async function finaliserEtape() {
  montrerFin();
  if (etat.mode === "supabase") {
    await traiterVotes();
    // Rafraîchit l'état serveur (vérifie si ce dernier vote vient d'activer la Phase 2 !)
    try {
      const maj = await rpc("reprendre_session", { p_code: etat.code });
      appliquerMetadonneesSession(maj);
      majBlocPhase2Fin();
    } catch (e) { /* on conserve le dernier état connu */ }

    $("fin-statut").textContent = "✅ Tous vos votes sont enregistrés dans Supabase.";
  } else if (etat.mode === "local") {
    $("fin-statut").textContent = "✅ Tous vos votes sont enregistrés localement. Vous pouvez exporter le classement ci-dessous.";
  } else {
    $("fin-statut").textContent = etat.phase === 2
      ? "✅ Démo Phase 2 (1 à 100) terminée ! Testez l'export CSV ou basculez en mode Étude."
      : "✅ Démo Phase 1 terminée ! Vous pouvez aussi tester la Phase 2 (1 à 100) depuis l'accueil.";
  }
}

function traiterVotes() {
  if (etat.mode !== "supabase") return Promise.resolve();
  if (!promesseEnvoi) {
    promesseEnvoi = boucleEnvoi().finally(() => { promesseEnvoi = null; });
  }
  return promesseEnvoi;
}

async function boucleEnvoi() {
  while (votesEnAttente.length > 0) {
    const vote = votesEnAttente[0];
    try {
      let reponse;
      if (vote.phase === 2) {
        reponse = await rpc("enregistrer_vote_phase2", {
          p_code: etat.code,
          p_video_id: vote.video_id,
          p_note: vote.valeur
        });
      } else {
        reponse = await rpc("enregistrer_vote", {
          p_code: etat.code,
          p_video_id: vote.video_id,
          p_points: vote.valeur
        });
      }
      votesEnAttente.shift();
      statutEnvoi("");

      if (vote.phase === 1) {
        synchroniserFavoris(reponse);
        if (reponse && reponse.phase2_active) {
          etat.phase2Active = true;
          if (typeof reponse.nb_videos_phase2 === "number") {
            etat.totalPhase2 = reponse.nb_videos_phase2;
          }
        }
      }

    } catch (e) {
      const msg = messageErreur(e);

      if (vote.phase === 1 && msg.includes("FAVORIS_EPUISES")) {
        vote.valeur = 2;
        vote.deltaFavori = 0;
        etat.favoris = 0;
        majCompteurs();
        toast("Quota de favoris atteint : ce vote a été enregistré comme « J'aime ».", 6000);

      } else if (msg.includes("SESSION_INVALIDE")) {
        votesEnAttente = [];
        sessionInvalide();
        return;

      } else if (e && e.code) {
        vote.tentatives++;
        if (vote.tentatives >= 5) {
          votesEnAttente.shift();
          toast("Un vote n'a pas pu être enregistré (" + msg + ").", 8000);
        } else {
          await attendre(2000);
        }

      } else {
        statutEnvoi("⚠️ Connexion instable : " + votesEnAttente.length +
                    " vote(s) en attente d'envoi. Nouvelle tentative automatique…");
        await attendre(3000);
      }
    }
  }
}

function synchroniserFavoris(reponse) {
  if (!reponse || typeof reponse.favoris_restants !== "number") return;
  const deltaEnAttente = votesEnAttente
    .filter((v) => v.phase === 1)
    .reduce((acc, v) => acc + (v.deltaFavori || 0), 0);
  const enEditionFavori = (etat.phase === 1 && file[0] && file[0]._ancienVote === 4) ? 1 : 0;
  etat.favoris = Math.max(0, Math.min(QUOTA_FAVORIS_INIT, reponse.favoris_restants + deltaEnAttente + enEditionFavori));
  majCompteurs();
}

/* ---------------------------------------------------------------------
   8b. VISIONNEUSE « MES FAVORIS » (uniquement les favoris du participant)
   --------------------------------------------------------------------- */
function libererBlobFavori() {
  if (favBlobUrl) {
    URL.revokeObjectURL(favBlobUrl);
    favBlobUrl = null;
  }
}

function arreterLecteurFavori() {
  videoFav.pause();
  libererBlobFavori();
  videoFav.removeAttribute("src");
  delete videoFav.dataset.id;
  delete videoFav.dataset.nom;
  videoFav.load();
  favEnPause = false;
  majBoutonPauseFavori();
}

function majEnteteFavoris() {
  const n = listeFavoris.length;
  $("fav-compteur-entete").textContent = n + " favori" + (n > 1 ? "s" : "");
  $("fav-quota-entete").textContent = etat.favoris + " / " + QUOTA_FAVORIS_INIT + " restant" + (etat.favoris > 1 ? "s" : "");
}

function majBarreTempsFavori() {
  if (!videoFav.dataset.id) return;
  const d = videoFav.duration;
  const t = videoFav.currentTime;
  const pct = Number.isFinite(d) && d > 0 ? Math.min(100, (t / d) * 100) : 0;
  $("fav-barre-progres").style.width = pct + "%";
  $("fav-temps").textContent = formaterTemps(t) + " / " + formaterTemps(d);
}

function majBadgeFormatFavori() {
  const badge = $("fav-info-format");
  const w = videoFav.videoWidth;
  const h = videoFav.videoHeight;
  if (!w || !h) {
    badge.hidden = true;
    return;
  }
  const ratio = w / h;
  let etiquette = "16:9";
  if (ratio < 0.8) etiquette = "9:16";
  else if (ratio < 1.15) etiquette = "1:1";
  else if (ratio < 1.5) etiquette = "4:3";
  else if (ratio > 2.0) etiquette = "20:9";
  badge.textContent = etiquette;
  badge.hidden = false;
}

function jouerFavori() {
  favEnPause = false;
  majBoutonPauseFavori();
  videoFav.muted = etat.sonCoupe;
  const promesse = videoFav.play();
  if (promesse && promesse.catch) {
    promesse.catch((err) => {
      if (err && err.name === "NotAllowedError" && !videoFav.muted) {
        videoFav.muted = true;
        etat.sonCoupe = true;
        majBoutonSon();
        toast("Le navigateur a coupé le son automatiquement. Touchez l'icône son pour le réactiver.");
        videoFav.play().catch(() => {});
      }
    });
  }
}

function basculerPauseFavori() {
  if ($("ecran-favoris").hidden || !videoFav.dataset.id) return;
  if (videoFav.paused) {
    favEnPause = false;
    videoFav.play().catch(() => {});
  } else {
    favEnPause = true;
    videoFav.pause();
  }
  majBoutonPauseFavori();
}

function rendreListeFavoris() {
  const conteneur = $("fav-liste");
  conteneur.innerHTML = "";
  for (let i = 0; i < listeFavoris.length; i++) {
    const fav = listeFavoris[i];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fav-item" + (i === indexFavori ? " actif" : "");
    btn.setAttribute("role", "listitem");
    btn.dataset.index = String(i);

    const num = document.createElement("span");
    num.className = "fav-item-num";
    num.textContent = "#" + (i + 1);

    const nom = document.createElement("span");
    nom.textContent = fav.nom || ("Vidéo #" + fav.id);

    btn.append(num, nom);
    btn.addEventListener("click", () => afficherFavori(i));
    conteneur.appendChild(btn);
  }
}

function afficherFavori(idx) {
  if (listeFavoris.length === 0) return;
  const total = listeFavoris.length;
  indexFavori = ((idx % total) + total) % total;
  const fav = listeFavoris[indexFavori];

  libererBlobFavori();
  $("fav-erreur-video").hidden = true;
  videoFav.dataset.id = String(fav.id);
  videoFav.dataset.nom = fav.nom || "";

  if (fav.fileObj) {
    favBlobUrl = URL.createObjectURL(fav.fileObj);
    videoFav.src = favBlobUrl;
  } else {
    videoFav.src = fav.url;
  }
  videoFav.load();

  $("fav-barre-progres").style.width = "0%";
  $("fav-temps").textContent = "0:00 / 0:00";
  $("fav-info-format").hidden = true;

  $("fav-titre-courant").textContent = fav.nom || ("Vidéo #" + fav.id);
  $("fav-position").textContent = (indexFavori + 1) + " / " + total;
  $("btn-fav-precedent").disabled = total <= 1;
  $("btn-fav-suivant").disabled = total <= 1;

  for (const el of document.querySelectorAll("#fav-liste .fav-item")) {
    const estActif = Number(el.dataset.index) === indexFavori;
    el.classList.toggle("actif", estActif);
    if (estActif) el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }

  jouerFavori();
}

function naviguerFavori(delta) {
  if (listeFavoris.length <= 1) return;
  afficherFavori(indexFavori + delta);
}

function afficherVueFavoris() {
  majEnteteFavoris();

  if (listeFavoris.length === 0) {
    arreterLecteurFavori();
    $("fav-contenu").hidden = true;
    $("fav-vide").hidden = false;
    return;
  }

  $("fav-vide").hidden = true;
  $("fav-contenu").hidden = false;

  const lectureSeule = etat.mode === "supabase" && (etat.phase === 2 || etat.phase2Active);
  $("fav-zone-modif").hidden = lectureSeule;
  $("fav-lecture-seule").hidden = !lectureSeule;

  rendreListeFavoris();
  afficherFavori(indexFavori);
}

async function ouvrirFavoris() {
  if (!$("ecran-favoris").hidden) return;

  ecranAvantFavoris = !$("ecran-fin").hidden ? "fin" : "vote";
  if (ecranAvantFavoris === "fin") {
    statutFinSauve = $("fin-statut").textContent;
  } else {
    etaitEnPauseAvantFav = etat.enPause || slots[actif].paused;
    slots[actif].pause();
  }

  arreterLecteurFavori();
  $("fav-erreur-globale").hidden = true;
  $("fav-vide").hidden = true;
  $("fav-contenu").hidden = true;
  $("fav-chargement").hidden = false;
  majEnteteFavoris();
  majBoutonSon();
  montrerEcran("favoris");

  try {
    let resultats = [];

    if (etat.mode === "supabase") {
      if (votesEnAttente.length > 0) {
        await Promise.race([traiterVotes(), attendre(2500)]);
      }
      const lignes = await rpc("lister_favoris", { p_code: etat.code });
      resultats = (lignes || []).map((l) => ({
        id: Number(l.id_video),
        url: l.url_video,
        nom: l.titre_video || nomVideo({ url: l.url_video }) || ("Vidéo #" + l.id_video),
        voteLe: l.vote_le
      }));
    } else if (etat.mode === "local") {
      const parNom = new Map(fichiersLocaux.map((f) => [f.name, f]));
      resultats = Object.entries(votesLocaux)
        .filter(([, v]) => (v.phase || 1) === 1 && valeurVoteLocal(v) === 4)
        .sort(([, a], [, b]) => String(b.date || "").localeCompare(String(a.date || "")))
        .map(([cle, v]) => ({
          id: cle,
          nom: v.nom || cle,
          fileObj: parNom.get(cle) || null,
          voteLe: v.date || ""
        }))
        .filter((item) => Boolean(item.fileObj));
    } else {
      const parId = new Map(CLIPS_DEMO.map((c) => [String(c.id), c]));
      resultats = Object.entries(votesLocaux)
        .filter(([, v]) => (v.phase || 1) === 1 && valeurVoteLocal(v) === 4)
        .sort(([, a], [, b]) => String(b.date || "").localeCompare(String(a.date || "")))
        .map(([cle, v]) => {
          const clip = parId.get(String(cle));
          return clip ? { id: clip.id, url: clip.url, nom: clip.nom, voteLe: v.date || "" } : null;
        })
        .filter(Boolean);
    }

    // Si l'utilisateur a déjà refermé l'écran pendant le chargement, on s'arrête proprement
    if ($("ecran-favoris").hidden) return;

    listeFavoris = resultats;
    indexFavori = 0;
    $("fav-chargement").hidden = true;
    afficherVueFavoris();
  } catch (e) {
    if ($("ecran-favoris").hidden) return;
    $("fav-chargement").hidden = true;
    const msg = messageErreur(e);
    if (msg.includes("SESSION_INVALIDE")) {
      sessionInvalide();
      return;
    }
    const texte = (msg.includes("Could not find the function") || (e && e.code === "PGRST202"))
      ? "La fonction SQL « lister_favoris » n'est pas encore installée dans Supabase. Exécutez la nouvelle version de supabase_schema.sql dans le SQL Editor."
      : "Impossible de charger vos vidéos favorites (" + msg + "). Vérifiez votre connexion.";
    $("fav-erreur-globale").textContent = texte;
    $("fav-erreur-globale").hidden = false;
  }
}

function fermerFavoris() {
  if ($("ecran-favoris").hidden) return;
  arreterLecteurFavori();

  if (ecranAvantFavoris === "fin") {
    montrerFin();
    if (statutFinSauve) $("fin-statut").textContent = statutFinSauve;
  } else {
    montrerEcran("vote");
    majCompteurs();
    majIndicateurEdition();
    majBoutonRetour();
    majBoutonSon();
    if (!etaitEnPauseAvantFav && slots[actif].dataset.id && $("erreur-video").hidden) {
      etat.enPause = false;
      majBoutonPause();
      slots[actif].play().catch(() => {});
    }
  }
}

async function changerVoteFavori(nouveauPoints) {
  if (favModifEnCours || listeFavoris.length === 0) return;
  if (etat.mode === "supabase" && (etat.phase === 2 || etat.phase2Active)) return;

  const fav = listeFavoris[indexFavori];
  favModifEnCours = true;
  const boutons = document.querySelectorAll(".btn-fav-modif");
  for (const b of boutons) b.disabled = true;

  try {
    const enEditionActuelle = Boolean(
      etat.phase === 1 && file[0] && String(file[0].id) === String(fav.id) && typeof file[0]._ancienVote === "number"
    );

    if (etat.mode === "supabase") {
      const reponse = await rpc("enregistrer_vote", {
        p_code: etat.code,
        p_video_id: fav.id,
        p_points: nouveauPoints
      });

      if (enEditionActuelle) file[0]._ancienVote = nouveauPoints;
      synchroniserFavoris(reponse);
      if (etat.stats[4] > 0) {
        etat.stats[4]--;
        if (nouveauPoints in etat.stats) etat.stats[nouveauPoints]++;
      }
    } else {
      votesLocaux[fav.id] = {
        nom: fav.nom || String(fav.id),
        phase: 1,
        valeur: nouveauPoints,
        date: new Date().toISOString()
      };
      sauverSessionLocaleStockee();

      if (enEditionActuelle) file[0]._ancienVote = nouveauPoints;
      etat.stats = calculerStatsDepuisVotes(votesLocaux);
      const enEditionFav = (etat.phase === 1 && file[0] && file[0]._ancienVote === 4) ? 1 : 0;
      etat.favoris = Math.max(
        0,
        Math.min(QUOTA_FAVORIS_INIT, QUOTA_FAVORIS_INIT - compterFavorisUtilises(votesLocaux) + enEditionFav)
      );
      majCompteurs();
    }

    // Met à jour l'historique de session si cette vidéo s'y trouve
    for (const h of historique) {
      if (h.phase === 1 && String(h.video.id) === String(fav.id)) {
        h.valeur = nouveauPoints;
      }
    }

    listeFavoris.splice(indexFavori, 1);
    if (indexFavori >= listeFavoris.length) indexFavori = Math.max(0, listeFavoris.length - 1);

    afficherVueFavoris();
    toast("Retiré des favoris → " + libelleVotePhase1(nouveauPoints) + " (+1 favori récupéré)", 3400);
  } catch (e) {
    const msg = messageErreur(e);
    if (msg.includes("SESSION_INVALIDE")) {
      sessionInvalide();
      return;
    }
    toast("Impossible de modifier ce vote (" + msg + "). Réessayez.", 6000);
  } finally {
    favModifEnCours = false;
    for (const b of boutons) b.disabled = false;
  }
}

/* ---------------------------------------------------------------------
   9. ÉCRANS ET SESSION
   --------------------------------------------------------------------- */
function appliquerMetadonneesSession(session) {
  if (!session) return;
  if (typeof session.phase2_active === "boolean") etat.phase2Active = session.phase2_active;
  if (typeof session.total_phase1 === "number") etat.totalPhase1 = session.total_phase1;
  if (typeof session.total_phase2 === "number") etat.totalPhase2 = session.total_phase2;
  if (typeof session.min_participants_phase2 === "number") etat.minParticipantsP2 = session.min_participants_phase2;
  if (typeof session.participants_complets === "number") etat.participantsComplets = session.participants_complets;
  if (typeof session.videos_pretes_phase2 === "number") etat.videosPretesP2 = session.videos_pretes_phase2;
}

function majBlocPhase2Fin() {
  const bloc = $("fin-phase2-bloc");
  const btnP2 = $("btn-passer-phase2");
  if (etat.mode !== "supabase" || etat.phase === 2) {
    bloc.hidden = true;
    return;
  }

  bloc.hidden = false;
  if (etat.phase2Active) {
    bloc.classList.add("ouverte");
    $("fin-phase2-titre").textContent = "La Phase 2 (Top 10 %, note 1 à 100) est ouverte !";
    $("fin-phase2-texte").textContent =
      "Le seuil de " + etat.minParticipantsP2 + " participants a été atteint automatiquement. " +
      (etat.totalPhase2 ? etat.totalPhase2 + " vidéos sélectionnées vous attendent pour la notation sur 100." : "Les vidéos sélectionnées vous attendent pour la notation sur 100.");
    btnP2.hidden = false;
  } else {
    bloc.classList.remove("ouverte");
    $("fin-phase2-titre").textContent = "Prochaine étape : Phase 2 automatique (Top 10 %)";
    const detail = etat.totalPhase1 > 0
      ? "Avancement collectif : " + etat.participantsComplets + " / " + etat.minParticipantsP2 +
        " participant(s) ayant terminé la Phase 1 (" + etat.videosPretesP2 + " / " + etat.totalPhase1 +
        " vidéos ont déjà " + etat.minParticipantsP2 + " votes)."
      : "";
    $("fin-phase2-texte").textContent =
      "Dès que toutes les vidéos auront au moins " + etat.minParticipantsP2 +
      " votes, le Top 10 % s'ouvrira automatiquement avec une note de 1 à 100. Conservez votre code pour revenir ! " + detail;
    btnP2.hidden = true;
  }
}

function montrerFin() {
  for (const s of slots) {
    s.pause();
    libererUrlObjet(s);
  }
  $("fin-code").textContent = etat.code;
  $("fin-statut").textContent = "Enregistrement de vos derniers votes…";
  $("fin-titre").textContent = etat.phase === 2 ? "Phase 2 terminée — Merci !" : "Phase 1 terminée — Merci !";
  $("fin-intro").textContent = etat.phase === 2
    ? "Vous avez évalué toutes les vidéos du Top 10 % sur l'échelle de 1 à 100."
    : "Vous avez évalué toutes les vidéos de la Phase 1.";

  // Stats Phase 1 ou Phase 2
  const estP2 = etat.phase === 2;
  const totalStatsP1 = etat.stats[0] + etat.stats[1] + etat.stats[2] + etat.stats[4];
  $("fin-stats").hidden = estP2 || totalStatsP1 === 0;
  $("stat-non").textContent = String(etat.stats[0]);
  $("stat-neutre").textContent = String(etat.stats[1]);
  $("stat-aime").textContent = String(etat.stats[2]);
  $("stat-fav").textContent = String(etat.stats[4]);

  const nbP2 = etat.notesP2Session.length;
  $("fin-stats-p2").hidden = !estP2 || nbP2 === 0;
  if (estP2 && nbP2 > 0) {
    const som = etat.notesP2Session.reduce((a, b) => a + b, 0);
    const moy = (som / nbP2).toFixed(1);
    const min = Math.min(...etat.notesP2Session);
    const max = Math.max(...etat.notesP2Session);
    $("stat-p2-nb").textContent = String(nbP2);
    $("stat-p2-moy").textContent = moy;
    $("stat-p2-minmax").textContent = min + " – " + max;
  }

  majBlocPhase2Fin();

  // Exports (modes Local & Démo)
  const estLocalOuDemo = etat.mode !== "supabase";
  $("fin-exports").hidden = !estLocalOuDemo;
  if (estLocalOuDemo) {
    const classement = obtenirClassementLocal();
    const conteneur = $("fin-classement");
    conteneur.innerHTML = "";
    const apercu = classement.slice(0, 30);
    for (let i = 0; i < apercu.length; i++) {
      const item = apercu[i];
      const div = document.createElement("div");
      div.className = "ligne-rang";
      const spanNom = document.createElement("span");
      spanNom.className = "rang-nom";
      spanNom.textContent = "#" + (i + 1) + " · " + item.nom;
      const spanPts = document.createElement("span");
      const estFav = item.phase === 1 && item.valeur === 4;
      spanPts.className = "rang-pts" + (estFav ? " is-fav" : "");
      spanPts.textContent = item.phase === 2
        ? item.valeur + " / 100"
        : (estFav ? "★ " : "") + item.valeur + " pt" + (item.valeur > 1 ? "s" : "");
      div.append(spanNom, spanPts);
      conteneur.appendChild(div);
    }
    $("btn-export-top10").hidden = estP2 || classement.length < 5;
  }

  const nbFav = nbFavorisUtilises();
  const btnFinFav = $("btn-fin-favoris");
  btnFinFav.hidden = nbFav === 0;
  btnFinFav.textContent = "★ Voir mes favoris (" + nbFav + ")";

  const peutModifierDernier = historique.length > 0 && historique[historique.length - 1].phase === etat.phase;
  $("btn-modifier-dernier").hidden = !peutModifierDernier;

  montrerEcran("fin");
}

async function demarrer(session) {
  appliquerMetadonneesSession(session);
  etat.code = session.code_reprise;
  etat.phase = Number(session.phase_active || (session.phase2_active ? 2 : 1));
  etat.favoris = Number(session.favoris_restants ?? QUOTA_FAVORIS_INIT);
  etat.total = Number(session.total_videos || 0);
  etat.restantes = Number(session.restantes || 0);

  if (etat.mode === "supabase") {
    sauverCode(etat.code);
    etat.stats = { 0: 0, 1: 0, 2: 0, 4: 0 };
    etat.notesP2Session = [];
  }

  file = [];
  historique = [];
  listeFavoris = [];
  indexFavori = 0;
  arreterLecteurFavori();
  videosIgnorees = new Set();
  erreursConsecutives = 0;
  serveurEpuise = false;
  votesEnAttente = [];
  lecteurPret = false;

  $("code-rappel").textContent = etat.code;
  const badgeSource = $("badge-source-vote");
  if (etat.mode === "local") {
    badgeSource.textContent = "Local";
    badgeSource.hidden = false;
  } else if (etat.mode === "demo") {
    badgeSource.textContent = "Démo";
    badgeSource.hidden = false;
  } else {
    badgeSource.hidden = true;
  }

  majInterfacePhase();
  majCompteurs();
  majBoutonSon();
  majBoutonPause();

  if (etat.total <= 0 && etat.mode === "supabase") {
    montrerEcran("accueil");
    erreurAccueil(
      "Votre base Supabase est bien connectée, mais la table « videos » ne contient encore aucune vidéo active. " +
      "Insérez vos liens vidéo dans Supabase ou testez dès maintenant en mode « Dossier local » ou « Démo rapide ».",
      true
    );
    return;
  }

  if (etat.restantes <= 0) {
    montrerFin();
    $("fin-statut").textContent = "✅ Tous vos votes sont enregistrés.";
    return;
  }

  montrerEcran("vote");
  $("chargement").hidden = false;

  for (let essai = 0; essai < 5 && file.length === 0 && !serveurEpuise; essai++) {
    await remplirFile();
    if (file.length === 0 && !serveurEpuise) await attendre(1500);
  }
  $("chargement").hidden = true;

  if (file.length === 0) {
    toast("Impossible de charger les vidéos. Vérifiez votre connexion puis rechargez la page.", 8000);
    return;
  }
  initialiserLecteur();
}

function erreurAccueil(message, montrerSecours = false) {
  const el = $("erreur-accueil");
  el.textContent = message || "";
  el.hidden = !message;
  $("actions-secours").hidden = !montrerSecours;
}

function occupe(oui) {
  for (const b of document.querySelectorAll("#panel-supabase button, #ecran-code button")) {
    b.disabled = oui;
  }
}

function choisirOngletMode(mode) {
  etat.mode = mode;
  erreurAccueil("");
  for (const btn of document.querySelectorAll(".mode-btn")) {
    const actifBtn = btn.dataset.mode === mode;
    btn.classList.toggle("actif", actifBtn);
    btn.setAttribute("aria-selected", String(actifBtn));
  }
  $("panel-supabase").hidden = (mode !== "supabase");
  $("panel-local").hidden = (mode !== "local");
  $("panel-demo").hidden = (mode !== "demo");

  const badge = $("badge-mode-actif");
  badge.classList.remove("mode-local", "mode-demo");
  if (mode === "supabase") {
    badge.textContent = "Supabase";
  } else if (mode === "local") {
    badge.textContent = "Dossier local";
    badge.classList.add("mode-local");
  } else {
    badge.textContent = "Démo";
    badge.classList.add("mode-demo");
  }
}

function decrireErreurSupabase(e) {
  const msg = messageErreur(e);
  if (msg.includes("Could not find the function") || (e && e.code === "PGRST202")) {
    return {
      texte: "Le projet Supabase est connecté, mais le script SQL (supabase_schema.sql) n'a pas encore été mis à jour dans le SQL Editor. En attendant, vous pouvez tester le site en mode « Dossier local » ou « Démo rapide ».",
      secours: true
    };
  }
  if (msg.includes("SESSION_INVALIDE")) {
    return { texte: "Code introuvable. Vérifiez-le (attention aux lettres et chiffres).", secours: false };
  }
  return {
    texte: "Connexion Supabase impossible (" + msg + "). Vous pouvez aussi utiliser le mode « Dossier local » ou « Démo rapide ».",
    secours: true
  };
}

async function nouvelleSession() {
  etat.mode = "supabase";
  erreurAccueil("");
  occupe(true);
  try {
    const session = await rpc("creer_session");
    sauverCode(session.code_reprise);
    derniereSession = session;
    $("code-affiche").textContent = session.code_reprise;
    montrerEcran("code");
  } catch (e) {
    const diag = decrireErreurSupabase(e);
    erreurAccueil(diag.texte, diag.secours);
  } finally {
    occupe(false);
  }
}

async function reprendre(saisie) {
  etat.mode = "supabase";
  erreurAccueil("");
  const code = normaliserCode(saisie);
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    erreurAccueil("Code invalide. Il ressemble à : K7M2-9QXA");
    return;
  }
  occupe(true);
  try {
    const session = await rpc("reprendre_session", { p_code: code });
    await demarrer(session);
  } catch (e) {
    const diag = decrireErreurSupabase(e);
    erreurAccueil(diag.texte, diag.secours);
  } finally {
    occupe(false);
  }
}

async function copierTexte(texte) {
  try {
    await navigator.clipboard.writeText(texte);
    toast("Code copié : " + texte);
  } catch (e) {
    toast("Copie impossible : notez le code à la main.");
  }
}

/* ---------------------------------------------------------------------
   10. DÉMARRAGE : branchement des événements
   --------------------------------------------------------------------- */
function brancherEvenements() {
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.addEventListener("click", () => choisirOngletMode(btn.dataset.mode));
  }
  $("btn-basculer-local").addEventListener("click", () => choisirOngletMode("local"));
  $("btn-basculer-demo").addEventListener("click", () => {
    choisirOngletMode("demo");
    demarrerModeDemo(1);
  });

  $("btn-nouvelle").addEventListener("click", nouvelleSession);

  $("btn-continuer").addEventListener("click", () => {
    if (derniereSession) demarrer(derniereSession);
  });

  $("btn-copier").addEventListener("click", () => copierTexte($("code-affiche").textContent));
  $("btn-code-rappel").addEventListener("click", () => copierTexte($("code-rappel").textContent));

  $("form-reprise").addEventListener("submit", (ev) => {
    ev.preventDefault();
    reprendre($("champ-code").value);
  });

  $("champ-code").addEventListener("input", (ev) => {
    const brut = ev.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    ev.target.value = brut.length > 4 ? brut.slice(0, 4) + "-" + brut.slice(4) : brut;
  });

  // Mode dossier local
  $("input-dossier").addEventListener("change", (ev) => gererSelectionFichiersLocaux(ev.target.files));
  $("input-fichiers").addEventListener("change", (ev) => gererSelectionFichiersLocaux(ev.target.files));

  const zoneDepot = $("zone-depot");
  zoneDepot.addEventListener("dragover", (ev) => { ev.preventDefault(); zoneDepot.classList.add("survol"); });
  zoneDepot.addEventListener("dragleave", () => zoneDepot.classList.remove("survol"));
  zoneDepot.addEventListener("drop", (ev) => {
    ev.preventDefault();
    zoneDepot.classList.remove("survol");
    if (ev.dataTransfer && ev.dataTransfer.files) gererSelectionFichiersLocaux(ev.dataTransfer.files);
  });

  $("btn-lancer-local").addEventListener("click", demarrerModeLocal);
  $("btn-export-local-partiel").addEventListener("click", () => {
    const sauvegardee = lireSessionLocaleStockee();
    if (!sauvegardee || !sauvegardee.votes || Object.keys(sauvegardee.votes).length === 0) {
      toast("Aucun vote local à exporter.");
      return;
    }
    votesLocaux = { ...sauvegardee.votes };
    etat.code = sauvegardee.code || "LOCAL";
    exporterCSV(0);
  });
  $("btn-reinitialiser-local").addEventListener("click", () => {
    try { localStorage.removeItem(CLE_STOCKAGE_LOCAL); } catch (e) { /* ignoré */ }
    votesLocaux = {};
    gererSelectionFichiersLocaux(fichiersLocaux);
    toast("Session locale réinitialisée.");
  });

  // Mode démo (Phase 1 & Phase 2)
  $("btn-lancer-demo").addEventListener("click", () => demarrerModeDemo(1));
  $("btn-lancer-demo-p2").addEventListener("click", () => demarrerModeDemo(2));

  // Reprise auto Supabase
  $("btn-reprise-auto").addEventListener("click", () => {
    const memorise = lireCodeSauve();
    if (memorise) reprendre(memorise);
  });

  // Passage direct en Phase 2 depuis l'écran de fin
  $("btn-passer-phase2").addEventListener("click", () => {
    if (etat.code) reprendre(etat.code);
  });

  // Boutons de vote Phase 1
  for (const bouton of document.querySelectorAll(".btn-vote")) {
    bouton.addEventListener("click", () => soumettreEvaluation(Number(bouton.dataset.points)));
  }

  // Contrôles Phase 2 (curseur, saisie directe, presets, validation)
  $("note-p2-slider").addEventListener("input", (ev) => {
    $("note-p2-input").value = ev.target.value;
    majNoteP2(ev.target.value);
  });
  $("note-p2-input").addEventListener("input", (ev) => {
    const brut = ev.target.value.trim();
    if (brut !== "") majNoteP2(brut);
  });
  $("note-p2-input").addEventListener("blur", () => {
    $("note-p2-input").value = String(etat.noteP2Courante);
  });
  $("note-p2-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      majNoteP2($("note-p2-input").value);
      soumettreEvaluation(etat.noteP2Courante);
    }
  });
  for (const preset of document.querySelectorAll(".btn-preset")) {
    preset.addEventListener("click", () => {
      const n = Number(preset.dataset.note);
      $("note-p2-input").value = String(n);
      majNoteP2(n);
    });
  }
  $("btn-valider-p2").addEventListener("click", () => soumettreEvaluation(etat.noteP2Courante));

  // Raccourcis clavier (écran de vote ou écran Mes favoris actif)
  document.addEventListener("keydown", (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    // Raccourcis de la visionneuse « Mes favoris »
    if (!$("ecran-favoris").hidden) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        fermerFavoris();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        naviguerFavori(-1);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        naviguerFavori(1);
      } else if (ev.code === "Space") {
        ev.preventDefault();
        basculerPauseFavori();
      } else if (ev.key === "m" || ev.key === "M") {
        $("btn-fav-son").click();
      } else if (ev.key === "r" || ev.key === "R") {
        $("btn-fav-recharger").click();
      }
      return;
    }

    if ($("ecran-vote").hidden) return;

    const dansInputTexte = ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA");
    if (dansInputTexte && ev.target.id !== "note-p2-slider") return;

    if (etat.phase === 1) {
      const correspondance = { "1": 0, "2": 1, "3": 2, "4": 4 };
      if (ev.key in correspondance) {
        ev.preventDefault();
        soumettreEvaluation(correspondance[ev.key]);
        return;
      }
    } else {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        const pas = ev.shiftKey ? 10 : 1;
        $("note-p2-input").value = String(bornerNoteP2(etat.noteP2Courante - pas));
        majNoteP2(etat.noteP2Courante - pas);
        return;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        const pas = ev.shiftKey ? 10 : 1;
        $("note-p2-input").value = String(bornerNoteP2(etat.noteP2Courante + pas));
        majNoteP2(etat.noteP2Courante + pas);
        return;
      }
      if (ev.key === "Enter") {
        ev.preventDefault();
        soumettreEvaluation(etat.noteP2Courante);
        return;
      }
    }

    if (ev.code === "Space") {
      ev.preventDefault();
      basculerPause();
    } else if (ev.key === "Backspace" || ev.key === "z" || ev.key === "Z") {
      ev.preventDefault();
      revenirEnArriere();
    } else if (ev.key === "f" || ev.key === "F") {
      ev.preventDefault();
      ouvrirFavoris();
    } else if (ev.key === "m" || ev.key === "M") {
      $("btn-son").click();
    } else if (ev.key === "r" || ev.key === "R") {
      $("btn-recharger").click();
    }
  });

  // Contrôles lecteur & retour arrière
  $("btn-retour").addEventListener("click", revenirEnArriere);
  $("btn-modifier-dernier").addEventListener("click", revenirEnArriere);
  $("btn-mes-favoris").addEventListener("click", ouvrirFavoris);
  $("btn-fin-favoris").addEventListener("click", ouvrirFavoris);
  $("btn-passer-video").addEventListener("click", () => ignorerVideoCourante(false));
  $("btn-reessayer-video").addEventListener("click", () => {
    const s = slots[actif];
    if (!s.dataset.id) return;
    cacherErreurVideo();
    erreursConsecutives = 0;
    delete s.dataset.erreur;
    delete s.dataset.retente;
    s.load();
    jouer(s);
  });
  $("btn-pause").addEventListener("click", basculerPause);
  $("scene").addEventListener("click", (ev) => {
    if (ev.target.closest("#barre-video-wrap, #erreur-video")) return;
    basculerPause();
  });

  $("barre-video-piste").addEventListener("click", (ev) => {
    const s = slots[actif];
    if (!s || !Number.isFinite(s.duration) || s.duration <= 0) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    s.currentTime = ratio * s.duration;
    majBarreTempsVideo();
  });

  $("btn-son").addEventListener("click", () => {
    etat.sonCoupe = !etat.sonCoupe;
    for (const s of slots) s.muted = etat.sonCoupe;
    videoFav.muted = etat.sonCoupe;
    majBoutonSon();
    if (!etat.sonCoupe && !etat.enPause) slots[actif].play().catch(() => {});
  });

  $("btn-recharger").addEventListener("click", () => {
    const s = slots[actif];
    if (s.dataset.id) {
      cacherErreurVideo();
      delete s.dataset.erreur;
      delete s.dataset.retente;
      s.load();
      jouer(s);
    }
  });

  $("btn-quitter").addEventListener("click", async () => {
    if (etat.mode === "supabase") await traiterVotes();
    arreterLecteurFavori();
    for (const s of slots) {
      s.pause();
      libererUrlObjet(s);
    }
    majBoutonRepriseAuto();
    montrerEcran("accueil");
    if (etat.mode === "local" && fichiersLocaux.length > 0) {
      gererSelectionFichiersLocaux(fichiersLocaux);
    }
  });

  // Contrôles de l'écran « Mes favoris »
  $("btn-fav-retour").addEventListener("click", fermerFavoris);
  $("btn-fav-vide-retour").addEventListener("click", fermerFavoris);
  $("btn-fav-precedent").addEventListener("click", () => naviguerFavori(-1));
  $("btn-fav-suivant").addEventListener("click", () => naviguerFavori(1));
  $("btn-fav-erreur-suivant").addEventListener("click", () => naviguerFavori(1));
  $("btn-fav-pause").addEventListener("click", basculerPauseFavori);
  $("scene-fav").addEventListener("click", (ev) => {
    if (ev.target.closest("#fav-barre-wrap, #fav-erreur-video")) return;
    basculerPauseFavori();
  });
  $("fav-barre-piste").addEventListener("click", (ev) => {
    if (!Number.isFinite(videoFav.duration) || videoFav.duration <= 0) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    videoFav.currentTime = ratio * videoFav.duration;
    majBarreTempsFavori();
  });
  $("btn-fav-son").addEventListener("click", () => {
    etat.sonCoupe = !etat.sonCoupe;
    for (const s of slots) s.muted = etat.sonCoupe;
    videoFav.muted = etat.sonCoupe;
    majBoutonSon();
    if (!etat.sonCoupe && !favEnPause && videoFav.dataset.id) videoFav.play().catch(() => {});
  });
  $("btn-fav-recharger").addEventListener("click", () => {
    if (!videoFav.dataset.id) return;
    $("fav-erreur-video").hidden = true;
    videoFav.load();
    jouerFavori();
  });
  for (const btn of document.querySelectorAll(".btn-fav-modif")) {
    btn.addEventListener("click", () => changerVoteFavori(Number(btn.dataset.points)));
  }

  videoFav.addEventListener("timeupdate", majBarreTempsFavori);
  videoFav.addEventListener("loadedmetadata", () => {
    majBadgeFormatFavori();
    majBarreTempsFavori();
  });
  videoFav.addEventListener("loadeddata", () => {
    if (!videoFav.dataset.id) return;
    if (videoFav.videoWidth === 0 && videoFav.videoHeight === 0) {
      $("fav-erreur-video-texte").textContent = "Cette vidéo favorite n'a pas d'image affichable (codec HEVC non supporté par ce navigateur).";
      $("btn-fav-erreur-suivant").hidden = listeFavoris.length <= 1;
      $("fav-erreur-video").hidden = false;
    } else {
      $("fav-erreur-video").hidden = true;
    }
  });
  videoFav.addEventListener("error", () => {
    if (!videoFav.dataset.id || $("ecran-favoris").hidden) return;
    $("fav-erreur-video-texte").textContent = "Impossible de lire cette vidéo favorite sur ce navigateur.";
    $("btn-fav-erreur-suivant").hidden = listeFavoris.length <= 1;
    $("fav-erreur-video").hidden = false;
  });

  // Exports et retour accueil
  $("btn-export-csv").addEventListener("click", () => exporterCSV(0));
  $("btn-export-top10").addEventListener("click", () => exporterCSV(0.10));
  $("btn-export-json").addEventListener("click", exporterJSON);
  $("btn-retour-accueil").addEventListener("click", () => {
    arreterLecteurFavori();
    majBoutonRepriseAuto();
    montrerEcran("accueil");
    if (etat.mode === "local" && fichiersLocaux.length > 0) {
      gererSelectionFichiersLocaux(fichiersLocaux);
    }
  });

  // Événements natifs des 2 lecteurs <video>
  for (const s of slots) {
    s.addEventListener("timeupdate", () => {
      if (s === slots[actif]) majBarreTempsVideo();
    });
    s.addEventListener("loadedmetadata", () => {
      if (s === slots[actif]) {
        majBadgeFormatVideo(s);
        majBarreTempsVideo();
      }
    });
    s.addEventListener("loadeddata", () => {
      if (s !== slots[actif] || !s.dataset.id) return;
      if (s.videoWidth === 0 && s.videoHeight === 0) {
        // Cas classique d'un fichier .mov encodé en HEVC/H.265 : audio seul sur écran noir
        gererErreurLecture(s, "sans-image");
      } else {
        erreursConsecutives = 0;
        cacherErreurVideo();
      }
    });
    s.addEventListener("error", () => {
      if (!s.dataset.id) return;
      if (s === slots[actif]) {
        gererErreurLecture(s, "erreur");
      } else {
        s.dataset.erreur = "1";
      }
    });
  }

  window.addEventListener("beforeunload", (ev) => {
    if (votesEnAttente.length > 0) { ev.preventDefault(); ev.returnValue = ""; }
  });
}

function majBoutonRepriseAuto() {
  const memorise = lireCodeSauve();
  const b = $("btn-reprise-auto");
  if (memorise) {
    b.textContent = "Reprendre ma session (" + memorise + ")";
    b.hidden = false;
  } else {
    b.hidden = true;
  }
}

function init() {
  brancherEvenements();
  majNoteP2(NOTE_P2_DEFAUT);

  if (!configOk) {
    const alerte = $("alerte-config");
    alerte.textContent = "Configuration Supabase absente : vous pouvez tout de même utiliser le mode « Dossier local » ou « Démo rapide ».";
    alerte.hidden = false;
    choisirOngletMode("demo");
    return;
  }

  majBoutonRepriseAuto();
  choisirOngletMode("supabase");
  montrerEcran("accueil");
}

init();
