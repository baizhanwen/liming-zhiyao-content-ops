export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "alive", service: "liming-zhiyao" }, { headers: { "cache-control": "no-store" } });
}
