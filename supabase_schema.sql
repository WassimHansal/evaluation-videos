-- =====================================================================
--  SCHÉMA SUPABASE – Évaluation de 850 vidéos courtes
--
--  MODE D'EMPLOI :
--    Supabase > menu de gauche "SQL Editor" > "New query"
--    > colle TOUT ce fichier > clique sur "Run".
--    Résultat attendu : "Success. No rows returned".
--
--  Le script peut être relancé sans danger (il ne détruit rien).
--
--  PRINCIPE DE SÉCURITÉ (important, car la clé publique est visible
--  dans le code du site) :
--    - Les tables sont VERROUILLÉES : personne ne peut les lire ni les
--      modifier directement depuis le navigateur.
--    - Le site ne peut appeler que 4 "fonctions" (creer_session,
--      reprendre_session, tirer_videos, enregistrer_vote). Ce sont
--      elles qui appliquent les règles (quota de 20 favoris, points
--      autorisés, une seule note par vidéo et par utilisateur).
--    - Analogie C++/Python : les tables sont des attributs "private",
--      les fonctions sont les seules méthodes "public".
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. TABLES
-- ---------------------------------------------------------------------

-- 1.a Les vidéos -------------------------------------------------------
create table if not exists public.videos (
  id          bigint generated always as identity primary key,
  url         text    not null unique,          -- lien direct .mp4
  titre       text,                             -- facultatif (nom d'origine du fichier)
  actif       boolean not null default true,    -- false = vidéo écartée de la phase 1
  phase2      boolean not null default false,   -- true = fait partie du Top 85
  created_at  timestamptz not null default now()
);

-- 1.b Les utilisateurs (pas d'e-mail : seulement un code de reprise) ----
create table if not exists public.users (
  id                 uuid primary key default gen_random_uuid(),
  code_reprise       text not null unique,      -- ex : K7M2-9QXA
  favoris_restants   smallint not null default 20
                     check (favoris_restants between 0 and 20),  -- JAMAIS négatif
  created_at         timestamptz not null default now(),
  derniere_activite  timestamptz not null default now()
);

-- 1.c Les votes ----------------------------------------------------------
create table if not exists public.votes (
  id          bigint generated always as identity primary key,
  user_id     uuid   not null references public.users(id)  on delete cascade,
  video_id    bigint not null references public.videos(id) on delete cascade,
  points      smallint not null check (points in (0, 1, 2, 4)),  -- 4 = favori
  created_at  timestamptz not null default now(),
  unique (user_id, video_id)    -- UNE seule note par vidéo et par utilisateur
);

create index if not exists idx_votes_video on public.votes (video_id);


-- ---------------------------------------------------------------------
-- 2. VERROUILLAGE DES TABLES (Row Level Security)
--    RLS activée + aucune "policy" = aucun accès direct depuis le site.
-- ---------------------------------------------------------------------
alter table public.videos enable row level security;
alter table public.users  enable row level security;
alter table public.votes  enable row level security;


-- ---------------------------------------------------------------------
-- 3. FONCTIONS INTERNES (jamais appelables depuis le site)
-- ---------------------------------------------------------------------

-- 3.a Génère un code du type "K7M2-9QXA".
--     Alphabet de 32 caractères SANS 0/O/1/I (évite les confusions
--     à la lecture). 32^8 ≈ 1 100 milliards de codes possibles.
--     On utilise gen_random_uuid() (aléa cryptographique) et on ne lit
--     que les octets 0-5 et 9-10, car les octets 6 et 8 d'un UUID
--     contiennent des bits fixes qui fausseraient le tirage.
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

-- 3.b État d'un utilisateur, renvoyé au site sous forme JSON.
create or replace function public.etat_utilisateur(p_user uuid)
returns json
language sql
security definer
set search_path = public
as $$
  select json_build_object(
    'code_reprise',     u.code_reprise,
    'favoris_restants', u.favoris_restants,
    'total_videos',     (select count(*) from public.videos where actif),
    'restantes',        (select count(*) from public.videos v
                          where v.actif
                            and not exists (select 1 from public.votes x
                                             where x.user_id = u.id
                                               and x.video_id = v.id))
  )
  from public.users u
  where u.id = p_user;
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

  update public.users set derniere_activite = now() where id = v_id;
  return public.etat_utilisateur(v_id);
end;
$$;

-- 4.c Tire p_nb vidéos AU HASARD que l'utilisateur n'a pas encore notées.
--     p_exclure = vidéos déjà affichées côté site mais pas encore votées
--     (la vidéo en cours, celle préchargée...) pour éviter les doublons.
create or replace function public.tirer_videos(
  p_code    text,
  p_nb      int     default 3,
  p_exclure bigint[] default '{}'
)
returns table (id_video bigint, url_video text)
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
    select v.id, v.url
      from public.videos v
     where v.actif
       and not (v.id = any (coalesce(p_exclure, '{}')))
       and not exists (select 1 from public.votes x
                        where x.user_id = v_user
                          and x.video_id = v.id)
     order by random()
     limit least(greatest(p_nb, 1), 5);
end;
$$;

-- 4.d Enregistre UN vote. C'est ici que les règles sont appliquées.
--     Idempotent : renvoyer deux fois le même vote ne compte qu'une fois
--     (utile si le réseau coupe pendant l'envoi).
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
  v_user      uuid;
  v_inseres   int;
  v_favoris   smallint;
begin
  if p_points not in (0, 1, 2, 4) then
    raise exception 'POINTS_INVALIDES';
  end if;

  -- "for update" verrouille la ligne de l'utilisateur : deux votes simultanés
  -- du même utilisateur passent l'un après l'autre (pas de triche possible
  -- en envoyant 30 favoris en parallèle).
  select id into v_user
    from public.users
   where code_reprise = upper(trim(p_code))
     for update;

  if v_user is null then
    raise exception 'SESSION_INVALIDE';
  end if;

  insert into public.votes (user_id, video_id, points)
  values (v_user, p_video_id, p_points)
  on conflict (user_id, video_id) do nothing;

  get diagnostics v_inseres = row_count;

  -- Vote déjà enregistré auparavant : on ne touche à rien.
  if v_inseres = 0 then
    select favoris_restants into v_favoris from public.users where id = v_user;
    return json_build_object('statut', 'deja_vote', 'favoris_restants', v_favoris);
  end if;

  if p_points = 4 then
    -- Décrémente SEULEMENT s'il reste des favoris. Sinon l'exception annule
    -- tout (y compris le vote inséré ci-dessus) : blocage côté base de données.
    update public.users
       set favoris_restants  = favoris_restants - 1,
           derniere_activite = now()
     where id = v_user
       and favoris_restants > 0
    returning favoris_restants into v_favoris;

    if not found then
      raise exception 'FAVORIS_EPUISES';
    end if;
  else
    update public.users
       set derniere_activite = now()
     where id = v_user
    returning favoris_restants into v_favoris;
  end if;

  return json_build_object('statut', 'ok', 'favoris_restants', v_favoris);
end;
$$;


-- ---------------------------------------------------------------------
-- 5. VUES D'ANALYSE (pour TOI uniquement, dans le SQL Editor / Table Editor)
-- ---------------------------------------------------------------------

-- 5.a Classement des vidéos après la phase 1.
create or replace view public.classement_phase1
with (security_invoker = true) as
select
  v.id,
  v.url,
  v.titre,
  coalesce(sum(x.points), 0)::int                      as total_points,
  count(x.id)::int                                     as nb_votes,
  round(coalesce(avg(x.points), 0)::numeric, 3)        as moyenne_points,
  (count(*) filter (where x.points = 4))::int          as nb_favoris,
  rank() over (order by coalesce(sum(x.points), 0) desc) as rang
from public.videos v
left join public.votes x on x.video_id = v.id
where v.actif
group by v.id;

-- 5.b Suivi des participants (qui a fini ? combien de favoris utilisés ?).
create or replace view public.suivi_utilisateurs
with (security_invoker = true) as
select
  u.code_reprise,
  count(x.id)::int          as nb_votes,
  (20 - u.favoris_restants) as favoris_utilises,
  u.created_at,
  u.derniere_activite
from public.users u
left join public.votes x on x.user_id = u.id
group by u.id
order by u.derniere_activite desc;


-- ---------------------------------------------------------------------
-- 6. DROITS D'ACCÈS
--    On retire tout au rôle "anon" (= visiteur du site), puis on rouvre
--    uniquement les 4 fonctions publiques.
-- ---------------------------------------------------------------------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

grant execute on function public.creer_session()                          to anon;
grant execute on function public.reprendre_session(text)                  to anon;
grant execute on function public.tirer_videos(text, int, bigint[])        to anon;
grant execute on function public.enregistrer_vote(text, bigint, int)      to anon;

-- Force l'API Supabase à reconnaître immédiatement les nouvelles fonctions.
notify pgrst, 'reload schema';
