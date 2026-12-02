-- Dashboard results follow the class's fiscal year (2026-12-02).
-- 1) Certificate counts were filtered by tested_at, which is the recording date when results are
--    ticked in a class, so results of FY2569 classes recorded after 1 Oct vanished from FY2569.
-- 2) The level 4 certificate card now counts learners who passed the course.
-- 3) tested_at no longer adds years to the dashboard year list.
-- Signatures are unchanged. The rest of get_dashboard_overview is identical to 20261029110000.

create or replace function public.get_dashboard_overview(
  p_unit_id uuid default null,
  p_fiscal_year int default null,
  p_region text default null,
  p_unit_type text default null,
  p_testing_center text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_role public.user_role; v_exec boolean; v_t constant int := 5;
  v_units uuid[];
  v_by_year boolean; v_fy int;
  v_total_units bigint; v_total_learners bigint;
  v_units_by_region jsonb; v_units_by_type jsonb; v_units_by_tc jsonb; v_learners_by_region jsonb;
  v_cert_anamai_contact bigint; v_cert_professional_q bigint; v_cert_dsd_l1 bigint;
  v_status_in_progress bigint; v_status_finished bigint; v_status_withdrawn bigint;
  v_pins jsonb; v_latest_units jsonb;
  v_part_fy int; v_part_open boolean; v_active_units bigint; v_part_total bigint;
begin
  if auth.uid() is not null then select role into v_role from public.profiles where id = auth.uid(); end if;
  v_exec := (v_role is null or v_role = 'executive');
  v_units := public._dashboard_scope_units(p_unit_id, p_region, p_unit_type, p_fiscal_year, p_testing_center);
  v_by_year := p_fiscal_year is not null; v_fy := p_fiscal_year;

  select count(*) into v_total_units from public.training_units u where u.unit_id = any(v_units);

  select coalesce(jsonb_object_agg(r.region, coalesce(c.cnt, 0)), '{}'::jsonb) into v_units_by_region
  from (select unnest(enum_range(null::public.region_type))::text as region) r
  left join (
    select u.region::text as region, count(*) as cnt from public.training_units u
    where u.unit_id = any(v_units) group by u.region
  ) c on c.region = r.region;

  select coalesce(jsonb_object_agg(t.type, coalesce(c.cnt, 0)), '{}'::jsonb) into v_units_by_type
  from (select unnest(enum_range(null::public.unit_type))::text as type) t
  left join (
    select u.type::text as type, count(*) as cnt from public.training_units u
    where u.unit_id = any(v_units) group by u.type
  ) c on c.type = t.type;

  -- Testing-center split (org-level unit counts, no PII — never suppressed)
  select jsonb_build_object(
           'yes', count(*) filter (where tp.is_food_testing_center is true),
           'no',  count(*) filter (where tp.is_food_testing_center is distinct from true))
  into v_units_by_tc
  from public.training_units u
  left join public.training_unit_profiles tp on tp.unit_id = u.unit_id
  where u.unit_id = any(v_units);

  -- Learners (by-year: enrolled in a class BOUND to that fiscal year)
  if v_by_year then
    select count(distinct l.learner_id) into v_total_learners
    from public.learners l
    join public.enrollments e on e.learner_id = l.learner_id
    join public.classes cl on cl.class_id = e.class_id
    where l.unit_id = any(v_units) and cl.fiscal_year = v_fy;
  else
    select count(*) into v_total_learners from public.learners l where l.unit_id = any(v_units);
  end if;
  if v_exec and v_total_learners > 0 and v_total_learners < v_t then v_total_learners := null; end if;

  if v_by_year then
    select coalesce(jsonb_object_agg(r.region,
             case when v_exec and coalesce(c.cnt,0) > 0 and coalesce(c.cnt,0) < v_t then null else coalesce(c.cnt,0) end), '{}'::jsonb)
    into v_learners_by_region
    from (select unnest(enum_range(null::public.region_type))::text as region) r
    left join (
      select u.region::text as region, count(distinct l.learner_id) as cnt
      from public.training_units u
      join public.learners l on l.unit_id = u.unit_id
      join public.enrollments e on e.learner_id = l.learner_id
      join public.classes cl on cl.class_id = e.class_id
      where u.unit_id = any(v_units) and cl.fiscal_year = v_fy
      group by u.region
    ) c on c.region = r.region;
  else
    select coalesce(jsonb_object_agg(r.region,
             case when v_exec and coalesce(c.cnt,0) > 0 and coalesce(c.cnt,0) < v_t then null else coalesce(c.cnt,0) end), '{}'::jsonb)
    into v_learners_by_region
    from (select unnest(enum_range(null::public.region_type))::text as region) r
    left join (
      select u.region::text as region, count(l.learner_id) as cnt
      from public.training_units u
      left join public.learners l on l.unit_id = u.unit_id
      where u.unit_id = any(v_units) group by u.region
    ) c on c.region = r.region;
  end if;

  -- Certificates (by-year: learner enrolled in a class BOUND to that fiscal year, same rule as the
  -- learner count; tested_at is not used because it defaults to the day the result was recorded)
  select count(distinct ar.learner_id) into v_cert_anamai_contact
  from public.assessment_results ar join public.learners l on l.learner_id = ar.learner_id
  where ar.standard_type = 'anamai_food_contact' and ar.result = 'passed' and l.unit_id = any(v_units)
    and (not v_by_year or exists (
      select 1 from public.enrollments e join public.classes cl on cl.class_id = e.class_id
      where e.learner_id = l.learner_id and cl.fiscal_year = v_fy));
  select count(distinct ar.learner_id) into v_cert_dsd_l1
  from public.assessment_results ar join public.learners l on l.learner_id = ar.learner_id
  where ar.standard_type = 'dsd_l1' and ar.result = 'passed' and l.unit_id = any(v_units)
    and (not v_by_year or exists (
      select 1 from public.enrollments e join public.classes cl on cl.class_id = e.class_id
      where e.learner_id = l.learner_id and cl.fiscal_year = v_fy));
  -- Level 4 certificate = passed the course (enrollment completed), or an imported
  -- professional_qualification pass. Each learner counts once.
  select count(*) into v_cert_professional_q
  from public.learners l
  where l.unit_id = any(v_units)
    and (
      exists (
        select 1 from public.enrollments e join public.classes cl on cl.class_id = e.class_id
        where e.learner_id = l.learner_id and e.status = 'completed'
          and (not v_by_year or cl.fiscal_year = v_fy))
      or (
        exists (
          select 1 from public.assessment_results ar
          where ar.learner_id = l.learner_id
            and ar.standard_type = 'professional_qualification' and ar.result = 'passed')
        and (not v_by_year or exists (
          select 1 from public.enrollments e join public.classes cl on cl.class_id = e.class_id
          where e.learner_id = l.learner_id and cl.fiscal_year = v_fy)))
    );

  -- Study status (3 states from class timeline + withdrawn; by-year scoped by classes.fiscal_year)
  select
    count(*) filter (where has_ongoing),
    count(*) filter (where not has_ongoing and has_active),
    count(*) filter (where not has_active)
  into v_status_in_progress, v_status_finished, v_status_withdrawn
  from (
    select l.learner_id,
      bool_or(e.status <> 'withdrawn' and cl.end_date >= current_date) as has_ongoing,
      bool_or(e.status <> 'withdrawn') as has_active
    from public.learners l
    join public.enrollments e on e.learner_id = l.learner_id
    join public.classes cl on cl.class_id = e.class_id
    where l.unit_id = any(v_units)
      and (not v_by_year or cl.fiscal_year = v_fy)
    group by l.learner_id
  ) s;

  if v_exec then
    if v_cert_anamai_contact > 0 and v_cert_anamai_contact < v_t then v_cert_anamai_contact := null; end if;
    if v_cert_professional_q > 0 and v_cert_professional_q < v_t then v_cert_professional_q := null; end if;
    if v_cert_dsd_l1 > 0 and v_cert_dsd_l1 < v_t then v_cert_dsd_l1 := null; end if;
    if v_status_in_progress > 0 and v_status_in_progress < v_t then v_status_in_progress := null; end if;
    if v_status_finished > 0 and v_status_finished < v_t then v_status_finished := null; end if;
    if v_status_withdrawn > 0 and v_status_withdrawn < v_t then v_status_withdrawn := null; end if;
  end if;

  if v_by_year then
    select pr.fiscal_year, (pr.status = 'open') into v_part_fy, v_part_open
    from public.participation_rounds pr where pr.fiscal_year = v_fy;
  else
    select pr.fiscal_year, (pr.status = 'open') into v_part_fy, v_part_open
    from public.participation_rounds pr order by pr.fiscal_year desc limit 1;
  end if;
  if v_part_fy is not null then
    select count(*) filter (where up.status = 'confirmed'), count(*) into v_active_units, v_part_total
    from public.unit_participation up where up.fiscal_year = v_part_fy and up.unit_id = any(v_units);
  else v_active_units := 0; v_part_total := 0; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'unit_id', u.unit_id, 'name', u.name, 'region', u.region::text, 'type', u.type::text,
           'province', p.province_name, 'lat', p.latitude, 'lng', p.longitude)), '[]'::jsonb)
  into v_pins
  from public.training_units u
  join public.training_unit_profiles p on p.unit_id = u.unit_id
  where p.latitude is not null and p.longitude is not null and u.unit_id = any(v_units);

  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_latest_units
  from (
    select jsonb_build_object('unit_id', u.unit_id, 'name', u.name, 'region', u.region::text,
             'type', u.type::text, 'status', u.status::text) as x
    from public.training_units u where u.unit_id = any(v_units)
    order by u.created_at desc limit 6
  ) s;

  return jsonb_build_object(
    'total_units', v_total_units, 'units_by_region', v_units_by_region, 'units_by_type', v_units_by_type,
    'units_by_testing_center', v_units_by_tc,
    'total_learners', v_total_learners, 'learners_by_region', v_learners_by_region,
    'cert_anamai_contact', v_cert_anamai_contact, 'cert_professional_q', v_cert_professional_q, 'cert_dsd_l1', v_cert_dsd_l1,
    'status_in_progress', v_status_in_progress, 'status_finished', v_status_finished, 'status_withdrawn', v_status_withdrawn,
    'participation_fiscal_year', v_part_fy, 'participation_round_open', v_part_open,
    'active_units', v_active_units, 'participation_total', v_part_total,
    'pins', v_pins, 'latest_units', v_latest_units
  );
end $$;

create or replace function public.get_dashboard_fiscal_years()
returns int[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(fy order by fy desc), '{}'::int[])
  from (
    select fiscal_year as fy from public.participation_rounds where fiscal_year is not null
    union
    select fiscal_year from public.classes where fiscal_year is not null
  ) t;
$$;
