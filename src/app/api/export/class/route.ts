import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { byteaHexToBuffer, decryptNationalId, maskNationalId } from "@/lib/crypto/national-id";
import { buildXlsxWorkbook } from "@/lib/xlsx-template";
import { fetchUnitCode } from "@/lib/unit-code";
import { studentCode, classCode, teacherCode } from "@/lib/id-codes";
import {
  GENDER_LABEL,
  CLASS_MODE_LABEL,
  INSTRUCTOR_TESTER_STATUS_LABEL,
  ASSESSMENT_STANDARD_LABEL,
  ASSESSMENT_STANDARD_OPTIONS,
  ASSESSMENT_RESULT_LABEL,
} from "@/lib/labels";
import { computeAge } from "@/lib/age";
import { classStatusDisplay } from "@/lib/class-status";
import { learnerStatusDisplay } from "@/lib/learner-status";
import { formatThaiDate, formatThaiDateTime } from "@/lib/date-format";
import { formatPhone } from "@/lib/phone";

// Export one class (the "ส่งออกข้อมูลชั้นเรียน" button on a class page) as an Excel workbook with
// three sheets: class info + summary, instructors, learners with results. Access matches
// /api/export/learners:
//   Web Master / Central Staff → any class, full national ID
//   Unit Coordinator            → own unit's classes only, national ID masked
//   anyone else                 → 403
// Body: { class_id }.

