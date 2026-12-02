import type { DB } from "@/db";
import { schema } from "@/db";
import { DEFAULT_CATEGORIES } from "@/lib/classify/classify";

/** Idempotent: safe to run on every deploy. Never touches user data. */
export async function seedDefaults(db: DB) {
  await db
    .insert(schema.entities)
    .values([
      { slug: "personal", name: "Personal", kind: "personal" },
      { slug: "oms-digital", name: "OMS Digital Ltd", kind: "company" },
    ])
    .onConflictDoNothing({ target: schema.entities.slug });

  await db
    .insert(schema.categories)
    .values(DEFAULT_CATEGORIES)
    .onConflictDoNothing({ target: schema.categories.name });

  await db
    .insert(schema.settings)
    .values({ key: "review_period_start", value: "2026-04-06" })
    .onConflictDoNothing();
}
