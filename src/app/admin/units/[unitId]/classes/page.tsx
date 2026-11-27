import { createClient } from "@/lib/supabase/server";
import { getOpenedRounds, getUnitConfirmedRounds } from "@/lib/participation";
import { ClassList, type ClassRow } from "@/app/unit/classes/class-list";
import { CLASS_ROW_SELECT, toClassRow } from "@/app/unit/classes/class-rows";

export default async function UnitSheetClasses({
  params,
}: {
  params: Promise<{ unitId: string }>;
}) {
  const { unitId } = await params;
  const supabase = await createClient();

  const [{ data: courses }, { data: instructors }, { data: classes }, confirmedRounds, openedRounds] = await Promise.all([
    supabase.from("courses").select("course_id, name").order("name"),
    supabase.from("instructors").select("instructor_id, name").eq("unit_id", unitId).order("name"),
    supabase
      .from("classes")
      .select(CLASS_ROW_SELECT)
      .eq("unit_id", unitId)
      .order("batch_code", { ascending: true }),
    getUnitConfirmedRounds(supabase, unitId),
    getOpenedRounds(supabase),
  ]);

  const rows: ClassRow[] = (classes ?? []).map(toClassRow);

  return (
    <ClassList
      unitId={unitId}
      isStaff
      courses={courses ?? []}
      instructors={(instructors ?? []).map((i) => ({ instructor_id: i.instructor_id, name: i.name ?? "" }))}
      classes={rows}
      confirmedRounds={confirmedRounds}
      openedRounds={openedRounds}
    />
  );
}
