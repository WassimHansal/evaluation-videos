-- =====================================================================
--  SCHÉMA SUPABASE – Évaluation de vidéos (Phase 1 + Phase 2 automatique)
--
--  MODE D'EMPLOI :
--    Supabase > menu de gauche "SQL Editor" > "New query"
--    > colle TOUT ce fichier > clique sur "Run".
--    Résultat attendu : "Success. No rows returned".
--
--  Le script peut être relancé sans danger (il ne détruit aucune donnée
--  existante : vidéos, utilisateurs et votes sont préservés).
--
--  FONCTIONNEMENT AUTOMATIQUE :
--    - Phase 1 : barème 0 / +1 / +2 / +4 (quota 40 favoris).
--    - Dès que toutes les vidéos actives ont reçu au moins 8 votes
--      (soit au moins 8 participants complets), la Phase 2 s'active
--      AUTOMATIQUEMENT sans action manuelle :
--        * Sélection du Top 10 % des vidéos éligibles (classées par
--          moyenne de points, puis nombre de favoris, puis total).
--        * Passage automatique sur une échelle de note de 1 à 100
--          stockée dans public.votes_phase2.
--    - Toutes les données brutes et agrégées sont consultables et
--      exportables en CSV dans les vues d'analyse (section 6).
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. TABLES
-- ---------------------------------------------------------------------

-- 1.a Les vidéos -------------------------------------------------------
create table if not exists public.videos (
  id              bigint generated always as identity primary key,
  url             text    not null unique,
  titre           text,
  actif           boolean not null default true,
  phase2          boolean not null default false,
  phase2_rang     int,
  phase2_score_p1 numeric(6, 3),
  created_at      timestamptz not null default now()
);

-- Ajouts idempotents si la table videos existait déjà avant la mise à jour
alter table public.videos add column if not exists phase2_rang     int;
alter table public.videos add column if not exists phase2_score_p1 numeric(6, 3);

-- 1.b Les utilisateurs (code de reprise uniquement) --------------------
create table if not exists public.users (
  id                 uuid primary key default gen_random_uuid(),
  code_reprise       text not null unique,
  favoris_restants   smallint not null default 40
                     check (favoris_restants between 0 and 40),
  created_at         timestamptz not null default now(),
  derniere_activite  timestamptz not null default now()
);

-- 1.c Les votes Phase 1 (0, 1, 2 ou 4 = favori) -----------------------
create table if not exists public.votes (
  id          bigint generated always as identity primary key,
  user_id     uuid   not null references public.users(id)  on delete cascade,
  video_id    bigint not null references public.videos(id) on delete cascade,
  points      smallint not null check (points in (0, 1, 2, 4)),
  created_at  timestamptz not null default now(),
  unique (user_id, video_id)
);

create index if not exists idx_votes_video on public.votes (video_id);
create index if not exists idx_votes_user  on public.votes (user_id);

-- Migration idempotente du quota de favoris : 20 -> 40
-- Conserve tous les favoris déjà votés et recalcule favoris_restants = 40 - nb_favoris_votes
-- (ex. si quelqu'un avait 4 restants sur 20, il passe exactement à 24 restants sur 40,
--  même si le script est exécuté plusieurs fois).
alter table public.users alter column favoris_restants set default 40;

do $$
declare
  v_con text;
begin
  for v_con in
    select conname
      from pg_constraint
     where conrelid = 'public.users'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%favoris_restants%'
  loop
    execute format('alter table public.users drop constraint %I', v_con);
  end loop;
end $$;

alter table public.users
  add constraint users_favoris_restants_check
  check (favoris_restants between 0 and 40);

update public.users u
   set favoris_restants = greatest(
     0,
     40 - (select count(*)::int from public.votes x where x.user_id = u.id and x.points = 4)
   );

-- 1.d Les votes Phase 2 (échelle 1 à 100 sur le Top 10 %) --------------
create table if not exists public.votes_phase2 (
  id          bigint generated always as identity primary key,
  user_id     uuid   not null references public.users(id)  on delete cascade,
  video_id    bigint not null references public.videos(id) on delete cascade,
  note        smallint not null check (note between 1 and 100),
  created_at  timestamptz not null default now(),
  unique (user_id, video_id)
);

create index if not exists idx_votes_p2_video on public.votes_phase2 (video_id);
create index if not exists idx_votes_p2_user  on public.votes_phase2 (user_id);

