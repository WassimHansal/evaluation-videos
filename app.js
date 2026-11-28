/* =====================================================================
   app.js – Logique complète (mode hybride : Supabase + Dossier local + Démo)
   ---------------------------------------------------------------------
   Sommaire :
     1. CONFIGURATION            (clés publiques Supabase & paramètres)
     2. ÉTAT DE L'APPLICATION    (variables partagées)
     3. OUTILS                   (helpers UI, formatage, stockage local)
     4. COMMUNICATION SUPABASE   (appels aux 4 fonctions SQL RPC)
     5. MOTEUR LOCAL & DÉMO      (dossier PC / démo intégrée + exports CSV/JSON)
     6. LECTEUR VIDÉO            (double lecteur préchargé + timeline + pause)
     7. FILE D'ATTENTE DES VIDÉOS
     8. VOTES                    (envoi fiable avec nouvelles tentatives)
     9. ÉCRANS ET SESSION        (accueil, reprise, fin)
    10. DÉMARRAGE
   ===================================================================== */

"use strict";

/* ---------------------------------------------------------------------
   1. CONFIGURATION
   Clé PUBLIQUE Supabase ("publishable" / "anon") : conçue pour être
   exposée côté navigateur. Les tables restent verrouillées par RLS et
   seules les 4 fonctions SQL (creer_session, reprendre_session,
   tirer_videos, enregistrer_vote) sont accessibles.
   --------------------------------------------------------------------- */
const SUPABASE_URL = "https://memrayhvcmezjioxptot.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_PqZ-zwWfGEFODOEyd6EfTg_u3Z9HTvh";

// Nombre de vidéos gardées d'avance en mémoire : 1 en cours + 2 à venir.
const TAILLE_FILE = 3;
const QUOTA_FAVORIS_INIT = 20;

// Clés localStorage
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
  mode: "supabase",    // "supabase" | "local" | "demo"
  code: "",            // code de reprise de l'utilisateur
  favoris: QUOTA_FAVORIS_INIT,
  total: 0,
  restantes: 0,
  sonCoupe: false,
  enPause: false,
  stats: { 0: 0, 1: 0, 2: 0, 4: 0 }
};

let file = [];                  // [{id, url, nom, fileObj?}, ...] ; file[0] = vidéo affichée
let serveurEpuise = false;
let promesseRemplissage = null;
let votesEnAttente = [];
let promesseEnvoi = null;
let verrouVote = false;
let lecteurPret = false;
let actif = 0;                  // index du lecteur visible (0 ou 1)
let timerToast = null;
let derniereSession = null;

// État dédié aux modes Local & Démo
let fichiersLocaux = [];        // fichiers sélectionnés depuis le PC
let reserveLocale = [];         // file mélangée des vidéos pas encore notées (local/démo)
let votesLocaux = {};           // { [cleVideo]: { nom, points, date } }
const urlsObjetActives = new Map(); // slot -> blob URL à libérer proprement

/* ---------------------------------------------------------------------
   3. OUTILS
   --------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);

const slots = [$("video-a"), $("video-b")];
const btnFavori = $("btn-favori");

const attendre = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function montrerEcran(nom) {
  for (const id of ["accueil", "code", "vote", "fin"]) {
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
}

function majBoutonSon() {
  $("icone-son-on").hidden = etat.sonCoupe;
  $("icone-son-off").hidden = !etat.sonCoupe;
  $("btn-son").setAttribute("aria-pressed", String(etat.sonCoupe));
}

function majBoutonPause() {
  $("icone-pause").hidden = etat.enPause;
  $("icone-play").hidden = !etat.enPause;
  $("indicateur-pause").hidden = !etat.enPause;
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
  } catch (e) { /* quota dépassé éventuel */ }
}

function compterFavorisUtilises(votesMap) {
  return Object.values(votesMap).filter((v) => v.points === 4).length;
}

