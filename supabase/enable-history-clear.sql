-- Allow each signed-in member to clear only their own activity.
drop policy if exists "Members can delete their own activity" on public.activity;

create policy "Members can delete their own activity"
on public.activity for delete
to authenticated
using (actor_id = (select auth.uid()));

grant select, delete on public.activity to authenticated;
