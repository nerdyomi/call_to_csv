import { supabaseService } from "./supabase/server";
import type { Db } from "./sheetsSync";

/** Full-access database helper for the sheet syncs. Server only. */
export function serviceDb(): Db {
  const sb = supabaseService();
  return {
    async select(table, columns) {
      const out: Record<string, any>[] = [];
      for (let from = 0; ; from += 1000) { // the API returns at most 1000 rows at a time
        const { data, error } = await sb.from(table).select(columns).range(from, from + 999);
        if (error) throw new Error(`${table}: ${error.message}`);
        out.push(...((data ?? []) as unknown as Record<string, any>[]));
        if (!data || data.length < 1000) return out;
      }
    },
    async upsert(table, rows) {
      const { error } = await sb.from(table).upsert(rows, { onConflict: "fund_id" });
      if (error) throw new Error(`${table}: ${error.message}`);
    },
    async remove(table, column, ids) {
      const { error } = await sb.from(table).delete().in(column, ids);
      if (error) throw new Error(`${table}: ${error.message}`);
    },
  };
}