function calculerStatsDepuisVotes(votesMap) {
  const s = { 0: 0, 1: 0, 2: 0, 4: 0 };
  for (const v of Object.values(votesMap)) {
    if (v.points in s) s[v.points]++;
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
  sauverSessionLocaleStockee();

  demarrer({
    code_reprise: codeLocal,
    favoris_restants: Math.max(0, QUOTA_FAVORIS_INIT - favUtilises),
    total_videos: fichiersLocaux.length,
    restantes: reserveLocale.length
  });
}

function demarrerModeDemo() {
  etat.mode = "demo";
  votesLocaux = {};
  reserveLocale = melangerTableau(CLIPS_DEMO.map((c) => ({ ...c })));
  etat.stats = { 0: 0, 1: 0, 2: 0, 4: 0 };

  demarrer({
    code_reprise: genererCodeLocal("DEMO"),
    favoris_restants: QUOTA_FAVORIS_INIT,
    total_videos: CLIPS_DEMO.length,
    restantes: CLIPS_DEMO.length
  });
}

function obtenirClassementLocal() {
  return Object.entries(votesLocaux)
    .map(([cle, v]) => ({
      nom: v.nom || cle,
      points: v.points,
      favori: v.points === 4 ? "Oui" : "Non",
      date: v.date || ""
    }))
    .sort((a, b) => b.points - a.points || a.nom.localeCompare(b.nom, "fr", { numeric: true }));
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

function exporterCSV(limite = 0) {
  const lignes = obtenirClassementLocal();
  const subset = limite > 0 ? lignes.slice(0, limite) : lignes;
  const entete = "rang;fichier;points;favori;date";
  const corps = subset.map((item, i) => {
    const nomEchappe = '"' + String(item.nom).replace(/"/g, '""') + '"';
    return [i + 1, nomEchappe, item.points, item.favori, item.date].join(";");
  });
  // BOM UTF-8 pour ouverture propre dans Excel français
  const csv = "\uFEFF" + [entete, ...corps].join("\n");
  const nomFichier = limite > 0
    ? "top_" + limite + "_videos_" + etat.code + ".csv"
    : "classement_videos_" + etat.code + ".csv";
  telechargerFichier(nomFichier, csv, "text/csv;charset=utf-8");
  toast("Export CSV téléchargé (" + subset.length + " lignes).");
}

function exporterJSON() {
  const payload = {
    code_session: etat.code,
    mode: etat.mode,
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

function initialiserLecteur() {
  actif = 0;
  for (const s of slots) {
    s.pause();
    libererUrlObjet(s);
    s.removeAttribute("src");
    delete s.dataset.id;
    delete s.dataset.nom;
    s.classList.remove("visible");
  }
  charger(slots[0], file[0]);
  slots[0].classList.add("visible");
  $("barre-video-progres").style.width = "0%";
  $("video-temps").textContent = "0:00 / 0:00";
  $("video-info-format").hidden = true;
  jouer(slots[0]);
  lecteurPret = true;
  synchroniserPrechargement();
}

function passerALaSuivante() {
  const ancien = slots[actif];
  actif = 1 - actif;
  const nouveau = slots[actif];

  if (nouveau.dataset.id !== String(file[0].id)) charger(nouveau, file[0]);

  ancien.classList.remove("visible");
  ancien.pause();
  nouveau.classList.add("visible");
  try { nouveau.currentTime = 0; } catch (e) { /* pas encore chargé */ }
  $("barre-video-progres").style.width = "0%";
  majBadgeFormatVideo(nouveau);
  majBarreTempsVideo();
  jouer(nouveau);

  synchroniserPrechargement();
}

/* ---------------------------------------------------------------------
   7. FILE D'ATTENTE DES VIDÉOS
   --------------------------------------------------------------------- */
function remplirFile() {
  // Modes Local & Démo : tirage instantané depuis reserveLocale
  if (etat.mode !== "supabase") {
    while (file.length < TAILLE_FILE && reserveLocale.length > 0) {
      file.push(reserveLocale.shift());
    }
    if (reserveLocale.length === 0) serveurEpuise = true;
    synchroniserPrechargement();
    return Promise.resolve();
  }

  // Mode Supabase : tirage côté serveur via RPC tirer_videos
  if (!promesseRemplissage) {
    promesseRemplissage = (async () => {
      try {
        while (file.length < TAILLE_FILE && !serveurEpuise) {
          const demande = TAILLE_FILE - file.length;
          const exclure = file.map((v) => v.id).concat(votesEnAttente.map((v) => v.video_id));

          const lignes = await rpc("tirer_videos", {
            p_code: etat.code,
            p_nb: demande,
            p_exclure: exclure
          });

          const recues = (lignes || []).map((l) => ({ id: Number(l.id_video), url: l.url_video }));
          for (const v of recues) {
            if (!file.some((x) => x.id === v.id)) file.push(v);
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
   8. VOTES
   --------------------------------------------------------------------- */
async function voter(points) {
  if (verrouVote || file.length === 0 || $("ecran-vote").hidden) return;
  if (points === 4 && etat.favoris <= 0) return;

  verrouVote = true;
  setTimeout(() => { verrouVote = false; }, 260);
  animerBoutonVote(points);

  const video = file.shift();
  if (points === 4) etat.favoris = Math.max(0, etat.favoris - 1);
  etat.restantes = Math.max(0, etat.restantes - 1);
  if (points in etat.stats) etat.stats[points]++;
  majCompteurs();

  if (etat.mode === "supabase") {
    votesEnAttente.push({ video_id: video.id, points: points, tentatives: 0 });
    traiterVotes();
  } else {
    votesLocaux[video.id] = {
      nom: video.nom || String(video.id),
      points: points,
      date: new Date().toISOString()
    };
    sauverSessionLocaleStockee();
  }

  if (file.length === 0 && serveurEpuise) {
    montrerFin();
    if (etat.mode === "supabase") await traiterVotes();
    $("fin-statut").textContent = etat.mode === "supabase"
      ? "✅ Tous vos votes sont enregistrés dans Supabase."
      : etat.mode === "local"
        ? "✅ Tous vos votes sont enregistrés localement. Vous pouvez exporter le classement ci-dessous."
        : "✅ Démo terminée ! Vous pouvez tester l'export CSV ou passer sur votre dossier local / Supabase.";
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
      montrerFin();
      if (etat.mode === "supabase") await traiterVotes();
      $("fin-statut").textContent = "✅ Tous vos votes sont enregistrés.";
      return;
    }
  }

  passerALaSuivante();
  remplirFile();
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
      const reponse = await rpc("enregistrer_vote", {
        p_code: etat.code,
        p_video_id: vote.video_id,
        p_points: vote.points
      });
      votesEnAttente.shift();
      statutEnvoi("");
      synchroniserFavoris(reponse);

    } catch (e) {
      const msg = messageErreur(e);

      if (msg.includes("FAVORIS_EPUISES")) {
        vote.points = 2;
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
  const enAttente = votesEnAttente.filter((v) => v.points === 4).length;
  etat.favoris = Math.max(0, reponse.favoris_restants - enAttente);
  majCompteurs();
}

/* ---------------------------------------------------------------------
   9. ÉCRANS ET SESSION
   --------------------------------------------------------------------- */
function montrerFin() {
  for (const s of slots) {
    s.pause();
    libererUrlObjet(s);
  }
  $("fin-code").textContent = etat.code;
  $("fin-statut").textContent = "Enregistrement de vos derniers votes…";

  const totalStats = etat.stats[0] + etat.stats[1] + etat.stats[2] + etat.stats[4];
  $("fin-stats").hidden = totalStats === 0;
  $("stat-non").textContent = String(etat.stats[0]);
  $("stat-neutre").textContent = String(etat.stats[1]);
  $("stat-aime").textContent = String(etat.stats[2]);
  $("stat-fav").textContent = String(etat.stats[4]);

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
      spanPts.className = "rang-pts" + (item.points === 4 ? " is-fav" : "");
      spanPts.textContent = (item.points === 4 ? "★ " : "") + item.points + " pt" + (item.points > 1 ? "s" : "");
      div.append(spanNom, spanPts);
      conteneur.appendChild(div);
    }
    $("btn-export-top85").hidden = classement.length <= 10;
  }

  montrerEcran("fin");
}

async function demarrer(session) {
  etat.code = session.code_reprise;
  etat.favoris = Number(session.favoris_restants);
  etat.total = Number(session.total_videos);
  etat.restantes = Number(session.restantes);
  if (etat.mode === "supabase") {
    sauverCode(etat.code);
    etat.stats = { 0: 0, 1: 0, 2: 0, 4: 0 };
  }

  file = [];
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
      texte: "Le projet Supabase est connecté, mais le script SQL (supabase_schema.sql) n'a pas encore été exécuté dans le SQL Editor. En attendant, vous pouvez tester le site en mode « Dossier local » ou « Démo rapide ».",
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
  // Onglets de mode hybride
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.addEventListener("click", () => choisirOngletMode(btn.dataset.mode));
  }
  $("btn-basculer-local").addEventListener("click", () => choisirOngletMode("local"));
  $("btn-basculer-demo").addEventListener("click", () => {
    choisirOngletMode("demo");
    demarrerModeDemo();
  });

  // Supabase accueil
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

  // Mode démo
  $("btn-lancer-demo").addEventListener("click", demarrerModeDemo);

  // Bouton reprise auto Supabase
  $("btn-reprise-auto").addEventListener("click", () => {
    const memorise = lireCodeSauve();
    if (memorise) reprendre(memorise);
  });

  // Boutons de vote
  for (const bouton of document.querySelectorAll(".btn-vote")) {
    bouton.addEventListener("click", () => voter(Number(bouton.dataset.points)));
  }

  // Raccourcis clavier (uniquement quand l'écran de vote est actif)
  document.addEventListener("keydown", (ev) => {
    if ($("ecran-vote").hidden) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;

    const correspondance = { "1": 0, "2": 1, "3": 2, "4": 4 };
    if (ev.key in correspondance) {
      ev.preventDefault();
      voter(correspondance[ev.key]);
      return;
    }
    if (ev.code === "Space") {
      ev.preventDefault();
      basculerPause();
    } else if (ev.key === "m" || ev.key === "M") {
      $("btn-son").click();
    } else if (ev.key === "r" || ev.key === "R") {
      $("btn-recharger").click();
    }
  });

  // Contrôles lecteur
  $("btn-pause").addEventListener("click", basculerPause);
  $("scene").addEventListener("click", (ev) => {
    if (ev.target.closest("#barre-video-wrap")) return;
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
    majBoutonSon();
    if (!etat.sonCoupe && !etat.enPause) slots[actif].play().catch(() => {});
  });

  $("btn-recharger").addEventListener("click", () => {
    const s = slots[actif];
    if (s.dataset.id) { s.load(); jouer(s); }
  });

  $("btn-quitter").addEventListener("click", async () => {
    if (etat.mode === "supabase") await traiterVotes();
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

  // Exports et retour accueil sur l'écran de fin
  $("btn-export-csv").addEventListener("click", () => exporterCSV(0));
  $("btn-export-top85").addEventListener("click", () => exporterCSV(85));
  $("btn-export-json").addEventListener("click", exporterJSON);
  $("btn-retour-accueil").addEventListener("click", () => {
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
    s.addEventListener("error", () => {
      if (s === slots[actif] && s.dataset.id) {
        const suffixe = /\.mov$/i.test(s.dataset.nom || s.src)
          ? " (format .mov : vérifiez la compatibilité navigateur ou remuxez en .mp4)."
          : ". Vérifiez votre connexion puis touchez ↻.";
        toast("Cette vidéo ne se charge pas" + suffixe, 7000);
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
