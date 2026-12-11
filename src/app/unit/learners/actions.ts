"use server";

import { revalidatePath } from "next/cache";
import { isValidIsoDate, isoDateInThailand } from "@/lib/date-format";
import { resolveActionUnit } from "@/lib/auth/resolve-unit";
import { createClient } from "@/lib/supabase/server";
import {
  encryptNationalId,
  hashNationalId,
  bufferToByteaHex,
  byteaHexToBuffer,
  decryptNationalId,
} from "@/lib/crypto/national-id";
import { learnerStatusDisplay } from "@/lib/learner-status";
import { ASSESSMENT_STANDARD_OPTIONS } from "@/lib/labels";
import { normalizePhone } from "@/lib/phone";
import type { Database } from "@/lib/supabase/database.types";

type AssessmentStandard = Database["public"]["Enums"]["assessment_standard"];
type AssessmentResultValue = Database["public"]["Enums"]["assessment_result_enum"];

export type LearnerFormState = { error?: string; success?: string };

const NATIONAL_ID_RE = /^\d{13}$/;
// null when fine. Gregorian "YYYY-MM-DD" is what the date field submits.
function birthDateError(birthDate: string | null): string | null {
  if (!birthDate) return null;
  if (!isValidIsoDate(birthDate)) return "วันเกิดไม่ถูกต้อง";
  if (birthDate > isoDateInThailand()) return "วันเกิดต้องไม่เกินวันนี้";
  return null;
}

type Gender = "male" | "female";
function parseGender(v: string | null): Gender | null {
  return v === "male" || v === "female" ? v : null;
}

export async function createLearner(
  _prev: LearnerFormState,
  formData: FormData,
): Promise<LearnerFormState> {
  const { unitId, profile } = await resolveActionUnit(formData.get("unit_id")?.toString());

  const firstName = String(formData.get("first_name") ?? "").trim();
  const lastName = String(formData.get("last_name") ?? "").trim();
  const nationalId = String(formData.get("national_id") ?? "").trim();
  const gender = parseGender(formData.get("gender")?.toString() ?? null);
  const occupation = String(formData.get("occupation") ?? "").trim() || null;
  const phoneN = normalizePhone(formData.get("phone")?.toString());
  if (phoneN.error) return { error: phoneN.error };
  const phone = phoneN.value;
  const email = String(formData.get("email") ?? "").trim() || null;
  const address = String(formData.get("address") ?? "").trim() || null;
  const birthDate = String(formData.get("birth_date") ?? "").trim() || null;
  // When a learner is added from a class context the enrollment is mandatory — the
  // learner is recorded "into that class", not standalone (per the class-centric flow).
  const classId = String(formData.get("class_id") ?? "").trim() || null;

  if (!firstName || !lastName) return { error: "กรุณากรอกชื่อ-นามสกุล" };
  if (!NATIONAL_ID_RE.test(nationalId)) {
    return { error: "เลขบัตรประชาชนต้องเป็นตัวเลข 13 หลัก" };
  }
  const birthError = birthDateError(birthDate);
  if (birthError) return { error: birthError };

  const supabase = await createClient();

  // If recording into a class, verify it belongs to this unit and check eligibility up front
  // for a readable message (the enforce_enrollment_eligibility trigger is still the hard backstop).
  let courseId: string | null = null;
  if (classId) {
    const { data: cls } = await supabase
      .from("classes")
      .select("course_id")
      .eq("class_id", classId)
      .eq("unit_id", unitId)
      .maybeSingle();
    if (!cls) return { error: "ไม่พบรุ่นฝึกอบรมนี้ในหน่วยของคุณ" };
    courseId = cls.course_id;

    const { data: eligibility, error: eligErr } = await supabase.rpc("check_learner_eligibility", {
      p_national_id_hash: hashNationalId(nationalId),
      p_course_id: courseId,
    });
    if (eligErr) return { error: `ตรวจสอบสิทธิ์ไม่สำเร็จ: ${eligErr.message}` };
    if (eligibility && eligibility !== "eligible") {
      return { error: ELIGIBILITY_LABEL[eligibility] ?? String(eligibility) };
    }
  }

  const { data: learner, error } = await supabase
    .from("learners")
    .insert({
      first_name: firstName,
      last_name: lastName,
      national_id_encrypted: bufferToByteaHex(encryptNationalId(nationalId)),
      national_id_hash: hashNationalId(nationalId),
      gender,
      occupation,
      phone,
      email,
      address,
      birth_date: birthDate,
      source: "unit_self_entry",
      created_by: profile.id,
      unit_id: unitId,
    })
    .select("learner_id")
    .single();

  if (error || !learner) {
    const duplicate = error?.message.includes("learners_national_id_hash_key");
    return {
      error: duplicate
        ? "เลขบัตรประชาชนนี้มีอยู่ในระบบแล้ว (อาจลงทะเบียนไว้ที่หน่วยอื่น)"
        : `บันทึกไม่สำเร็จ: ${error?.message}`,
    };
  }

  if (classId) {
    const { error: enrollErr } = await supabase
      .from("enrollments")
      .insert({ learner_id: learner.learner_id, class_id: classId });
    if (enrollErr) {
      return {
        error: `บันทึกผู้เรียนแล้ว แต่ลงรุ่นไม่สำเร็จ: ${enrollErr.message}`,
      };
    }
  }

  revalidatePath("/unit/learners");
  revalidatePath("/unit/import");
  return { success: classId ? "บันทึกผู้เรียนและลงรุ่นเรียบร้อยแล้ว" : "บันทึกผู้เรียนเรียบร้อยแล้ว" };
}

