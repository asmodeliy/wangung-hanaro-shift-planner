import db from './postgres.js'

// A re-comparison uses its original upload's priority, even after the original
// report is pruned. Only a newer upload may replace the punches for a day.
export const saveAttendanceReport = db.transaction(async (fileName, result, sourceId) => {
  const saved = await db.prepare('INSERT INTO attendance_reports (file_name, result_json) VALUES (?, ?)')
    .run(fileName, JSON.stringify(sourceId != null ? { ...result, sourceId } : result))
  const punches = result.rows.filter(row => row.employeeId && (row.actualStart || row.actualEnd))
    .map(row => [row.employeeId, row.date, row.actualStart, row.actualEnd])
  if (punches.length) {
    await db.prepare(`INSERT INTO attendance_punches (employee_id, shift_date, check_in, check_out, source_id)
      SELECT (p->>0)::bigint, p->>1, p->>2, p->>3, ? FROM jsonb_array_elements(?::jsonb) AS entries(p)
      ORDER BY 1, 2
      ON CONFLICT (shift_date, employee_id) DO UPDATE SET
        check_in = excluded.check_in, check_out = excluded.check_out, source_id = excluded.source_id
      WHERE attendance_punches.source_id < excluded.source_id`)
      .run(sourceId ?? saved.lastInsertRowid, JSON.stringify(punches))
  }
  await db.prepare('DELETE FROM attendance_reports WHERE id NOT IN (SELECT id FROM attendance_reports ORDER BY created_at DESC, id DESC LIMIT 24)').run()
  return saved.lastInsertRowid
})

export function readPayrollAttendance(from, to, employmentType) {
  const byType = employmentType && employmentType !== 'all' ? ' AND e.employment_type = ?' : ''
  const params = byType ? [from, to, employmentType] : [from, to]
  return db.prepare(`SELECT p.employee_id AS employeeId, p.shift_date AS date, p.check_in AS checkIn, p.check_out AS checkOut
    FROM attendance_punches p JOIN employees e ON e.id = p.employee_id
    WHERE p.shift_date BETWEEN ? AND ?${byType}
      AND (e.resigned_date IS NULL OR p.shift_date <= e.resigned_date)
    ORDER BY p.shift_date, p.employee_id`).all(...params)
}
