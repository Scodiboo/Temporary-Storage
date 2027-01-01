-- HOTSPOT SHARE DATABASE

create extension if not exists pgcrypto;

-- User profiles
create table if not exists public.profiles (
    id uuid primary key references auth.users(id) on delete cascade,
    display_name text not null default 'Member',
    role text not null default 'member'
        check (role in ('member', 'admin')),
    created_at timestamptz not null default now()
);

-- Shared folders
create table if not exists public.shared_folders (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users(id) on delete cascade,
    parent_id uuid references public.shared_folders(id) on delete cascade,
    name text not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default (now() + interval '48 hours')
);

-- Shared files
create table if not exists public.shared_files (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users(id) on delete cascade,
    folder_id uuid references public.shared_folders(id) on delete cascade,
    name text not null,
    storage_path text not null unique,
    size bigint not null default 0 check (size >= 0),
    mime_type text,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default (now() + interval '48 hours')
);

-- Recent activity
create table if not exists public.activity (
    id uuid primary key default gen_random_uuid(),
    actor_id uuid references auth.users(id) on delete set null,
    action text not null,
    item_type text not null,
    item_id uuid,
    item_name text not null,
    created_at timestamptz not null default now()
);

create index if not exists shared_files_folder_idx
    on public.shared_files(folder_id);

create index if not exists shared_files_expiry_idx
    on public.shared_files(expires_at);

create index if not exists shared_folders_expiry_idx
    on public.shared_folders(expires_at);

create index if not exists activity_created_idx
    on public.activity(created_at desc);

-- Automatically create a profile when someone registers
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    insert into public.profiles (id, display_name)
    values (
        new.id,
        coalesce(
            nullif(new.raw_user_meta_data->>'display_name', ''),
            split_part(new.email, '@', 1),
            'Member'
        )
    );
    return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
after insert on auth.users
for each row execute procedure public.handle_new_user();

-- Check administrator status safely
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1 from public.profiles
        where id = (select auth.uid()) and role = 'admin'
    );
$$;

-- Record activity automatically
create or replace function public.log_shared_activity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    v_owner uuid;
    v_id uuid;
    v_name text;
    v_action text;
    v_type text;
begin
    v_type := case
        when tg_table_name = 'shared_files' then 'file'
        else 'folder'
    end;

    if tg_op = 'DELETE' then
        v_owner := old.owner_id;
        v_id := old.id;
        v_name := old.name;
        v_action := 'delete';
    elsif tg_op = 'UPDATE' then
        v_owner := new.owner_id;
        v_id := new.id;
        v_name := new.name;
        if old.name is distinct from new.name then
            v_action := 'rename';
        else
            return new;
        end if;
    else
        v_owner := new.owner_id;
        v_id := new.id;
        v_name := new.name;
        v_action := case
            when v_type = 'file' then 'upload'
            else 'create_folder'
        end;
    end if;

    insert into public.activity
        (actor_id, action, item_type, item_id, item_name)
    values (v_owner, v_action, v_type, v_id, v_name);

    if tg_op = 'DELETE' then
        return old;
    end if;
    return new;
end;
$$;

drop trigger if exists shared_files_activity on public.shared_files;
create trigger shared_files_activity
after insert or update or delete on public.shared_files
for each row execute procedure public.log_shared_activity();

drop trigger if exists shared_folders_activity on public.shared_folders;
create trigger shared_folders_activity
after insert or update or delete on public.shared_folders
for each row execute procedure public.log_shared_activity();

-- Refresh expiration of a folder and all its parent folders
create or replace function public.refresh_folder_expiration()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    v_folder uuid;
begin
    v_folder := new.folder_id;

    if v_folder is not null then
        with recursive parents(id, parent_id) as (
            select id, parent_id
            from public.shared_folders
            where id = v_folder

            union all

            select f.id, f.parent_id
            from public.shared_folders f
            join parents p on f.id = p.parent_id
        )
        update public.shared_folders
        set expires_at = now() + interval '48 hours'
        where id in (select id from parents);
    end if;

    return new;
end;
$$;

drop trigger if exists refresh_folder_after_upload
on public.shared_files;

create trigger refresh_folder_after_upload
after insert on public.shared_files
for each row execute procedure public.refresh_folder_expiration();

-- Enable row-level security
alter table public.profiles enable row level security;
alter table public.shared_folders enable row level security;
alter table public.shared_files enable row level security;
alter table public.activity enable row level security;