export type EnrollFormState = { error?: string; eligibility?: string };

const ELIGIBILITY_LABEL: Record<string, string> = {
  eligible: "มีสิทธิ์เข้าร่วม",
  blocked_already_completed: "ไม่มีสิทธิ์ — เคยสำเร็จหลักสูตรนี้แล้วที่หน่วยใดหน่วยหนึ่ง",
  blocked_disqualified: "ไม่มีสิทธิ์ — เคยลงทะเบียนหลักสูตรนี้แล้วไม่สำเร็จที่หน่วยใดหน่วยหนึ่ง",
};

export async function enrollLearner(
  _prev: EnrollFormState,
  formData: FormData,
): Promise<EnrollFormState> {
  const { unitId } = await resolveActionUnit(formData.get("unit_id")?.toString());

  const learnerId = String(formData.get("learner_id") ?? "");
  const classId = String(formData.get("class_id") ?? "");
  if (!learnerId || !classId) return { error: "กรุณาเลือกผู้เรียนและรุ่นฝึกอบรม" };

  const supabase = await createClient();

  const { data: cls } = await supabase
    .from("classes")
    .select("course_id")
    .eq("class_id", classId)
    .eq("unit_id", unitId)
    .maybeSingle();
  if (!cls) return { error: "ไม่พบรุ่นฝึกอบรมนี้ในหน่วยของคุณ" };

  const { data: learner } = await supabase
    .from("learners")
    .select("national_id_hash")
    .eq("learner_id", learnerId)
    .eq("unit_id", unitId)
    .maybeSingle();
  if (!learner) return { error: "ไม่พบผู้เรียนนี้ในหน่วยของคุณ" };

  // Proactive check for a readable message — enforce_enrollment_eligibility() on the
  // enrollments table is the actual hard backstop (§09 enforcement, can't be bypassed by
  // calling the insert directly), this call just avoids surfacing a raw Postgres exception.
  const { data: eligibility, error: eligErr } = await supabase.rpc("check_learner_eligibility", {
    p_national_id_hash: learner.national_id_hash,
    p_course_id: cls.course_id,
  });
  if (eligErr) return { error: `ตรวจสอบสิทธิ์ไม่สำเร็จ: ${eligErr.message}` };
  if (eligibility !== "eligible") {
    return { eligibility: ELIGIBILITY_LABEL[eligibility ?? ""] ?? eligibility ?? undefined };
  }

  const { error: insertErr } = await supabase.from("enrollments").insert({
    learner_id: learnerId,
    class_id: classId,
  });

  if (insertErr) return { error: `ลงทะเบียนไม่สำเร็จ: ${insertErr.message}` };

  revalidatePath("/unit/learners");
  return { eligibility: ELIGIBILITY_LABEL.eligible };
}

