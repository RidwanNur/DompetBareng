import { buildMonthlyExcelBuffer, ExcelPrecisionError } from "@/lib/excel-report";
import { ExcelExportError, excelExportUnavailable, getMonthlyExcelData, readExcelExportTarget } from "@/lib/excel-report-data";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const workspace = params.getAll("workspaceId");
    const month = params.getAll("month");
    const target = readExcelExportTarget(workspace.length === 1 ? workspace[0] : null, month.length === 1 ? month[0] : null);

    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) throw new ExcelExportError(401, "Masuk untuk mengunduh laporan Excel.");

    const report = await getMonthlyExcelData(supabase, target);
    const { buffer, filename } = await buildMonthlyExcelBuffer(report);
    return new Response(Uint8Array.from(buffer), {
      headers: {
        ...privateHeaders,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    if (error instanceof ExcelExportError || error instanceof ExcelPrecisionError) {
      return Response.json({ error: error.message }, {
        status: error instanceof ExcelExportError ? error.status : 422,
        headers: privateHeaders,
      });
    }
    return Response.json({ error: excelExportUnavailable }, { status: 503, headers: privateHeaders });
  }
}
