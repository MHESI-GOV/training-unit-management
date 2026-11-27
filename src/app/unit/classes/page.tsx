import Link from "next/link";
import { resolvePageUnit } from "@/lib/auth/resolve-unit";
import { createClient } from "@/lib/supabase/server";
import { getOpenedRounds, getUnitConfirmedRounds } from "@/lib/participation";
import { AppShell } from "@/components/layout/AppShell";
import { ClassList, type ClassRow } from "./class-list";
import { CLASS_ROW_SELECT, toClassRow } from "./class-rows";

export default async function UnitClassesPage({
  searchParams,
}: {
  searchParams: Promise<{ unit_id?: string }>;
}) {
  const { unit_id } = await searchParams;
  const { unitId, isStaff, profile } = await resolvePageUnit(unit_id);

  const supabase = await createClient();

  const [{ data: courses }, { data: instructors }, { data: classes }, confirmedRounds, openedRounds, { data: unit }] = await Promise.all([
    supabase.from("courses").select("course_id, name").order("name"),
    supabase.from("instructors").select("instructor_id, name").eq("unit_id", unitId).order("name"),
    supabase
      .from("classes")
      .select(CLASS_ROW_SELECT)
      .eq("unit_id", unitId)
      .order("batch_code", { ascending: true }),
    getUnitConfirmedRounds(supabase, unitId),
    getOpenedRounds(supabase),
    supabase.from("training_units").select("name").eq("unit_id", unitId).maybeSingle(),
  ]);

  const rows: ClassRow[] = (classes ?? []).map(toClassRow);

  return (
    <AppShell
      profile={profile}
      active="classes"
      eyebrow="จัดการชั้นเรียน"
      title="จัดการชั้นเรียน (Class)"
      unitName={unit?.name ?? null}
    >
      {isStaff && (
        <p style={{ marginBottom: 14 }}>
          {/* Staff came here from this unit's sheet, so go back to its profile, not the unit picker. */}
          <Link href={`/admin/units/${unitId}/profile`}>← กลับไปโปรไฟล์หน่วย{unit?.name ? ` ${unit.name}` : ""}</Link>
        </p>
      )}
      <ClassList
        unitId={unitId}
        isStaff={isStaff}
        courses={courses ?? []}
        instructors={(instructors ?? []).map((i) => ({ instructor_id: i.instructor_id, name: i.name ?? "" }))}
        classes={rows}
        confirmedRounds={confirmedRounds}
        openedRounds={openedRounds}
      />
    </AppShell>
  );
}