-- 1.e Configuration et état global de l'étude (1 seule ligne) ----------
create table if not exists public.config_etude (
  id                      int primary key default 1 check (id = 1),
  min_participants_phase2 int not null default 8 check (min_participants_phase2 >= 1),
  pourcentage_phase2      numeric(4, 3) not null default 0.100
                          check (pourcentage_phase2 > 0 and pourcentage_phase2 <= 1),
  phase2_active           boolean not null default false,
  phase2_activee_le       timestamptz,
  nb_videos_phase2        int not null default 0
);

insert into public.config_etude (id, min_participants_phase2, pourcentage_phase2)
values (1, 8, 0.100)
on conflict (id) do nothing;


-- ---------------------------------------------------------------------
-- 2. VERROUILLAGE DES TABLES (Row Level Security)
--    RLS activée + aucune policy = aucun accès direct depuis le site.
-- ---------------------------------------------------------------------
alter table public.videos       enable row level security;
alter table public.users        enable row level security;
alter table public.votes        enable row level security;
alter table public.votes_phase2 enable row level security;
alter table public.config_etude enable row level security;


-- ---------------------------------------------------------------------
-- 3. FONCTIONS INTERNES (jamais appelables directement depuis le site)
-- ---------------------------------------------------------------------

-- 3.a Génère un code du type "K7M2-9QXA" sans caractères ambigus.
create or replace function public.generer_code_reprise()
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  alphabet constant text  := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  positions constant int[] := array[0, 1, 2, 3, 4, 5, 9, 10];
  octets    bytea;
  code      text;
  i         int;
begin
  loop
    octets := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    code := '';
    for i in 1..8 loop
      code := code || substr(alphabet, (get_byte(octets, positions[i]) % 32) + 1, 1);
      if i = 4 then
        code := code || '-';
      end if;
    end loop;
    exit when not exists (select 1 from public.users where code_reprise = code);
  end loop;
  return code;
end;
$$;

-- 3.b Vérifie automatiquement si la condition de passage en Phase 2 est
--     remplie (toutes les vidéos actives ont au moins min_participants_phase2
--     votes, soit >= 8 par défaut). Si oui, fige le Top 10 % et active Phase 2.
create or replace function public.verifier_et_activer_phase2(p_video_id bigint default null)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cfg            public.config_etude%rowtype;
  v_total_actives  int;
  v_votes_cette_v  int;
  v_manquantes     int;
  v_nb_top         int;
begin
  select * into v_cfg from public.config_etude where id = 1;
  if v_cfg.phase2_active then
    return true;
  end if;

  -- Court-circuit ultra rapide : si la vidéo qui vient d'être votée n'a pas
  -- encore atteint le seuil minimal (ex. 8), inutile d'inspecter les autres.
  if p_video_id is not null then
    select count(*) into v_votes_cette_v
      from public.votes
     where video_id = p_video_id;
    if v_votes_cette_v < v_cfg.min_participants_phase2 then
      return false;
    end if;
  end if;

  select count(*) into v_total_actives from public.videos where actif;
  if v_total_actives = 0 then
    return false;
  end if;

  -- Vérifie s'il reste des vidéos actives ayant moins de min_participants_phase2 votes.
  select count(*) into v_manquantes
    from public.videos v
   where v.actif
     and (select count(*) from public.votes x where x.video_id = v.id) < v_cfg.min_participants_phase2;

  if v_manquantes > 0 then
    return false;
  end if;

  -- Verrou exclusif sur la ligne de config : évite toute double activation simultanée.
  select * into v_cfg from public.config_etude where id = 1 for update;
  if v_cfg.phase2_active then
    return true;
  end if;

  -- Nombre exact de vidéos pour le Top 10 % (arrondi au supérieur, min 1).
  v_nb_top := greatest(1, ceil(v_total_actives * v_cfg.pourcentage_phase2)::int);

  update public.videos
     set phase2 = false,
         phase2_rang = null,
         phase2_score_p1 = null;

  with scores as (
    select
      v.id,
      round(avg(x.points)::numeric, 3)         as moyenne_points,
      count(*) filter (where x.points = 4)     as nb_favoris,
      sum(x.points)                            as total_points,
      row_number() over (
        order by avg(x.points) desc,
                 count(*) filter (where x.points = 4) desc,
                 sum(x.points) desc,
                 v.id asc
      ) as rn
    from public.videos v
    join public.votes x on x.video_id = v.id
    where v.actif
    group by v.id
    having count(x.id) >= v_cfg.min_participants_phase2
  )
  update public.videos v
     set phase2 = true,
         phase2_rang = s.rn,
         phase2_score_p1 = s.moyenne_points
    from scores s
   where v.id = s.id
     and s.rn <= v_nb_top;

  get diagnostics v_nb_top = row_count;

  update public.config_etude
     set phase2_active     = true,
         phase2_activee_le = now(),
         nb_videos_phase2  = v_nb_top
   where id = 1;

  return true;