export async function markEnrollmentOutcome(
  unitIdArg: string,
  enrollmentId: string,
  outcome: "completed" | "failed",
) {
  const { unitId } = await resolveActionUnit(unitIdArg);
  const supabase = await createClient();

  const { data: enrollment } = await supabase
    .from("enrollments")
    .select("enrollment_id, learners!inner(unit_id)")
    .eq("enrollment_id", enrollmentId)
    .eq("learners.unit_id", unitId)
    .maybeSingle();
  if (!enrollment) throw new Error("ไม่พบการลงทะเบียนนี้ในหน่วยของคุณ");

  const { error: updateErr } = await supabase
    .from("enrollments")
    .update({ status: outcome })
    .eq("enrollment_id", enrollmentId);
  if (updateErr) throw new Error(updateErr.message);

  if (outcome === "completed") {
    const { error: certErr } = await supabase
      .from("certification_records")
      .insert({ enrollment_id: enrollmentId, certified_at: new Date().toISOString() });
    if (certErr) throw new Error(certErr.message);
  }

  revalidatePath("/unit/learners");
}

export type AssessmentFormState = { error?: string };

export async function recordAssessmentResult(
  _prev: AssessmentFormState,
  formData: FormData,
): Promise<AssessmentFormState> {
  const { unitId, profile } = await resolveActionUnit(formData.get("unit_id")?.toString());

  const learnerId = String(formData.get("learner_id") ?? "");
  const standardType = String(formData.get("standard_type") ?? "") as AssessmentStandard;
  const result = String(formData.get("result") ?? "") as AssessmentResultValue;
  const testedAt = String(formData.get("tested_at") ?? "") || null;
  const evidenceRef = String(formData.get("evidence_ref") ?? "").trim() || null;

  if (!learnerId || !standardType || !result) {
    return { error: "กรุณากรอกข้อมูลให้ครบถ้วน" };
  }
  if (!(ASSESSMENT_STANDARD_OPTIONS as readonly string[]).includes(standardType)) return { error: "มาตรฐานไม่ถูกต้อง" };
  if (testedAt && !isValidIsoDate(testedAt)) return { error: "วันที่ทดสอบไม่ถูกต้อง" };

  const supabase = await createClient();

  // §09 §2 — confirmed_by is normally the Unit Coordinator of the learner's own unit; this
  // also doubles as an ownership check (matches the learner's unit before accepting the insert).
  const { data: learner } = await supabase
    .from("learners")
    .select("learner_id")
    .eq("learner_id", learnerId)
    .eq("unit_id", unitId)
    .maybeSingle();
  if (!learner) return { error: "ไม่พบผู้เรียนนี้ในหน่วยของคุณ" };

  const { error } = await supabase.from("assessment_results").insert({
    learner_id: learnerId,
    standard_type: standardType,
    result,
    tested_at: testedAt,
    evidence_ref: evidenceRef,
    confirmed_by: profile.id,
  });

  if (error) return { error: `บันทึกไม่สำเร็จ: ${error.message}` };

  revalidatePath("/unit/learners");
  return {};
}

// Edit a learner's general info (the pencil-icon action on the learner list). national_id is NOT
// editable here — it is the system-wide eligibility key; changing it would break the dedup/anti-
// re-enrollment guarantees, so it stays immutable (view-only, masked + reveal) after creation.
export async function updateLearner(
  _prev: LearnerFormState,
  formData: FormData,
): Promise<LearnerFormState> {
  const { unitId } = await resolveActionUnit(formData.get("unit_id")?.toString());
  const learnerId = String(formData.get("learner_id") ?? "");
  const firstName = String(formData.get("first_name") ?? "").trim();
  const lastName = String(formData.get("last_name") ?? "").trim();
  const gender = parseGender(formData.get("gender")?.toString() ?? null);
  const occupation = String(formData.get("occupation") ?? "").trim() || null;
  const phoneN = normalizePhone(formData.get("phone")?.toString());
  if (phoneN.error) return { error: phoneN.error };
  const phone = phoneN.value;
  const email = String(formData.get("email") ?? "").trim() || null;
  const address = String(formData.get("address") ?? "").trim() || null;
  const birthDate = String(formData.get("birth_date") ?? "").trim() || null;

  if (!learnerId || !firstName || !lastName) return { error: "กรุณากรอกชื่อ-นามสกุล" };
  const birthError = birthDateError(birthDate);
  if (birthError) return { error: birthError };

  const supabase = await createClient();
  const { data: own } = await supabase
    .from("learners")
    .select("learner_id")
    .eq("learner_id", learnerId)
    .eq("unit_id", unitId)
    .maybeSingle();
  if (!own) return { error: "ไม่พบผู้เรียนนี้ในหน่วยของคุณ" };

  const { error } = await supabase
    .from("learners")
    .update({ first_name: firstName, last_name: lastName, gender, occupation, phone, email, address, birth_date: birthDate })
    .eq("learner_id", learnerId);
  if (error) return { error: `บันทึกไม่สำเร็จ: ${error.message}` };

  revalidatePath("/unit/learners");
  return { success: "แก้ไขข้อมูลผู้เรียนแล้ว" };
}