function safeFileName(s: string): string {
  return s.replace(/[\\/:*?"<>|\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("unauthorized", { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, unit_scope")
    .eq("id", user.id)
    .maybeSingle();

  const isStaff = profile?.role === "web_master" || profile?.role === "central_staff";
  const isCoordinator = profile?.role === "unit_coordinator" && !!profile.unit_scope;
  if (!isStaff && !isCoordinator) return new Response("forbidden", { status: 403 });

  let classId = "";
  try {
    classId = String(((await request.json()) as { class_id?: string }).class_id ?? "");
  } catch {
    classId = "";
  }
  if (!classId) return new Response("class_id required", { status: 400 });

  const { data: cls, error } = await supabase
    .from("classes")
    .select(
      "class_id, unit_id, batch_code, name, start_date, end_date, fiscal_year, schedule_time, seat_count, mode, location, note, external_ref, created_at, lead_instructor_id, courses(name), training_units(name)",
    )
    .eq("class_id", classId)
    .maybeSingle();
  if (error) return new Response(error.message, { status: 500 });
  // A coordinator only gets their own unit's class (RLS is the backstop; this is the explicit check).
  if (!cls || (!isStaff && cls.unit_id !== profile!.unit_scope)) return new Response("not found", { status: 404 });

  const [{ data: ciRows }, { data: enrollments }, unitCodeInfo] = await Promise.all([
    supabase
      .from("class_instructors")
      .select("role_in_class, instructors(instructor_id, instructor_seq, name, gender, phone, email, affiliation, passed_ttt, tester_status)")
      .eq("class_id", classId),
    supabase
      .from("enrollments")
      .select(
        "status, applied_at, certification_records(certified_at, certificate_ref), learners!inner(learner_seq, first_name, last_name, national_id_encrypted, gender, birth_date, occupation, phone, email, address, assessment_results(standard_type, result, tested_at))",
      )
      .eq("class_id", classId),
    fetchUnitCode(supabase, cls.unit_id),
  ]);
  const uCode = unitCodeInfo.code;

  // ---- Learners sheet ----
  const learnerList = [...(enrollments ?? [])].sort((a, b) => (a.learners!.learner_seq ?? 0) - (b.learners!.learner_seq ?? 0));
  const standards: string[] = [...ASSESSMENT_STANDARD_OPTIONS];
  for (const e of learnerList) {
    for (const a of e.learners!.assessment_results ?? []) if (!standards.includes(a.standard_type)) standards.push(a.standard_type);
  }
  const passedCount = new Map<string, number>();

  const learnerHeaders = [
    "ลำดับ",
    "รหัสผู้เรียน",
    "ชื่อ",
    "นามสกุล",
    "เลขบัตรประชาชน",
    "เพศ",
    "วันเกิด",
    "อายุ",
    "อาชีพ",
    "เบอร์โทร",
    "อีเมล",
    "ที่อยู่",
    "วันที่ลงทะเบียน",
    "สถานะการเรียน",
    "วันที่ได้รับวุฒิบัตร",
    "เลขที่วุฒิบัตร",
    ...standards.flatMap((s) => [ASSESSMENT_STANDARD_LABEL[s] ?? s, `${ASSESSMENT_STANDARD_LABEL[s] ?? s} — วันที่ทดสอบ`]),
  ];
  const learnerRows = learnerList.map((e, i) => {
    const l = e.learners!;
    const fullId = decryptNationalId(byteaHexToBuffer(l.national_id_encrypted as unknown as string));
    const age = computeAge(l.birth_date);
    const cert = e.certification_records ?? null;
    const standardCells = standards.flatMap((s) => {
      const results = (l.assessment_results ?? []).filter((a) => a.standard_type === s);
      const pick =
        results.find((a) => a.result === "passed") ??
        [...results].sort((a, b) => (b.tested_at ?? "").localeCompare(a.tested_at ?? ""))[0];
      if (pick?.result === "passed") passedCount.set(s, (passedCount.get(s) ?? 0) + 1);
      return pick ? [ASSESSMENT_RESULT_LABEL[pick.result] ?? pick.result, formatThaiDate(pick.tested_at, "")] : ["", ""];
    });
    return [
      i + 1,
      studentCode(uCode, l.learner_seq) ?? "",
      l.first_name,
      l.last_name,
      isStaff ? fullId : maskNationalId(fullId),
      l.gender ? GENDER_LABEL[l.gender] ?? l.gender : "",
      formatThaiDate(l.birth_date, ""),
      age === null ? "" : age,
      l.occupation ?? "",
      formatPhone(l.phone),
      l.email ?? "",
      l.address ?? "",
      formatThaiDate(e.applied_at, ""),
      learnerStatusDisplay(e.status, cls.end_date).label,
      formatThaiDate(cert?.certified_at ?? null, ""),
      cert?.certificate_ref ?? "",
      ...standardCells,
    ];
  });

  // ---- Instructors sheet ----
  const instructors = (ciRows ?? [])
    .filter((r) => r.instructors)
    .map((r) => ({ ...r.instructors!, role_in_class: r.role_in_class }))
    .sort((a, b) => Number(b.instructor_id === cls.lead_instructor_id) - Number(a.instructor_id === cls.lead_instructor_id));
  const instructorHeaders = ["ลำดับ", "รหัสผู้สอน", "ชื่อ-นามสกุล", "บทบาทในชั้นเรียน", "หัวหน้าผู้สอน", "เพศ", "เบอร์โทร", "อีเมล", "สังกัด", "ผ่าน TTT", "สถานะผู้ทดสอบ"];
  const instructorRows = instructors.map((t, i) => [
    i + 1,
    teacherCode(uCode, t.instructor_seq) ?? "",
    t.name ?? "",
    t.role_in_class ?? "",
    t.instructor_id === cls.lead_instructor_id ? "ใช่" : "",
    t.gender ? GENDER_LABEL[t.gender] ?? t.gender : "",
    formatPhone(t.phone),
    t.email ?? "",
    t.affiliation ?? "",
    t.passed_ttt ? "ผ่าน" : "ไม่ผ่าน/ยังไม่ผ่าน",
    INSTRUCTOR_TESTER_STATUS_LABEL[t.tester_status] ?? t.tester_status ?? "",
  ]);

  // ---- Class info sheet (field / value) ----
  const active = learnerList.filter((e) => e.status !== "withdrawn");
  const leadName = instructors.find((t) => t.instructor_id === cls.lead_instructor_id)?.name ?? "";
  const info: (string | number | null)[][] = [
    ["หน่วยฝึกอบรม", cls.training_units?.name ?? ""],
    ["รหัสหน่วยฝึกอบรม", uCode ?? ""],
    ["รหัสชั้นเรียน", classCode(uCode, cls.batch_code) ?? cls.batch_code ?? ""],
    ["รหัสรุ่น", cls.batch_code ?? ""],
    ["หลักสูตร", cls.courses?.name ?? ""],
    ["ชื่อรุ่น", cls.name ?? ""],
    ["ปีงบประมาณ", cls.fiscal_year ?? ""],
    ["วันเริ่มต้น", formatThaiDate(cls.start_date, "")],
    ["วันสิ้นสุด", formatThaiDate(cls.end_date, "")],
    ["เวลาเรียน", cls.schedule_time ?? ""],
    ["รูปแบบการเรียน", cls.mode ? CLASS_MODE_LABEL[cls.mode] ?? cls.mode : ""],
    ["สถานที่/ห้องเรียน", cls.location ?? ""],
    ["สถานะชั้นเรียน", classStatusDisplay(cls.start_date, cls.end_date).label],
    ["หัวหน้าผู้สอน", leadName],
    ["จำนวนผู้สอน", instructors.length],
    ["จำนวนที่รองรับ", cls.seat_count],
    ["จำนวนผู้เรียน (ไม่รวมผู้ถอนตัว)", active.length],
    ["จำนวนผู้ถอนตัว", learnerList.length - active.length],
    ["จำนวนผู้จบหลักสูตร", learnerList.filter((e) => e.status === "completed").length],
    ...standards.map((s) => [`ผ่าน${ASSESSMENT_STANDARD_LABEL[s] ?? s}`, passedCount.get(s) ?? 0]),
    ["หมายเหตุ", cls.note ?? ""],
    ["รหัสอ้างอิงเดิม", cls.external_ref ?? ""],
    ["วันที่สร้างชั้นเรียน", formatThaiDateTime(cls.created_at, "")],
    ["วันที่ส่งออก", formatThaiDateTime(new Date().toISOString(), "")],
  ];

  const xlsx = await buildXlsxWorkbook([
    { name: "ข้อมูลชั้นเรียน", headers: ["หัวข้อ", "ข้อมูล"], rows: info, textColumns: [1] },
    { name: "ผู้สอน", headers: instructorHeaders, rows: instructorRows, textColumns: [1, 6] },
    {
      name: "ผู้เรียน",
      headers: learnerHeaders,
      rows: learnerRows,
      textColumns: ["รหัสผู้เรียน", "เลขบัตรประชาชน", "เบอร์โทร", "เลขที่วุฒิบัตร"].map((h) => learnerHeaders.indexOf(h)),
    },
  ]);

  // Service role so the log row is written for every role (see /api/export/learners).
  await createAdminClient().from("audit_log").insert({
    actor_user_id: user.id,
    action: "export_class",
    entity_type: "class",
    record_id: classId,
    changed_fields: [
      `${learnerRows.length} learners`,
      `${instructorRows.length} instructors`,
      isStaff ? "national_id:full" : "national_id:masked",
    ],
  });

  // e.g. "ชั้นเรียน B001 อาหารไทย_วิทยาลัย….xlsx"
  const fileName = `${safeFileName(`ชั้นเรียน ${cls.batch_code ?? ""} ${cls.courses?.name ?? ""}_${cls.training_units?.name ?? ""}`)}.xlsx`;
  const asciiFallback = `class_${safeFileName(cls.batch_code ?? classId).replace(/[^\x20-\x7e]/g, "_")}.xlsx`;

  return new Response(xlsx as BodyInit, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  });
}
