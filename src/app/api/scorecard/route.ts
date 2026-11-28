import { NextResponse } from "next/server";

import { buildScorecardForNow, scorecardToCsv } from "@/lib/scorecard";

/**
 * Scorecard (Phase 4.2).
 *
 * GET /api/scorecard — the scorecard as JSON.
 * GET /api/scorecard?format=csv — the scorecard as a CSV download, one
 * section per scorecard area.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const format = url.searchParams.get("format") ?? "json";
  const scorecard = await buildScorecardForNow();

  if (format === "json") {
    return NextResponse.json({ scorecard });
  }
  if (format !== "csv") {
    return NextResponse.json(
      { error: "Invalid format: expected csv or json." },
      { status: 400 }
    );
  }
  const csv = scorecardToCsv(scorecard);
  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="aagate-scorecard-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}