// Internal: ensure (or remove) a single "passed" assessment_results row for a standard. Idempotent.
async function applyStandard(
  supabase: Awaited<ReturnType<typeof createClient>>,
  learnerId: string,
  standardType: AssessmentStandard,
  passed: boolean,
  confirmedBy: string,
) {
  if (passed) {
    const { data: existing } = await supabase
      .from("assessment_results")
      .select("result_id")
      .eq("learner_id", learnerId)
      .eq("standard_type", standardType)
      .eq("result", "passed")
      .maybeSingle();
    if (!existing) {
      await supabase.from("assessment_results").insert({
        learner_id: learnerId,
        standard_type: standardType,
        result: "passed",
        tested_at: new Date().toISOString(),
        confirmed_by: confirmedBy,
      });
    }
  } else {
    await supabase
      .from("assessment_results")
      .delete()
      .eq("learner_id", learnerId)
      .eq("standard_type", standardType)
      .eq("result", "passed");
  }
}

export type ClassResultRow = {
  enrollment_id: string;
  learner_id: string;
  course_pass: boolean;
  dsd_l1: boolean;
  food_contact: boolean;
  level4: boolean; // ได้รับประกาศนียบัตรสมรรถนะผู้ประกอบอาหารไทย ระดับ 4 (separate from course_pass)
};

// Tab-2 "ส่งผลการเรียน": apply a whole class's recorded results in ONE batch (the unit admin opens
// edit mode, ticks the checkboxes, then submits once). Maps: ผ่านเกณฑ์หลักสูตร ⇄ enrollment
// completed (+ certification record); each standard ⇄ a "passed" assessment_results row. Withdrawn
// learners are skipped. Only flips the course status when it actually changes.
export async function submitClassResults(unitIdArg: string, classId: string, rows: ClassResultRow[]) {
  const { unitId, profile } = await resolveActionUnit(unitIdArg);
  const supabase = await createClient();

  const { data: cls } = await supabase
    .from("classes").select("class_id").eq("class_id", classId).eq("unit_id", unitId).maybeSingle();
  if (!cls) throw new Error("ไม่พบชั้นเรียนนี้ในหน่วยของคุณ");

  const ids = rows.map((r) => r.enrollment_id);
  const { data: current } = await supabase
    .from("enrollments")
    .select("enrollment_id, status, learners!inner(unit_id)")
    .in("enrollment_id", ids)
    .eq("learners.unit_id", unitId);
  const statusById = new Map((current ?? []).map((e) => [e.enrollment_id, e.status as string]));

  for (const r of rows) {
    const cur = statusById.get(r.enrollment_id);
    if (cur === undefined || cur === "withdrawn") continue; // not in this unit / withdrawn → skip
    if (r.course_pass && cur !== "completed") {
      await supabase.from("enrollments").update({ status: "completed" }).eq("enrollment_id", r.enrollment_id);
      await supabase.from("certification_records").upsert(
        { enrollment_id: r.enrollment_id, certified_at: new Date().toISOString() },
        { onConflict: "enrollment_id", ignoreDuplicates: true },
      );
    } else if (!r.course_pass && cur === "completed") {
      await supabase.from("enrollments").update({ status: "attending" }).eq("enrollment_id", r.enrollment_id);
      await supabase.from("certification_records").delete().eq("enrollment_id", r.enrollment_id);
    }
    await applyStandard(supabase, r.learner_id, "dsd_l1", r.dsd_l1, profile.id);
    await applyStandard(supabase, r.learner_id, "anamai_food_contact", r.food_contact, profile.id);
    await applyStandard(supabase, r.learner_id, "professional_qualification", r.level4, profile.id);
  }

  revalidatePath("/unit/learners");
  revalidatePath(`/unit/classes/${classId}`);
}

