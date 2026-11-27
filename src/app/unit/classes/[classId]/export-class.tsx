"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

// "ส่งออกข้อมูลชั้นเรียน" on a class page: one Excel file (class info, instructors, learners + results)
// from POST /api/export/class. Staff get the full national ID; a unit coordinator gets it masked.
export function ExportClass({
  classId,
  classLabel,
  fullNationalId,
}: {
  classId: string;
  classLabel: string;
  fullNationalId: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/export/class", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ class_id: classId }),
      });
      if (!res.ok) throw new Error(res.status === 403 ? "บัญชีนี้ไม่มีสิทธิ์ส่งออกข้อมูลชั้นเรียน" : `ส่งออกไม่สำเร็จ (${res.status})`);
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
      const plain = /filename="([^"]+)"/i.exec(disposition);
      const name = star ? decodeURIComponent(star[1]) : plain?.[1] ?? "class.xlsx";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "ส่งออกไม่สำเร็จ");
      setOpen(false);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button type="button" className="btn secondary" disabled={pending} onClick={() => setOpen(true)}>
        {pending ? "กำลังส่งออก..." : "ส่งออกข้อมูลชั้นเรียน (Excel)"}
      </button>
      {error && <p className="notice error" style={{ flexBasis: "100%" }}>{error}</p>}
      <ConfirmDialog
        open={open}
        danger={fullNationalId}
        pending={pending}
        title="ยืนยันการส่งออกข้อมูลชั้นเรียน"
        confirmLabel="ยืนยันและดาวน์โหลด"
        message={
          <>
            ส่งออก <strong>{classLabel}</strong> เป็นไฟล์ Excel 3 แผ่นงาน: ข้อมูลชั้นเรียน, ผู้สอน และผู้เรียนพร้อมผลการเรียน
            {fullNationalId
              ? " — ไฟล์นี้มีข้อมูลระบุตัวตนของผู้เรียน (รวมเลขบัตรประชาชน) ยืนยันการดาวน์โหลด?"
              : " — เลขบัตรประชาชนในไฟล์จะแสดงเฉพาะ 4 หลักท้าย"}
          </>
        }
        onCancel={() => setOpen(false)}
        onConfirm={download}
      />
    </>
  );
}