-- Profiles
drop policy if exists "Members can view profiles" on public.profiles;
create policy "Members can view profiles"
on public.profiles for select
to authenticated
using (true);

-- Folders
drop policy if exists "Members can view shared folders" on public.shared_folders;
create policy "Members can view shared folders"
on public.shared_folders for select
to authenticated
using (true);

drop policy if exists "Members can create their folders" on public.shared_folders;
create policy "Members can create their folders"
on public.shared_folders for insert
to authenticated
with check (owner_id = (select auth.uid()));

drop policy if exists "Owners or admins can update folders" on public.shared_folders;
create policy "Owners or admins can update folders"
on public.shared_folders for update
to authenticated
using (owner_id = (select auth.uid()) or (select public.is_admin()))
with check (owner_id = (select auth.uid()) or (select public.is_admin()));

drop policy if exists "Owners or admins can delete folders" on public.shared_folders;
create policy "Owners or admins can delete folders"
on public.shared_folders for delete
to authenticated
using (owner_id = (select auth.uid()) or (select public.is_admin()));

-- Files
drop policy if exists "Members can view shared files" on public.shared_files;
create policy "Members can view shared files"
on public.shared_files for select
to authenticated
using (true);

drop policy if exists "Members can upload their files" on public.shared_files;
create policy "Members can upload their files"
on public.shared_files for insert
to authenticated
with check (owner_id = (select auth.uid()));

drop policy if exists "Owners or admins can update files" on public.shared_files;
create policy "Owners or admins can update files"
on public.shared_files for update
to authenticated
using (owner_id = (select auth.uid()) or (select public.is_admin()))
with check (owner_id = (select auth.uid()) or (select public.is_admin()));

drop policy if exists "Owners or admins can delete files" on public.shared_files;
create policy "Owners or admins can delete files"
on public.shared_files for delete
to authenticated
using (owner_id = (select auth.uid()) or (select public.is_admin()));

-- Activity
drop policy if exists "Members can view activity" on public.activity;
create policy "Members can view activity"
on public.activity for select
to authenticated
using (true);

drop policy if exists "Members can delete their own activity" on public.activity;
create policy "Members can delete their own activity"
on public.activity for delete
to authenticated
using (actor_id = (select auth.uid()));

-- Explicit Data API permissions; RLS still controls access
grant usage on schema public to authenticated;
grant select on public.profiles to authenticated;
grant select, insert, update, delete
on public.shared_folders, public.shared_files to authenticated;
grant select, delete on public.activity to authenticated;
grant execute on function public.is_admin() to authenticated;

-- Private file bucket
insert into storage.buckets (id, name, public, file_size_limit)
values ('shared-files', 'shared-files', false, 524288000)
on conflict (id) do update
set public = false, file_size_limit = 524288000;

-- All signed-in members may download shared files
drop policy if exists "Members can read shared objects" on storage.objects;
create policy "Members can read shared objects"
on storage.objects for select
to authenticated
using (bucket_id = 'shared-files');

-- Uploads must be inside the uploader's own folder
drop policy if exists "Members can upload own objects" on storage.objects;
create policy "Members can upload own objects"
on storage.objects for insert
to authenticated
with check (
    bucket_id = 'shared-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
);

-- Only owners or admins can modify stored objects
drop policy if exists "Owners or admins can update objects" on storage.objects;
create policy "Owners or admins can update objects"
on storage.objects for update
to authenticated
using (
    bucket_id = 'shared-files'
    and (
        (storage.foldername(name))[1] = (select auth.uid())::text
        or (select public.is_admin())
    )
)
with check (
    bucket_id = 'shared-files'
    and (
        (storage.foldername(name))[1] = (select auth.uid())::text
        or (select public.is_admin())
    )
);

drop policy if exists "Owners or admins can delete objects" on storage.objects;
create policy "Owners or admins can delete objects"
on storage.objects for delete
to authenticated
using (
    bucket_id = 'shared-files'
    and (
        (storage.foldername(name))[1] = (select auth.uid())::text
        or (select public.is_admin())
    )
);

-- Enable realtime updates
do $$
begin
    alter publication supabase_realtime add table
        public.shared_files,
        public.shared_folders,
        public.activity;
exception
    when duplicate_object then null;
end;
$$;