end;
$$;

-- 3.c Fonction admin (SQL Editor uniquement) pour activer / recalculer
--     manuellement la Phase 2 si besoin (ex. avec un autre seuil ou p_forcer = true).
create or replace function public.activer_phase2(
  p_min_votes int     default 8,
  p_pourcent  numeric default 0.10,
  p_forcer    boolean default false
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_eligibles int;
  v_nb_top    int;
begin
  update public.config_etude
     set min_participants_phase2 = greatest(1, p_min_votes),
         pourcentage_phase2      = least(1.0, greatest(0.01, p_pourcent))
   where id = 1;

  select count(*) into v_eligibles
    from (
      select v.id
        from public.videos v
        join public.votes x on x.video_id = v.id
       where v.actif
       group by v.id
      having count(x.id) >= greatest(1, p_min_votes)
    ) t;

  if v_eligibles = 0 then
    raise exception 'AUCUNE_VIDEO_ELIGIBLE';
  end if;

  if not p_forcer then
    if not public.verifier_et_activer_phase2(null) then
      raise exception 'SEUIL_NON_ATTEINT (passez p_forcer => true pour sélectionner le Top 10 %% des seules vidéos déjà éligibles)';
    end if;
  else
    v_nb_top := greatest(1, ceil(v_eligibles * least(1.0, greatest(0.01, p_pourcent)))::int);

    update public.videos
       set phase2 = false,
           phase2_rang = null,
           phase2_score_p1 = null;

    with scores as (
      select
        v.id,
        round(avg(x.points)::numeric, 3)         as moyenne_points,
        count(*) filter (where x.points = 4)     as nb_favoris,
        sum(x.points)                            as total_points,
        row_number() over (
          order by avg(x.points) desc,
                   count(*) filter (where x.points = 4) desc,
                   sum(x.points) desc,
                   v.id asc
        ) as rn
      from public.videos v
      join public.votes x on x.video_id = v.id
      where v.actif
      group by v.id
      having count(x.id) >= greatest(1, p_min_votes)
    )
    update public.videos v
       set phase2 = true,
           phase2_rang = s.rn,
           phase2_score_p1 = s.moyenne_points
      from scores s
     where v.id = s.id
       and s.rn <= v_nb_top;

    get diagnostics v_nb_top = row_count;

    update public.config_etude
       set phase2_active     = true,
           phase2_activee_le = now(),
           nb_videos_phase2  = v_nb_top
     where id = 1;
  end if;

  return (
    select json_build_object(
      'phase2_active',           phase2_active,
      'videos_eligibles',        v_eligibles,
      'nb_videos_phase2',        nb_videos_phase2,
      'min_participants_phase2', min_participants_phase2,
      'pourcentage_phase2',      pourcentage_phase2,
      'phase2_activee_le',       phase2_activee_le
    )
    from public.config_etude where id = 1
  );
end;
$$;

-- 3.d État complet d'un utilisateur + phase courante, renvoyé en JSON.
create or replace function public.etat_utilisateur(p_user uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cfg            public.config_etude%rowtype;
  v_total_p1       int;
  v_rest_p1        int;
  v_total_p2       int;
  v_rest_p2        int;
  v_videos_pretes  int;
  v_part_complets  int;
  v_u              public.users%rowtype;
begin
  select * into v_cfg from public.config_etude where id = 1;
  select * into v_u   from public.users where id = p_user;

  select count(*) into v_total_p1 from public.videos where actif;
  select count(*) into v_rest_p1
    from public.videos v
   where v.actif
     and not exists (select 1 from public.votes x where x.user_id = p_user and x.video_id = v.id);

  select count(*) into v_total_p2 from public.videos where actif and phase2;
  select count(*) into v_rest_p2
    from public.videos v
   where v.actif
     and v.phase2
     and not exists (select 1 from public.votes_phase2 x where x.user_id = p_user and x.video_id = v.id);

  select count(*) into v_videos_pretes
    from public.videos v
   where v.actif
     and (select count(*) from public.votes x where x.video_id = v.id) >= v_cfg.min_participants_phase2;

  select count(*) into v_part_complets
    from (
      select x.user_id
        from public.votes x
        join public.videos v on v.id = x.video_id and v.actif
       group by x.user_id
      having count(distinct x.video_id) >= greatest(1, v_total_p1)
    ) t;

  return json_build_object(
    'code_reprise',            v_u.code_reprise,
    'favoris_restants',        v_u.favoris_restants,
    'phase_active',            case when v_cfg.phase2_active then 2 else 1 end,
    'phase2_active',           v_cfg.phase2_active,
    -- Compatibilité avec les anciens champs (reflètent la phase active)
    'total_videos',            case when v_cfg.phase2_active then v_total_p2 else v_total_p1 end,
    'restantes',               case when v_cfg.phase2_active then v_rest_p2  else v_rest_p1  end,
    -- Détails par phase pour l'interface
    'total_phase1',            v_total_p1,
    'restantes_phase1',        v_rest_p1,
    'total_phase2',            v_total_p2,
    'restantes_phase2',        v_rest_p2,
    'min_participants_phase2', v_cfg.min_participants_phase2,
    'pourcentage_phase2',      v_cfg.pourcentage_phase2,
    'participants_complets',   v_part_complets,
    'videos_pretes_phase2',    v_videos_pretes
  );
end;
$$;


-- ---------------------------------------------------------------------
-- 4. FONCTIONS PUBLIQUES (appelées par le site via supabase.rpc(...))
-- ---------------------------------------------------------------------

-- 4.a Crée une nouvelle session et renvoie son code de reprise.
create or replace function public.creer_session()
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform public.verifier_et_activer_phase2(null);

  insert into public.users (code_reprise)
  values (public.generer_code_reprise())
  returning id into v_id;

  return public.etat_utilisateur(v_id);
end;
$$;

-- 4.b Retrouve une session à partir de son code.
create or replace function public.reprendre_session(p_code text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  select id into v_id
    from public.users
   where code_reprise = upper(trim(p_code));

  if v_id is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  perform public.verifier_et_activer_phase2(null);
  update public.users set derniere_activite = now() where id = v_id;
  return public.etat_utilisateur(v_id);
end;
$$;

-- 4.c Tire p_nb vidéos AU HASARD pour la phase active (Phase 1 ou Phase 2 Top 10 %).
create or replace function public.tirer_videos(
  p_code    text,
  p_nb      int      default 3,
  p_exclure bigint[] default '{}'
)
returns table (id_video bigint, url_video text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user     uuid;
  v_p2_actif boolean;
begin
  select u.id into v_user
    from public.users u
   where u.code_reprise = upper(trim(p_code));

  if v_user is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  select phase2_active into v_p2_actif from public.config_etude where id = 1;

  if v_p2_actif then
    return query
      select v.id, v.url
        from public.videos v
       where v.actif
         and v.phase2
         and not (v.id = any (coalesce(p_exclure, '{}')))
         and not exists (select 1 from public.votes_phase2 x
                          where x.user_id = v_user
                            and x.video_id = v.id)
       order by random()
       limit least(greatest(p_nb, 1), 5);
  else
    return query
      select v.id, v.url
        from public.videos v
       where v.actif
         and not (v.id = any (coalesce(p_exclure, '{}')))
         and not exists (select 1 from public.votes x
                          where x.user_id = v_user
                            and x.video_id = v.id)
       order by random()
       limit least(greatest(p_nb, 1), 5);
  end if;
end;
$$;

-- 4.d Enregistre OU modifie UN vote Phase 1 (0, 1, 2 ou 4) et vérifie
--     l'activation automatique de la Phase 2.
--     Gère proprement le quota de 40 favoris lors d'un retour en arrière :
--       - Passage vers Favori (ex. 2 -> 4) : décrémente favoris_restants (-1)
--       - Retrait d'un Favori (ex. 4 -> 2) : restitue le favori (+1)
--       - Même note renvoyée (retry réseau) : idempotent, ne modifie rien.
create or replace function public.enregistrer_vote(
  p_code     text,
  p_video_id bigint,
  p_points   int
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user          uuid;
  v_ancien_points smallint;
  v_favoris       smallint;
  v_statut        text;
  v_p2_actif      boolean;
  v_nb_p2         int;
begin
  if p_points not in (0, 1, 2, 4) then
    raise exception 'POINTS_INVALIDES';
  end if;

  select id, favoris_restants into v_user, v_favoris
    from public.users
   where code_reprise = upper(trim(p_code))
     for update;

  if v_user is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  select points into v_ancien_points
    from public.votes
   where user_id = v_user
     and video_id = p_video_id;

  if v_ancien_points is null then
    -- Nouveau vote
    if p_points = 4 then
      if v_favoris <= 0 then
        raise exception 'FAVORIS_EPUISES';
      end if;
      v_favoris := v_favoris - 1;
    end if;

    insert into public.votes (user_id, video_id, points)
    values (v_user, p_video_id, p_points);

    update public.users
       set favoris_restants  = v_favoris,
           derniere_activite = now()
     where id = v_user;

    v_statut := 'ok';

  elsif v_ancien_points = p_points then
    -- Même vote renvoyé (ex. reprise réseau) : idempotent
    update public.users set derniere_activite = now() where id = v_user;
    v_statut := 'inchange';

  else
    -- Modification d'un vote précédent (retour en arrière)
    if v_ancien_points <> 4 and p_points = 4 then
      if v_favoris <= 0 then
        raise exception 'FAVORIS_EPUISES';
      end if;
      v_favoris := v_favoris - 1;
    elsif v_ancien_points = 4 and p_points <> 4 then
      v_favoris := least(40, v_favoris + 1);
    end if;

    update public.votes
       set points     = p_points,
           created_at = now()
     where user_id = v_user
       and video_id = p_video_id;

    update public.users
       set favoris_restants  = v_favoris,
           derniere_activite = now()
     where id = v_user;

    v_statut := 'modifie';
  end if;

  -- Déclenche automatiquement la Phase 2 dès que le seuil (>= 8 votes/vidéo) est atteint.
  v_p2_actif := public.verifier_et_activer_phase2(p_video_id);
  select nb_videos_phase2 into v_nb_p2 from public.config_etude where id = 1;

  return json_build_object(
    'statut',           v_statut,
    'favoris_restants', v_favoris,
    'phase2_active',    v_p2_actif,
    'nb_videos_phase2', v_nb_p2
  );
end;
$$;

-- 4.e Enregistre OU modifie UNE note Phase 2 (échelle de 1 à 100) sur le Top 10 %.
create or replace function public.enregistrer_vote_phase2(
  p_code     text,
  p_video_id bigint,
  p_note     int
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user        uuid;
  v_p2_actif    boolean;
  v_ancienne    smallint;
  v_statut      text;
begin
  if p_note < 1 or p_note > 100 then
    raise exception 'NOTE_INVALIDE';
  end if;

  select phase2_active into v_p2_actif from public.config_etude where id = 1;
  if not v_p2_actif then
    raise exception 'PHASE2_INACTIVE';
  end if;

  if not exists (select 1 from public.videos where id = p_video_id and actif and phase2) then
    raise exception 'VIDEO_HORS_PHASE2';
  end if;

  select id into v_user
    from public.users
   where code_reprise = upper(trim(p_code))
     for update;

  if v_user is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  select note into v_ancienne
    from public.votes_phase2
   where user_id = v_user
     and video_id = p_video_id;

  if v_ancienne is null then
    insert into public.votes_phase2 (user_id, video_id, note)
    values (v_user, p_video_id, p_note);
    v_statut := 'ok';
  elsif v_ancienne = p_note then
    v_statut := 'inchange';
  else
    update public.votes_phase2
       set note       = p_note,
           created_at = now()
     where user_id = v_user
       and video_id = p_video_id;
    v_statut := 'modifie';
  end if;

  update public.users set derniere_activite = now() where id = v_user;

  return json_build_object(
    'statut', v_statut,
    'note',   p_note
  );
end;
$$;

-- 4.f Liste toutes les vidéos mises en favori (points = 4) par CET utilisateur
--     uniquement, triées de la plus récente à la plus ancienne.
create or replace function public.lister_favoris(p_code text)
returns table (
  id_video    bigint,
  url_video   text,
  titre_video text,
  vote_le     timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
begin
  select u.id into v_user
    from public.users u
   where u.code_reprise = upper(trim(p_code));

  if v_user is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  return query
    select v.id, v.url, v.titre, x.created_at
      from public.votes x
      join public.videos v on v.id = x.video_id
     where x.user_id = v_user
       and x.points = 4
       and v.actif
     order by x.created_at desc, x.id desc;
end;
$$;


-- ---------------------------------------------------------------------
-- 5. VUES D'ANALYSE (dans Supabase : SQL Editor / Table Editor -> Export CSV)
--    Suppression préalable des anciennes vues (ne touche aucune table/donnée)
--    pour permettre l'ajout de nouvelles colonnes sans erreur PostgreSQL.
-- ---------------------------------------------------------------------
drop view if exists public.export_analyse_videos;
drop view if exists public.export_analyse_votes;
drop view if exists public.classement_phase2;
drop view if exists public.classement_phase1;
drop view if exists public.suivi_utilisateurs;
drop view if exists public.etat_etude;

-- 5.a État global de l'étude (1 ligne synthétique)
create or replace view public.etat_etude
with (security_invoker = true) as
select
  case when c.phase2_active then 2 else 1 end                           as phase_active,
  c.phase2_active,
  c.min_participants_phase2,
  c.pourcentage_phase2,
  (select count(*)::int from public.videos where actif)                 as total_videos_actives,
  (select count(*)::int from public.users)                              as participants_total,
  (select count(*)::int from (
     select x.user_id
       from public.votes x
       join public.videos v on v.id = x.video_id and v.actif
      group by x.user_id
     having count(distinct x.video_id) >= greatest(1, (select count(*) from public.videos where actif))
   ) t)                                                                 as participants_phase1_complets,
  (select count(*)::int from public.videos v
    where v.actif
      and (select count(*) from public.votes x where x.video_id = v.id) >= c.min_participants_phase2)
                                                                        as videos_avec_min_votes,
  c.nb_videos_phase2,
  c.phase2_activee_le,
  (select count(*)::int from public.votes)                              as total_votes_phase1,
  (select count(*)::int from public.votes_phase2)                       as total_votes_phase2
from public.config_etude c
where c.id = 1;

-- 5.b Classement détaillé Phase 1 (toutes les vidéos actives)
create or replace view public.classement_phase1
with (security_invoker = true) as
select
  v.id,
  v.url,
  v.titre,
  coalesce(sum(x.points), 0)::int                                        as total_points,
  count(x.id)::int                                                       as nb_votes,
  round(coalesce(avg(x.points), 0)::numeric, 3)                          as moyenne_points,
  round(coalesce(stddev_samp(x.points), 0)::numeric, 3)                  as ecart_type,
  (count(*) filter (where x.points = 0))::int                            as nb_non,
  (count(*) filter (where x.points = 1))::int                            as nb_neutre,
  (count(*) filter (where x.points = 2))::int                            as nb_aime,
  (count(*) filter (where x.points = 4))::int                            as nb_favoris,
  (count(x.id) >= (select min_participants_phase2 from public.config_etude where id = 1))
                                                                         as eligible_phase2,
  v.phase2,
  v.phase2_rang,
  rank() over (order by coalesce(avg(x.points), 0) desc,
                        (count(*) filter (where x.points = 4)) desc,
                        coalesce(sum(x.points), 0) desc)                 as rang
from public.videos v
left join public.votes x on x.video_id = v.id
where v.actif
group by v.id;

-- 5.c Classement détaillé Phase 2 (Top 10 % noté de 1 à 100)
create or replace view public.classement_phase2
with (security_invoker = true) as
select
  v.id,
  v.titre,
  v.url,
  v.phase2_rang                                                          as rang_phase1,
  v.phase2_score_p1                                                      as moyenne_phase1,
  count(p2.id)::int                                                      as nb_votes_phase2,
  round(coalesce(avg(p2.note), 0)::numeric, 2)                           as moyenne_note_100,
  round(coalesce(stddev_samp(p2.note), 0)::numeric, 2)                   as ecart_type_100,
  coalesce(min(p2.note), 0)::int                                         as note_min,
  coalesce(max(p2.note), 0)::int                                         as note_max,
  round(coalesce(percentile_cont(0.5) within group (order by p2.note), 0)::numeric, 2)
                                                                         as mediane_100,
  rank() over (order by coalesce(avg(p2.note), 0) desc, count(p2.id) desc)
                                                                         as rang_phase2
from public.videos v
left join public.votes_phase2 p2 on p2.video_id = v.id
where v.actif
  and v.phase2
group by v.id;

-- 5.d Export complet « tidy data » : 1 ligne = 1 vote (Phase 1 + Phase 2)
--     Idéal pour analyse dans Python (pandas), R, Excel, Jamovi, SPSS.
create or replace view public.export_analyse_votes
with (security_invoker = true) as
select
  1                                 as phase,
  u.code_reprise,
  x.user_id,
  x.video_id,
  v.titre                           as video_titre,
  v.url                             as video_url,
  v.phase2                          as retenue_phase2,
  x.points::int                     as valeur,
  (x.points = 4)                    as est_favori,
  x.created_at
from public.votes x
join public.users u  on u.id = x.user_id
join public.videos v on v.id = x.video_id
union all
select
  2                                 as phase,
  u.code_reprise,
  p2.user_id,
  p2.video_id,
  v.titre                           as video_titre,
  v.url                             as video_url,
  v.phase2                          as retenue_phase2,
  p2.note::int                      as valeur,
  false                             as est_favori,
  p2.created_at
from public.votes_phase2 p2
join public.users u  on u.id = p2.user_id
join public.videos v on v.id = p2.video_id;

-- 5.e Export synthétique par vidéo : 1 ligne = 1 vidéo (Phase 1 + Phase 2 réunies)
create or replace view public.export_analyse_videos
with (security_invoker = true) as
select
  p1.id,
  p1.titre,
  p1.url,
  p1.nb_votes                       as p1_nb_votes,
  p1.total_points                   as p1_total_points,
  p1.moyenne_points                 as p1_moyenne_points,
  p1.ecart_type                     as p1_ecart_type,
  p1.nb_non                         as p1_nb_non,
  p1.nb_neutre                      as p1_nb_neutre,
  p1.nb_aime                        as p1_nb_aime,
  p1.nb_favoris                     as p1_nb_favoris,
  p1.eligible_phase2,
  p1.phase2                         as retenue_phase2,
  p1.phase2_rang                    as p1_rang_selection,
  coalesce(p2.nb_votes_phase2, 0)   as p2_nb_votes,
  p2.moyenne_note_100               as p2_moyenne_100,
  p2.mediane_100                    as p2_mediane_100,
  p2.ecart_type_100                 as p2_ecart_type_100,
  p2.note_min                       as p2_note_min,
  p2.note_max                       as p2_note_max,
  p2.rang_phase2
from public.classement_phase1 p1
left join public.classement_phase2 p2 on p2.id = p1.id;

-- 5.f Suivi des participants (Phase 1 + Phase 2)
create or replace view public.suivi_utilisateurs
with (security_invoker = true) as
select
  u.code_reprise,
  coalesce(p1.nb, 0)::int                               as nb_votes_phase1,
  (40 - u.favoris_restants)                             as favoris_utilises,
  coalesce(p2.nb, 0)::int                               as nb_votes_phase2,
  p2.moy_p2                                             as moyenne_notes_phase2,
  u.created_at,
  u.derniere_activite
from public.users u
left join (
  select user_id, count(*) as nb
    from public.votes
   group by user_id
) p1 on p1.user_id = u.id
left join (
  select user_id, count(*) as nb, round(avg(note)::numeric, 2) as moy_p2
    from public.votes_phase2
   group by user_id
) p2 on p2.user_id = u.id
order by u.derniere_activite desc;


-- ---------------------------------------------------------------------
-- 6. DROITS D'ACCÈS
--    Seules les 6 fonctions publiques sont exécutables par "anon".
--    activer_phase2() reste réservée à l'administrateur dans le SQL Editor.
-- ---------------------------------------------------------------------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

grant execute on function public.creer_session()                           to anon;
grant execute on function public.reprendre_session(text)                   to anon;
grant execute on function public.tirer_videos(text, int, bigint[])         to anon;
grant execute on function public.enregistrer_vote(text, bigint, int)       to anon;
grant execute on function public.enregistrer_vote_phase2(text, bigint, int) to anon;
grant execute on function public.lister_favoris(text)                      to anon;

-- Recharge immédiatement le cache de l'API Supabase (PostgREST).
notify pgrst, 'reload schema';
