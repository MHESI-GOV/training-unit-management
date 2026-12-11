import type { ClassRow } from "./class-list";

// Shared by /unit/classes and the staff unit sheet (/admin/units/[unitId]/classes), which render
// the same ClassList.
export const CLASS_ROW_SELECT =
  "class_id, batch_code, name, status, start_date, end_date, fiscal_year, schedule_time, seat_count, courses(name), lead:instructors!classes_lead_instructor_id_fkey(name), enrollments(status, learners(assessment_results(standard_type, result))), class_instructors(count)";

type RawClass = {
  class_id: string;
  batch_code: string | null;
  name: string | null;
  status: string;
  start_date: string;
  end_date: string;
  fiscal_year: number | null;
  schedule_time: string | null;
  seat_count: number;
  courses: { name: string } | null;
  lead: unknown;
  enrollments: { status: string; learners: { assessment_results: { standard_type: string; result: string }[] | null } | null }[] | null;
  class_instructors: unknown;
};

export function toClassRow(c: RawClass): ClassRow {
  // Same three results as the "ผลการเรียน" table on the class page, counted over learners who
  // haven't withdrawn. Standards belong to the learner (not the class), as on that page.
  const active = (c.enrollments ?? []).filter((e) => e.status !== "withdrawn");
  const passed = (std: string) =>
    active.filter((e) => (e.learners?.assessment_results ?? []).some((a) => a.standard_type === std && a.result === "passed")).length;
  return {
    class_id: c.class_id,
    batch_code: c.batch_code,
    name: c.name,
    course_name: c.courses?.name ?? "—",
    status: c.status,
    start_date: c.start_date,
    end_date: c.end_date,
    fiscal_year: c.fiscal_year,
    schedule_time: c.schedule_time,
    seat_count: c.seat_count,
    learner_count: active.length,
    course_pass_count: active.filter((e) => e.status === "completed").length,
    level4_count: passed("professional_qualification"),
    dsd_l1_pass_count: passed("dsd_l1"),
    food_contact_pass_count: passed("anamai_food_contact"),
    instructor_count: (c.class_instructors as { count: number }[] | null)?.[0]?.count ?? 0,
    lead_instructor_name: (c.lead as { name: string } | null)?.name ?? null,
  };
}