// Tab-2 "ถอนตัว" / "ยกเลิกถอนตัว": withdraw a learner from a class (no longer occupies a seat) or
// restore them to an active ('applied') state.
export async function setEnrollmentWithdrawn(unitIdArg: string, enrollmentId: string, withdrawn: boolean) {
  const { unitId } = await resolveActionUnit(unitIdArg);
  const supabase = await createClient();

  const { data: enrollment } = await supabase
    .from("enrollments")
    .select("enrollment_id, learners!inner(unit_id)")
    .eq("enrollment_id", enrollmentId)
    .eq("learners.unit_id", unitId)
    .maybeSingle();
  if (!enrollment) throw new Error("ไม่พบการลงทะเบียนนี้ในหน่วยของคุณ");

  const { error } = await supabase
    .from("enrollments")
    .update({ status: withdrawn ? "withdrawn" : "applied" })
    .eq("enrollment_id", enrollmentId);
  if (error) throw new Error(error.message);

  // Withdrawing drops any completion record (seat no longer counts, not completed).
  if (withdrawn) await supabase.from("certification_records").delete().eq("enrollment_id", enrollmentId);

  revalidatePath("/unit/learners");
}

export async function revealNationalId(unitIdArg: string, learnerId: string): Promise<string> {
  const { unitId } = await resolveActionUnit(unitIdArg);
  const supabase = await createClient();

  const { data: learner } = await supabase
    .from("learners")
    .select("national_id_encrypted")
    .eq("learner_id", learnerId)
    .eq("unit_id", unitId)
    .maybeSingle();
  if (!learner) throw new Error("ไม่พบผู้เรียนนี้ในหน่วยของคุณ");

  return decryptNationalId(byteaHexToBuffer(learner.national_id_encrypted as unknown as string));
}

// Exact-match lookup by full 13-digit national ID. Matches via the deterministic SHA-256 hash
// (the national IDs themselves stay encrypted; partial/substring search is impossible by design).
// Scope is enforced entirely by RLS on `learners`: a Unit Coordinator only finds people in their
// own unit; Web Master / Central Staff find them across all units (national_id_hash is UNIQUE
// system-wide, so there is at most one match). No plaintext/hash of other learners ever reaches
// the client — the query runs server-side with the caller's session.
export type LearnerLookupResult = {
  learner_id: string;
  unit_id: string;
  unit_name: string | null;
  full_name: string;
  enrollments: {
    batch_code: string | null;
    fiscal_year: number | null;
    course: string | null;
    statusLabel: string;
    statusPill: string;
  }[];
};
export type LearnerLookupState = { result?: LearnerLookupResult; notFound?: boolean; error?: string };

export async function findLearnerByNationalId(nationalId: string): Promise<LearnerLookupState> {
  const id = nationalId.trim();
  if (!NATIONAL_ID_RE.test(id)) return { error: "กรุณากรอกเลขบัตรประชาชนให้ครบ 13 หลัก" };

  const supabase = await createClient();

  // Role only tailors the not-found wording (the actual scoping is RLS, not this check).
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { data: prof } = user
    ? await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle()
    : { data: null };
  const isStaff = prof?.role === "web_master" || prof?.role === "central_staff";

  const { data: learner, error } = await supabase
    .from("learners")
    .select(
      "learner_id, first_name, last_name, unit_id, training_units(name), enrollments(status, classes(batch_code, fiscal_year, end_date, courses(name)))",
    )
    .eq("national_id_hash", hashNationalId(id))
    .maybeSingle();

  if (error) return { error: `ค้นหาไม่สำเร็จ: ${error.message}` };
  if (!learner) {
    return { notFound: true, error: isStaff ? "ไม่พบผู้เรียนที่มีเลขบัตรนี้ในระบบ" : "ไม่พบผู้เรียนที่มีเลขบัตรนี้ในหน่วยของคุณ" };
  }

  return {
    result: {
      learner_id: learner.learner_id,
      unit_id: learner.unit_id,
      unit_name: learner.training_units?.name ?? null,
      full_name: `${learner.first_name} ${learner.last_name}`,
      enrollments: (learner.enrollments ?? []).map((e) => {
        const s = learnerStatusDisplay(e.status, e.classes?.end_date ?? null);
        return {
          batch_code: e.classes?.batch_code ?? null,
          fiscal_year: e.classes?.fiscal_year ?? null,
          course: e.classes?.courses?.name ?? null,
          statusLabel: s.label,
          statusPill: s.pill,
        };
      }),
    },
  };
}
