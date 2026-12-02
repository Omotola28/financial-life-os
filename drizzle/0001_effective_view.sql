-- Effective (user-corrected) view of transactions.
-- Precedence: user override > confirmed transfer link > automatic classification.
-- A confirmed link between a personal and a company account is "company_personal", never a plain transfer.
CREATE VIEW "v_transactions" AS
SELECT
  t.id,
  t.account_id,
  a.entity_id,
  e.kind AS entity_kind,
  e.name AS entity_name,
  a.name AS account_name,
  a.type AS account_type,
  t.posted_on,
  t.amount_minor,
  t.currency,
  t.original_amount_minor,
  t.original_currency,
  t.description,
  t.merchant,
  t.status,
  t.provider_category,
  t.provider_type,
  t.auto_kind,
  t.auto_confidence,
  t.batch_id,
  COALESCE(
    o.kind,
    CASE
      WHEN cl.other_entity_kind IS NOT NULL AND cl.other_entity_kind <> e.kind THEN 'company_personal'::txn_kind
      WHEN cl.other_entity_kind IS NOT NULL THEN 'transfer'::txn_kind
      ELSE t.auto_kind
    END
  ) AS kind,
  COALESCE(o.category_id, t.auto_category_id) AS category_id,
  c.name AS category_name,
  c."group" AS category_group,
  o.company_personal_class,
  o.note,
  COALESCE(o.reviewed, false) AS reviewed,
  (o.transaction_id IS NOT NULL) AS has_override,
  cl.link_id AS confirmed_link_id,
  sl.link_id AS suggested_link_id
FROM transactions t
JOIN accounts a ON a.id = t.account_id
JOIN entities e ON e.id = a.entity_id
LEFT JOIN transaction_overrides o ON o.transaction_id = t.id
LEFT JOIN LATERAL (
  SELECT l.id AS link_id, oe.kind AS other_entity_kind
  FROM transfer_links l
  JOIN transactions ot ON ot.id = CASE WHEN l.out_transaction_id = t.id THEN l.in_transaction_id ELSE l.out_transaction_id END
  JOIN accounts oa ON oa.id = ot.account_id
  JOIN entities oe ON oe.id = oa.entity_id
  WHERE l.status = 'confirmed' AND (l.out_transaction_id = t.id OR l.in_transaction_id = t.id)
  LIMIT 1
) cl ON true
LEFT JOIN LATERAL (
  SELECT l.id AS link_id FROM transfer_links l
  WHERE l.status = 'suggested' AND (l.out_transaction_id = t.id OR l.in_transaction_id = t.id)
  LIMIT 1
) sl ON true
LEFT JOIN categories c ON c.id = COALESCE(o.category_id, t.auto_category_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "transfer_links_in_idx" ON "transfer_links" ("in_transaction_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "transactions_account_posted_idx" ON "transactions" ("account_id", "posted_on");
