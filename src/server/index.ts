import { authenticate, authorize, bootstrapAdmin, login, logout } from "./auth";
import { companySettingsSchema, exchangeRateSchema } from "../../shared/schemas/auth";
import { uuid7 } from "./auth";
import { apiErrorPayload } from "../../shared/api/errors";
import { fxRoute, refreshFx } from "./fx";
import type { AuthContext } from "./auth";

export interface Env {
  DB: D1Database;
  FX_CACHE: KVNamespace;
  ASSETS: Fetcher;
  BOOTSTRAP_ADMIN_SECRET?: string;
  DEMO_MODE?: string;
}

const demoAuth: AuthContext = {
  user: { id: "demo-visitor", company_id: "nexus-engitech", name: "Demo Visitor", email: "demo@atlas.local", role: "admin" },
  sessionId: "demo-session",
};
const actorId = (env: Env, userId: string): string | null => env.DEMO_MODE === "true" ? null : userId;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function settingsRoute(request: Request, env: Env, user: NonNullable<Awaited<ReturnType<typeof authenticate>>>, method: "GET" | "PATCH"): Promise<Response> {
  const action = method === "GET" ? "read" : "update";
  if (!(await authorize(env, user.user, "settings", action))) return json({ error: "Forbidden" }, 403);
  if (method === "GET") {
    const company = await env.DB.prepare(
      "SELECT id, legal_name, trade_name, base_currency, timezone, fy_start_month, inventory_mode, allow_negative_stock, so_approval_threshold_minor, po_approval_threshold_minor, po_admin_threshold_minor, default_signatory_name, default_signatory_designation, gstin, iec, lut_arn, lut_valid_from, lut_valid_to, address_json, settings_json, version FROM companies WHERE id=? LIMIT 1",
    ).bind(user.user.company_id).first<Record<string, unknown> & { settings_json: string }>();
    if (!company) return json({ error: "Company not found" }, 404);
    let settings: unknown = {};
    try { settings = JSON.parse(company.settings_json); } catch { settings = {}; }
    const { settings_json: _settingsJson, ...fields } = company;
    return json({ company: { ...fields, settings } });
  }

  let body: unknown;
  try {
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > 10_000) return json({ error: "Request body is too large" }, 413);
    body = await request.json();
  } catch { return json({ error: "Invalid JSON body" }, 400); }
  const parsed = companySettingsSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Invalid company settings", details: parsed.error.flatten() }, 400);
  const { version, settings: settingsPatch, ...parsedPatch } = parsed.data;
  const patch: Record<string, unknown> = { ...parsedPatch };
  if (typeof patch.allow_negative_stock === "boolean") patch.allow_negative_stock = patch.allow_negative_stock ? 1 : 0;
  const before = await env.DB.prepare("SELECT * FROM companies WHERE id=? LIMIT 1").bind(user.user.company_id).first<Record<string, unknown>>();
  if (!before) return json({ error: "Company not found" }, 404);
  if (before.version !== version) return json({ error: "Settings changed. Reload and try again.", currentVersion: before.version }, 409);
  const nextSettings = settingsPatch ? { ...JSON.parse(String(before.settings_json ?? "{}")), ...settingsPatch } : undefined;
  const values: Record<string, unknown> = { ...patch };
  if (nextSettings) values.settings_json = JSON.stringify(nextSettings);
  const changes = Object.entries(values)
    .filter(([key, value]) => JSON.stringify(before[key]) !== JSON.stringify(value))
    .map(([field, to]) => ({ field, from: before[field] ?? null, to }));
  const columns = Object.keys(values).filter((key) => values[key] !== undefined);
  if (!columns.length) return json({ company: before, unchanged: true });
  const updateSql = `UPDATE companies SET ${columns.map((column) => `${column}=?`).join(",")}, updated_at=?, version=version+1 WHERE id=? AND version=?`;
  const valuesForUpdate = columns.map((column) => values[column]);
  const meta = { ip: request.headers.get("cf-connecting-ip"), requestId: request.headers.get("cf-ray") ?? uuid7() };
  const auditId = uuid7();
  const batch = [
    env.DB.prepare(updateSql).bind(...valuesForUpdate, new Date().toISOString(), user.user.company_id, version),
    env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'company',?,'settings_updated',?,?,?,?,'settings' WHERE changes()>0")
      .bind(auditId, user.user.company_id, user.user.company_id, JSON.stringify(changes), actorId(env, user.user.id), meta.ip, meta.requestId),
    ...changes.map((change) => env.DB.prepare("INSERT INTO company_settings_history(id,company_id,setting_key,value_json,effective_at,changed_by) SELECT ?,?,?,?,?,? WHERE changes()>0")
      .bind(uuid7(), user.user.company_id, change.field, JSON.stringify(change.to), new Date().toISOString(), actorId(env, user.user.id))),
  ];
  const results = await env.DB.batch(batch);
  if (!results[0]?.meta.changes) return json({ error: "Settings changed. Reload and try again." }, 409);
  const company = await env.DB.prepare(
    "SELECT id, legal_name, trade_name, base_currency, timezone, fy_start_month, inventory_mode, allow_negative_stock, so_approval_threshold_minor, po_approval_threshold_minor, po_admin_threshold_minor, default_signatory_name, default_signatory_designation, gstin, iec, lut_arn, lut_valid_from, lut_valid_to, address_json, settings_json, version FROM companies WHERE id=? LIMIT 1",
  ).bind(user.user.company_id).first<Record<string, unknown> & { settings_json: string }>();
  if (!company) return json({ error: "Company not found" }, 404);
  let settings: unknown = {};
  try { settings = JSON.parse(company.settings_json); } catch { settings = {}; }
  const { settings_json: _settingsJson, ...fields } = company;
  return json({ company: { ...fields, settings } });
}

async function exchangeRateRoute(request: Request, env: Env, user: NonNullable<Awaited<ReturnType<typeof authenticate>>>): Promise<Response> {
  if (request.method === "GET") {
    if (!(await authorize(env, user.user, "exchange_rates", "read"))) return json({ error: "Forbidden" }, 403);
    const currency = (new URL(request.url).searchParams.get("currency") ?? "").toUpperCase();
    const rateType = new URL(request.url).searchParams.get("type") ?? "customs_export";
    const onDate = new URL(request.url).searchParams.get("on") ?? new Date().toISOString().slice(0, 10);
    if (!/^[A-Z]{3}$/.test(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(onDate) || !["customs_export", "customs_import", "rbi_reference", "bank", "manual"].includes(rateType)) {
      return json({ error: "Provide a valid currency, type, and date" }, 400);
    }
    const rate = await env.DB.prepare(
      "SELECT currency, rate_date, rate_to_inr, rate_type, source FROM exchange_rates WHERE company_id=? AND currency=? AND rate_type=? AND rate_date<=? ORDER BY rate_date DESC LIMIT 1",
    ).bind(user.user.company_id, currency, rateType, onDate).first();
    return json({ rate: rate ?? null });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, user.user, "exchange_rates", "create"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const parsed = exchangeRateSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Invalid exchange rate", details: parsed.error.flatten() }, 400);
  const exists = await env.DB.prepare("SELECT code FROM currencies WHERE code=? AND is_active=1 LIMIT 1").bind(parsed.data.currency).first();
  if (!exists) return json({ error: "Currency is inactive or unknown" }, 422);
  const id = uuid7();
  const now = new Date().toISOString();
  const meta = { ip: request.headers.get("cf-connecting-ip"), requestId: request.headers.get("cf-ray") ?? uuid7() };
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO exchange_rates(id,company_id,currency,rate_date,rate_to_inr,rate_type,source,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(id, user.user.company_id, parsed.data.currency, parsed.data.rate_date, parsed.data.rate_to_inr, parsed.data.rate_type, parsed.data.source ?? null, actorId(env, user.user.id), now),
      env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(uuid7(), user.user.company_id, "exchange_rate", id, "created", JSON.stringify(Object.entries(parsed.data).map(([field, to]) => ({ field, from: null, to }))), actorId(env, user.user.id), meta.ip, meta.requestId, "api"),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to save exchange rate";
    return json({ error: message.includes("UNIQUE") ? "A rate already exists for that currency, date, and type" : "Unable to save exchange rate" }, message.includes("UNIQUE") ? 409 : 422);
  }
  return json({ id, ...parsed.data }, 201);
}

async function auditLogRoute(request: Request, env: Env, user: NonNullable<Awaited<ReturnType<typeof authenticate>>>): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, user.user, "audit_log", "read"))) return json({ error: "Forbidden" }, 403);
  const params = new URL(request.url).searchParams;
  const limit = Math.max(1, Math.min(100, Number(params.get("limit") ?? 50) || 50));
  const entityType = params.get("entity_type");
  const before = params.get("before");
  const conditions = ["company_id=?"];
  const values: (string | number)[] = [user.user.company_id];
  if (entityType && /^[a-z_]{1,50}$/.test(entityType)) { conditions.push("entity_type=?"); values.push(entityType); }
  if (before) {
    const [beforeAt, beforeId, extra] = before.split("~");
    if (extra !== undefined || !/^\d{4}-\d{2}-\d{2}T/.test(beforeAt) || !/^[\da-f-]{36}$/i.test(beforeId ?? "")) {
      return json({ error: "Invalid audit cursor" }, 400);
    }
    conditions.push("(at,id) < (?,?)"); values.push(beforeAt, beforeId);
  }
  values.push(limit + 1);
  const result = await env.DB.prepare(
    `SELECT id,entity_type,entity_id,action,changes_json,user_id,at,request_id,source FROM audit_log WHERE ${conditions.join(" AND ")} ORDER BY at DESC,id DESC LIMIT ?`,
  ).bind(...values).all<Record<string, unknown> & { changes_json: string }>();
  const hasMore = result.results.length > limit;
  const rows: Record<string, unknown>[] = result.results.slice(0, limit).map(({ changes_json, ...row }) => {
    let changes: unknown = [];
    try { changes = JSON.parse(changes_json); } catch { changes = []; }
    return { ...row, changes };
  });
  const last = rows.at(-1);
  return json({ rows, next_before: hasMore && last ? `${last.at}~${last.id}` : null });
}

async function voidReleaseRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>, releaseId: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, auth.user, "releases", "cancel"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const reason = body && typeof body === "object" ? String((body as { reason?: unknown }).reason ?? "").trim() : "";
  if (!reason || reason.length > 500) return json({ error: "Provide a void reason (1–500 characters)", fields: { reason: "required" } }, 422);
  const release = await env.DB.prepare("SELECT id,parent_id,payload_json FROM workspace_records WHERE id=? AND company_id=? AND record_type='release'")
    .bind(releaseId, auth.user.company_id).first<{ id: string; parent_id: string; payload_json: string }>();
  if (!release) return json({ error: "Release not found" }, 404);
  const now = new Date().toISOString();
  const requestId = request.headers.get("cf-ray") ?? uuid7();
  const voidId = uuid7();
  const results = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO release_voids(release_id,company_id,reason,voided_at,voided_by,request_id) VALUES(?,?,?,?,?,?)")
      .bind(releaseId, auth.user.company_id, reason, now, actorId(env, auth.user.id), requestId),
    env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'release',?,'voided',?,?,?,?,'release' WHERE changes()>0")
      .bind(voidId, auth.user.company_id, releaseId, JSON.stringify([{ field: "reason", from: null, to: reason }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId),
  ]);
  if (!results[0]?.meta.changes) return json({ error: "Release is already voided" }, 409);
  return json({ release_id: releaseId, order_id: release.parent_id, voided_at: now, reason });
}

async function cancelOrderRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>, orderId: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, auth.user, "sales_orders", "cancel"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const reason = body && typeof body === "object" ? String((body as { reason?: unknown }).reason ?? "").trim() : "";
  if (!reason || reason.length > 500) return json({ error: "Provide a cancellation reason (1–500 characters)", fields: { reason: "required" } }, 422);
  const order = await env.DB.prepare("SELECT id FROM workspace_records WHERE id=? AND company_id=? AND record_type='order'")
    .bind(orderId, auth.user.company_id).first<{ id: string }>();
  if (!order) return json({ error: "Purchase order not found" }, 404);
  const now = new Date().toISOString();
  const requestId = request.headers.get("cf-ray") ?? uuid7();
  const results = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO order_cancellations(order_id,company_id,reason,cancelled_at,cancelled_by,request_id) VALUES(?,?,?,?,?,?)")
      .bind(orderId, auth.user.company_id, reason, now, actorId(env, auth.user.id), requestId),
    env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'order',?,'cancelled',?,?,?,?,'workspace' WHERE changes()>0")
      .bind(uuid7(), auth.user.company_id, orderId, JSON.stringify([{ field: "reason", from: null, to: reason }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId),
  ]);
  if (!results[0]?.meta.changes) return json({ error: "Purchase order is already cancelled" }, 409);
  return json({ order_id: orderId, cancelled_at: now, reason });
}

async function setOrderHoldRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>, orderId: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, auth.user, "sales_orders", "approve"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body || typeof body !== "object" || typeof (body as { held?: unknown }).held !== "boolean") return json({ error: "Provide held: true or false" }, 400);
  const held = (body as { held: boolean }).held;
  const reason = String((body as { reason?: unknown }).reason ?? "").trim();
  if (!reason || reason.length > 500) return json({ error: "Provide a status reason (1–500 characters)", fields: { reason: "required" } }, 422);
  const order = await env.DB.prepare("SELECT id FROM workspace_records WHERE id=? AND company_id=? AND record_type='order'").bind(orderId, auth.user.company_id).first();
  if (!order) return json({ error: "Purchase order not found" }, 404);
  const cancelled = await env.DB.prepare("SELECT 1 FROM order_cancellations WHERE order_id=? AND company_id=?").bind(orderId, auth.user.company_id).first();
  if (cancelled) return json({ error: "Cancelled purchase orders cannot change hold status" }, 409);
  const requestId = request.headers.get("cf-ray") ?? uuid7(), now = new Date().toISOString();
  const change = held
    ? env.DB.prepare("INSERT OR IGNORE INTO order_holds(order_id,company_id,reason,held_at,held_by,request_id) VALUES(?,?,?,?,?,?)").bind(orderId, auth.user.company_id, reason, now, actorId(env, auth.user.id), requestId)
    : env.DB.prepare("DELETE FROM order_holds WHERE order_id=? AND company_id=?").bind(orderId, auth.user.company_id);
  const action = held ? "put_on_hold" : "released_from_hold";
  const results = await env.DB.batch([
    change,
    env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'order',?,?,?,?,?,?,? WHERE changes()>0")
      .bind(uuid7(), auth.user.company_id, orderId, action, JSON.stringify([{ field: "status", from: held ? "open" : "on_hold", to: held ? "on_hold" : "open", reason }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId, "workspace"),
  ]);
  if (!results[0]?.meta.changes) return json({ error: held ? "Purchase order is already on hold" : "Purchase order is not on hold" }, 409);
  return json({ order_id: orderId, status: held ? "on_hold" : "open", reason });
}

async function vendorsRoute(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const companyId = auth.user.company_id;
  if (request.method === "GET") {
    if (!(await authorize(env, auth.user, "workspace", "read"))) return json({ error: "Forbidden" }, 403);
    const result = await env.DB.prepare("SELECT id,code,name,legal_name,address_line1,address_line2,city,state,postal_code,country,gstin,pan,iec,contact_name,contact_email,contact_phone,default_currency,payment_terms,bank_details,notes,status,created_at,updated_at FROM vendors WHERE company_id=? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,name COLLATE NOCASE").bind(companyId).all<Record<string, unknown>>();
    return json({ vendors: result.results });
  }
  if (!(await authorize(env, auth.user, "workspace", "create"))) return json({ error: "Forbidden" }, 403);
  if (!(auth.user.role === "admin" || auth.user.role === "manager" || env.DEMO_MODE === "true")) return json({ error: "Your role cannot manage vendors" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Provide vendor fields" }, 400);
  const input = body as Record<string, unknown>;
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 200) return json({ error: "Vendor name is required and must be 200 characters or fewer", fields: { name: "required" } }, 422);
  const email = typeof input.contact_email === "string" ? input.contact_email.trim() : "";
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Enter a valid contact email", fields: { contact_email: "invalid" } }, 422);
  const gstin = typeof input.gstin === "string" ? input.gstin.trim().toUpperCase() : "";
  const country = typeof input.country === "string" ? input.country.trim() : "";
  if (gstin && country.toLowerCase() === "india" && !/^\d{2}[A-Z0-9]{13}$/.test(gstin)) return json({ error: "Enter a valid 15-character Indian GSTIN", fields: { gstin: "invalid" } }, 422);
  const fields = ["legal_name","address_line1","address_line2","city","state","postal_code","pan","iec","contact_name","contact_phone","default_currency","payment_terms","bank_details","notes"] as const;
  const clean: Record<string, string | null> = { name, normalized_name: name.toLocaleLowerCase("en-US"), country: country || null, gstin: gstin || null, contact_email: email || null, status: input.status === "inactive" ? "inactive" : "active" };
  for (const field of fields) clean[field] = typeof input[field] === "string" && input[field].trim() ? input[field].trim() : null;
  const now = new Date().toISOString(), requestId = request.headers.get("cf-ray") ?? uuid7();
  try {
    if (request.method === "PATCH") {
      const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return json({ error: "Invalid vendor id" }, 400);
      const before = await env.DB.prepare("SELECT * FROM vendors WHERE id=? AND company_id=?").bind(id, companyId).first<Record<string, unknown>>();
      if (!before) return json({ error: "Vendor not found" }, 404);
      await env.DB.prepare("UPDATE vendors SET name=?,normalized_name=?,legal_name=?,address_line1=?,address_line2=?,city=?,state=?,postal_code=?,country=?,gstin=?,pan=?,iec=?,contact_name=?,contact_email=?,contact_phone=?,default_currency=?,payment_terms=?,bank_details=?,notes=?,status=?,updated_at=? WHERE id=? AND company_id=?")
        .bind(clean.name,clean.normalized_name,clean.legal_name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.gstin,clean.pan,clean.iec,clean.contact_name,clean.contact_email,clean.contact_phone,clean.default_currency,clean.payment_terms,clean.bank_details,clean.notes,clean.status,now,id,companyId).run();
      const changes = Object.entries(clean).filter(([field,value]) => String(before[field] ?? "") !== String(value ?? "")).map(([field,to]) => ({ field, from: before[field] ?? null, to }));
      if (changes.length) await env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"vendor",id,"updated",JSON.stringify(changes),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"vendors").run();
      return json({ vendor: { ...before, ...clean, updated_at: now } });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const next = await env.DB.prepare("SELECT COALESCE(MAX(CAST(substr(code,3) AS INTEGER)),0)+1 AS n FROM vendors WHERE company_id=?").bind(companyId).first<{ n: number }>();
    const id = uuid7(), code = `V-${String(next?.n ?? 1).padStart(4,"0")}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO vendors(id,company_id,code,name,normalized_name,legal_name,address_line1,address_line2,city,state,postal_code,country,gstin,pan,iec,contact_name,contact_email,contact_phone,default_currency,payment_terms,bank_details,notes,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id,companyId,code,clean.name,clean.normalized_name,clean.legal_name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.gstin,clean.pan,clean.iec,clean.contact_name,clean.contact_email,clean.contact_phone,clean.default_currency,clean.payment_terms,clean.bank_details,clean.notes,clean.status,now,now),
      env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"vendor",id,"created",JSON.stringify(Object.entries(clean).map(([field,to])=>({field,from:null,to}))),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"vendors"),
    ]);
    return json({ vendor: { id, code, ...clean, created_at: now, updated_at: now } }, 201);
  } catch (error) {
    const duplicate = error instanceof Error && error.message.includes("UNIQUE");
    return json({ error: duplicate ? "A vendor with this name or code already exists" : "Vendor could not be saved" }, duplicate ? 409 : 422);
  }
}

async function customersRoute(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const companyId = auth.user.company_id;
  if (request.method === "GET") {
    if (!(await authorize(env, auth.user, "workspace", "read"))) return json({ error: "Forbidden" }, 403);
    const result = await env.DB.prepare("SELECT id,code,name,legal_name,address_line1,address_line2,city,state,postal_code,country,gstin,iec,contact_name,contact_email,contact_phone,default_currency,payment_terms,default_incoterm,notes,status,created_at,updated_at FROM customers WHERE company_id=? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,name COLLATE NOCASE").bind(companyId).all<Record<string, unknown>>();
    return json({ customers: result.results });
  }
  if (!(await authorize(env, auth.user, "workspace", "create"))) return json({ error: "Forbidden" }, 403);
  if (!(auth.user.role === "admin" || auth.user.role === "manager" || env.DEMO_MODE === "true")) return json({ error: "Your role cannot manage customers" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Provide customer fields" }, 400);
  const input=body as Record<string,unknown>,name=typeof input.name==="string"?input.name.trim().replace(/\s+/g," "):"",country=typeof input.country==="string"?input.country.trim():"",email=typeof input.contact_email==="string"?input.contact_email.trim():"",gstin=typeof input.gstin==="string"?input.gstin.trim().toUpperCase():"";
  if(!name||name.length>200)return json({error:"Customer name is required and must be 200 characters or fewer",fields:{name:"required"}},422);
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:"Enter a valid contact email",fields:{contact_email:"invalid"}},422);
  if(gstin&&country.toLowerCase()==="india"&&!/^\d{2}[A-Z0-9]{13}$/.test(gstin))return json({error:"Enter a valid 15-character Indian GSTIN",fields:{gstin:"invalid"}},422);
  const fields=["legal_name","address_line1","address_line2","city","state","postal_code","iec","contact_name","contact_phone","default_currency","payment_terms","default_incoterm","notes"] as const;
  const clean:Record<string,string|null>={name,normalized_name:name.toLocaleLowerCase("en-US"),country:country||null,gstin:gstin||null,contact_email:email||null,status:input.status==="inactive"?"inactive":"active"};
  for(const field of fields)clean[field]=typeof input[field]==="string"&&input[field].trim()?input[field].trim():null;
  const now=new Date().toISOString(),requestId=request.headers.get("cf-ray")??uuid7();
  try{
    if(request.method==="PATCH"){
      const id=new URL(request.url).pathname.split("/").at(-1)??"";if(!/^[A-Za-z0-9_-]{1,80}$/.test(id))return json({error:"Invalid customer id"},400);
      const before=await env.DB.prepare("SELECT * FROM customers WHERE id=? AND company_id=?").bind(id,companyId).first<Record<string,unknown>>();if(!before)return json({error:"Customer not found"},404);
      await env.DB.prepare("UPDATE customers SET name=?,normalized_name=?,legal_name=?,address_line1=?,address_line2=?,city=?,state=?,postal_code=?,country=?,gstin=?,iec=?,contact_name=?,contact_email=?,contact_phone=?,default_currency=?,payment_terms=?,default_incoterm=?,notes=?,status=?,updated_at=? WHERE id=? AND company_id=?").bind(clean.name,clean.normalized_name,clean.legal_name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.gstin,clean.iec,clean.contact_name,clean.contact_email,clean.contact_phone,clean.default_currency,clean.payment_terms,clean.default_incoterm,clean.notes,clean.status,now,id,companyId).run();
      const changes=Object.entries(clean).filter(([field,value])=>String(before[field]??"")!==String(value??"")).map(([field,to])=>({field,from:before[field]??null,to}));
      if(changes.length)await env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"customer",id,"updated",JSON.stringify(changes),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"customers").run();
      return json({customer:{...before,...clean,updated_at:now}});
    }
    if(request.method!=="POST")return json({error:"Method not allowed"},405);
    const next=await env.DB.prepare("SELECT COALESCE(MAX(CAST(substr(code,3) AS INTEGER)),0)+1 AS n FROM customers WHERE company_id=?").bind(companyId).first<{n:number}>(),id=uuid7(),code=`C-${String(next?.n??1).padStart(4,"0")}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO customers(id,company_id,code,name,normalized_name,legal_name,address_line1,address_line2,city,state,postal_code,country,gstin,iec,contact_name,contact_email,contact_phone,default_currency,payment_terms,default_incoterm,notes,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(id,companyId,code,clean.name,clean.normalized_name,clean.legal_name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.gstin,clean.iec,clean.contact_name,clean.contact_email,clean.contact_phone,clean.default_currency,clean.payment_terms,clean.default_incoterm,clean.notes,clean.status,now,now),
      env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"customer",id,"created",JSON.stringify(Object.entries(clean).map(([field,to])=>({field,from:null,to}))),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"customers"),
    ]);
    return json({customer:{id,code,...clean,created_at:now,updated_at:now}},201);
  }catch(error){const duplicate=error instanceof Error&&error.message.includes("UNIQUE");return json({error:duplicate?"A customer with this name or code already exists":"Customer could not be saved"},duplicate?409:422)}
}

async function consigneesRoute(request: Request,env: Env,auth: AuthContext):Promise<Response>{
  const companyId=auth.user.company_id;
  if(request.method==="GET"){
    if(!(await authorize(env,auth.user,"workspace","read")))return json({error:"Forbidden"},403);
    const customerId=new URL(request.url).searchParams.get("customer_id");
    const result=customerId
      ?await env.DB.prepare("SELECT id,customer_id,name,address_line1,address_line2,city,state,postal_code,country,contact_name,contact_email,contact_phone,notes,created_at,updated_at FROM consignees WHERE company_id=? AND customer_id=? ORDER BY name COLLATE NOCASE").bind(companyId,customerId).all<Record<string,unknown>>()
      :await env.DB.prepare("SELECT id,customer_id,name,address_line1,address_line2,city,state,postal_code,country,contact_name,contact_email,contact_phone,notes,created_at,updated_at FROM consignees WHERE company_id=? ORDER BY name COLLATE NOCASE").bind(companyId).all<Record<string,unknown>>();
    return json({consignees:result.results});
  }
  if(!(await authorize(env,auth.user,"workspace","create")))return json({error:"Forbidden"},403);
  if(!(auth.user.role==="admin"||auth.user.role==="manager"||env.DEMO_MODE==="true"))return json({error:"Your role cannot manage consignees"},403);
  let body:unknown;try{body=await request.json()}catch{return json({error:"Invalid JSON body"},400)}
  if(!body||typeof body!=="object"||Array.isArray(body))return json({error:"Provide consignee fields"},400);
  const input=body as Record<string,unknown>,name=typeof input.name==="string"?input.name.trim().replace(/\s+/g," "):"",customerId=typeof input.customer_id==="string"?input.customer_id:"",email=typeof input.contact_email==="string"?input.contact_email.trim():"";
  if(!name||name.length>200)return json({error:"Consignee name is required",fields:{name:"required"}},422);
  if(!customerId)return json({error:"Choose a customer",fields:{customer_id:"required"}},422);
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:"Enter a valid contact email",fields:{contact_email:"invalid"}},422);
  const customer=await env.DB.prepare("SELECT id FROM customers WHERE id=? AND company_id=?").bind(customerId,companyId).first();if(!customer)return json({error:"Customer not found"},404);
  const fields=["address_line1","address_line2","city","state","postal_code","country","contact_name","contact_phone","notes"] as const,clean:Record<string,string|null>={customer_id:customerId,name,contact_email:email||null};for(const field of fields)clean[field]=typeof input[field]==="string"&&input[field].trim()?input[field].trim():null;
  const now=new Date().toISOString(),requestId=request.headers.get("cf-ray")??uuid7();
  try{
    if(request.method==="PATCH"){
      const id=new URL(request.url).pathname.split("/").at(-1)??"",before=await env.DB.prepare("SELECT * FROM consignees WHERE id=? AND company_id=?").bind(id,companyId).first<Record<string,unknown>>();if(!before)return json({error:"Consignee not found"},404);
      await env.DB.prepare("UPDATE consignees SET customer_id=?,name=?,address_line1=?,address_line2=?,city=?,state=?,postal_code=?,country=?,contact_name=?,contact_email=?,contact_phone=?,notes=?,updated_at=? WHERE id=? AND company_id=?").bind(clean.customer_id,clean.name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.contact_name,clean.contact_email,clean.contact_phone,clean.notes,now,id,companyId).run();
      const changes=Object.entries(clean).filter(([field,value])=>String(before[field]??"")!==String(value??"")).map(([field,to])=>({field,from:before[field]??null,to}));if(changes.length)await env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"consignee",id,"updated",JSON.stringify(changes),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"consignees").run();return json({consignee:{...before,...clean,updated_at:now}});
    }
    if(request.method!=="POST")return json({error:"Method not allowed"},405);
    const id=uuid7();await env.DB.batch([
      env.DB.prepare("INSERT INTO consignees(id,company_id,customer_id,name,address_line1,address_line2,city,state,postal_code,country,contact_name,contact_email,contact_phone,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(id,companyId,clean.customer_id,clean.name,clean.address_line1,clean.address_line2,clean.city,clean.state,clean.postal_code,clean.country,clean.contact_name,clean.contact_email,clean.contact_phone,clean.notes,now,now),
      env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(uuid7(),companyId,"consignee",id,"created",JSON.stringify(Object.entries(clean).map(([field,to])=>({field,from:null,to}))),actorId(env,auth.user.id),request.headers.get("cf-connecting-ip"),requestId,"consignees"),
    ]);return json({consignee:{id,...clean,created_at:now,updated_at:now}},201);
  }catch(error){const duplicate=error instanceof Error&&error.message.includes("UNIQUE");return json({error:duplicate?"That consignee already exists for this customer":"Consignee could not be saved"},duplicate?409:422)}
}

async function editOrderRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>, orderId: string): Promise<Response> {
  if (request.method !== "PATCH") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, auth.user, "sales_orders", "update"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const payload = body && typeof body === "object" ? (body as { payload?: unknown }).payload : null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json({ error: "Provide the updated purchase order" }, 400);
  const order = payload as Record<string, unknown>;
  if (order.id !== orderId || typeof order.po !== "string" || !order.po.trim() || typeof order.customer !== "string" || !order.customer.trim() || typeof order.item !== "string" || !order.item.trim() || typeof order.quantity !== "number" || !Number.isSafeInteger(order.quantity) || order.quantity <= 0 || typeof order.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(order.date)) return json({ error: "Purchase order is incomplete or invalid" }, 422);
  if (!Array.isArray(order.lines) || order.lines.length < 1 || order.lines.length > 100) return json({ error: "Provide 1 to 100 purchase order lines", fields: { lines: "invalid" } }, 422);
  const lineQuantity = order.lines.reduce((sum, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return NaN;
    const line = value as Record<string, unknown>;
    if (typeof line.item !== "string" || !line.item.trim() || typeof line.quantity !== "number" || !Number.isSafeInteger(line.quantity) || line.quantity <= 0) return NaN;
    return sum + line.quantity;
  }, 0);
  if (!Number.isSafeInteger(lineQuantity) || lineQuantity !== order.quantity) return json({ error: "Line quantities must be positive whole numbers and add up to the order quantity", fields: { lines: "quantity_total_mismatch" } }, 422);
  const before = await env.DB.prepare("SELECT updated_at FROM workspace_records WHERE id=? AND company_id=? AND record_type='order'").bind(orderId, auth.user.company_id).first<{ updated_at: string }>();
  if (!before) return json({ error: "Purchase order not found" }, 404);
  const cancelled = await env.DB.prepare("SELECT 1 AS cancelled FROM order_cancellations WHERE order_id=? AND company_id=?").bind(orderId, auth.user.company_id).first();
  if (cancelled) return json({ error: "Cancelled purchase orders cannot be edited" }, 409);
  const held = await env.DB.prepare("SELECT 1 AS held FROM order_holds WHERE order_id=? AND company_id=?").bind(orderId, auth.user.company_id).first();
  const released = await env.DB.prepare("SELECT COALESCE(SUM(r.quantity),0) AS quantity FROM workspace_records r WHERE r.company_id=? AND r.parent_id=? AND r.record_type='release' AND NOT EXISTS (SELECT 1 FROM release_voids v WHERE v.release_id=r.id AND v.company_id=r.company_id)").bind(auth.user.company_id, orderId).first<{ quantity: number }>();
  if (order.quantity < Number(released?.quantity ?? 0)) return json({ error: `Order quantity cannot be below the ${released?.quantity ?? 0} units already released`, fields: { quantity: "below_released" } }, 422);
  const previousLines = await env.DB.prepare("SELECT line_no,item_description,quantity FROM po_lines WHERE company_id=? AND po_id=? ORDER BY line_no")
    .bind(auth.user.company_id, orderId).all<{ line_no: number; item_description: string; quantity: number }>();
  if (Number(released?.quantity ?? 0) > 0 && order.lines.length < previousLines.results.length) return json({ error: "Released PO lines cannot be removed" }, 422);
  if (Number(released?.quantity ?? 0) > 0) {
    const releaseRows = await env.DB.prepare("SELECT r.quantity,r.payload_json FROM workspace_records r WHERE r.company_id=? AND r.parent_id=? AND r.record_type='release' AND NOT EXISTS (SELECT 1 FROM release_voids v WHERE v.release_id=r.id AND v.company_id=r.company_id)")
      .bind(auth.user.company_id, orderId).all<{ quantity: number; payload_json: string }>();
    let legacyTotal = 0;
    const specificByLine = new Map<number, number>();
    for (const row of releaseRows.results) {
      let releasePayload: Record<string, unknown> = {};
      try { releasePayload = JSON.parse(row.payload_json) as Record<string, unknown>; } catch { /* preserve the quantity below as a legacy allocation */ }
      if (!Array.isArray(releasePayload.lines) || !releasePayload.lines.length) { legacyTotal += row.quantity; continue; }
      for (const item of releasePayload.lines) {
        if (!item || typeof item !== "object") continue;
        const line = item as Record<string, unknown>, lineNo = Number(line.lineNo), quantity = Number(line.quantity);
        if (Number.isSafeInteger(lineNo) && Number.isSafeInteger(quantity)) specificByLine.set(lineNo, (specificByLine.get(lineNo) ?? 0) + quantity);
      }
    }
    let priorCapacity = 0;
    for (const currentLine of previousLines.results) {
      const nextLine = order.lines[currentLine.line_no - 1] as Record<string, unknown> | undefined;
      const legacyAllocated = Math.min(currentLine.quantity, Math.max(0, legacyTotal - priorCapacity));
      const alreadyReleased = legacyAllocated + (specificByLine.get(currentLine.line_no) ?? 0);
      if (!nextLine || Number(nextLine.quantity) < alreadyReleased) return json({ error: `Line ${currentLine.line_no} quantity cannot be below its ${alreadyReleased} released units`, fields: { lines: "below_released" } }, 422);
      if (alreadyReleased > 0 && String(nextLine.item ?? "").trim() !== currentLine.item_description) return json({ error: `Line ${currentLine.line_no} description cannot change after units have been released`, fields: { lines: "released_line_locked" } }, 422);
      priorCapacity += currentLine.quantity;
    }
  }
  const normalizedPo = order.po.trim().toLocaleUpperCase("en-US");
  const duplicate = await env.DB.prepare("SELECT id FROM workspace_records WHERE company_id=? AND record_type='order' AND record_key=? AND id<>?").bind(auth.user.company_id, normalizedPo, orderId).first();
  if (duplicate) return json({ error: "That PO number already exists" }, 409);
  const requestId = request.headers.get("cf-ray") ?? uuid7(), now = new Date(Math.max(Date.now(), Date.parse(before.updated_at) + 1)).toISOString();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE workspace_records SET record_key=?,quantity=?,payload_json=?,updated_at=? WHERE id=? AND company_id=? AND updated_at=?")
      .bind(normalizedPo, order.quantity, JSON.stringify(order), now, orderId, auth.user.company_id, before.updated_at),
    env.DB.prepare("DELETE FROM po_lines WHERE company_id=? AND po_id=? AND EXISTS(SELECT 1 FROM workspace_records WHERE id=? AND company_id=? AND updated_at=?)")
      .bind(auth.user.company_id, orderId, orderId, auth.user.company_id, now),
  ];
  order.lines.forEach((value, index) => {
    const line = value as Record<string, unknown>;
    statements.push(env.DB.prepare("INSERT INTO po_lines(id,company_id,po_id,line_no,item_description,specification,hs_code,quantity,quantity_unit,unit_rate,line_amount,net_weight_kg,gross_weight_kg,marks,created_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM workspace_records WHERE id=? AND company_id=? AND updated_at=?)")
      .bind(uuid7(), auth.user.company_id, orderId, index + 1, String(line.item).trim(), String(line.spec ?? "").trim() || null, String(line.hsCode ?? "").trim() || null, Number(line.quantity), String(line.quantityUnit ?? "units"), line.unitRate == null || line.unitRate === "" ? null : String(line.unitRate), line.lineAmount == null || line.lineAmount === "" ? null : String(line.lineAmount), line.netWeight == null || line.netWeight === "" ? null : String(line.netWeight), line.grossWeight == null || line.grossWeight === "" ? null : String(line.grossWeight), String(line.marks ?? "").trim() || null, now, orderId, auth.user.company_id, now));
  });
  statements.push(env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'order',?,'updated',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM workspace_records WHERE id=? AND company_id=? AND updated_at=?)")
    .bind(uuid7(), auth.user.company_id, orderId, JSON.stringify([{ field: "payload", from: null, to: { po: normalizedPo, quantity: order.quantity } }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId, "workspace", orderId, auth.user.company_id, now));
  try {
    const results = await env.DB.batch(statements);
    if (!results[0]?.meta.changes) return json({ error: "Purchase order changed while you were editing. Reload and try again." }, 409);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Purchase order could not be updated";
    return json({ error: message.includes("UNIQUE") ? "That PO number already exists" : "Purchase order could not be updated" }, message.includes("UNIQUE") ? 409 : 422);
  }
  return json({ order: { ...order, updatedAt: now, ...(held ? { status: "on_hold" } : {}) } });
}

async function workspaceRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>): Promise<Response> {
  const { user } = auth;
  if (request.method === "GET") {
    if (!(await authorize(env, user, "workspace", "read"))) return json({ error: "Forbidden" }, 403);
    const result = await env.DB.prepare(
      "SELECT id,record_type,parent_id,payload_json,created_at FROM workspace_records WHERE company_id=? ORDER BY created_at DESC LIMIT 20000",
    ).bind(user.company_id).all<{ id: string; record_type: string; parent_id: string | null; payload_json: string; created_at: string }>();
    const workspace = { orders: [] as Array<Record<string, unknown>>, releases: [] as unknown[], documents: [] as unknown[], activity: [] as unknown[] };
    for (const row of result.results) {
      let payload: unknown;
      try { payload = JSON.parse(row.payload_json); } catch { continue; }
      if (row.record_type === "order" && payload && typeof payload === "object" && !Array.isArray(payload)) workspace.orders.push(payload as Record<string,unknown>);
      else if (row.record_type === "release") workspace.releases.push(payload);
      else if (row.record_type === "document") workspace.documents.push(payload);
      else if (row.record_type === "activity") workspace.activity.push(payload);
    }
    const voidRows = await env.DB.prepare("SELECT release_id,reason,voided_at FROM release_voids WHERE company_id=?")
      .bind(user.company_id).all<{ release_id: string; reason: string; voided_at: string }>();
    const voidedReleases = new Map(voidRows.results.map((row) => [row.release_id, row]));
    const cancelledRows = await env.DB.prepare("SELECT order_id,reason,cancelled_at FROM order_cancellations WHERE company_id=?")
      .bind(user.company_id).all<{ order_id: string; reason: string; cancelled_at: string }>();
    const cancelledOrders = new Map(cancelledRows.results.map((row) => [row.order_id, row]));
    const heldRows = await env.DB.prepare("SELECT order_id,reason,held_at FROM order_holds WHERE company_id=?")
      .bind(user.company_id).all<{ order_id: string; reason: string; held_at: string }>();
    const heldOrders = new Map(heldRows.results.map((row) => [row.order_id, row]));
    for (const order of workspace.orders) {
      const row = cancelledOrders.get(String(order.id));
      if (row) Object.assign(order, { isCancelled: true, cancellationReason: row.reason, cancelledAt: row.cancelled_at });
      const hold = heldOrders.get(String(order.id));
      if (hold && !row) Object.assign(order, { status: "on_hold", holdReason: hold.reason, heldAt: hold.held_at });
    }
    for (const release of workspace.releases) {
      if (!release || typeof release !== "object" || Array.isArray(release)) continue;
      const row = voidedReleases.get(String((release as Record<string, unknown>).id));
      if (row) Object.assign(release, { voidedAt: row.voided_at, voidReason: row.reason });
    }
    for (const document of workspace.documents) {
      if (!document || typeof document !== "object" || Array.isArray(document)) continue;
      const releaseId = (document as Record<string, unknown>).releaseId;
      if (typeof releaseId === "string" && voidedReleases.has(releaseId)) Object.assign(document, { isVoided: true });
    }
    const lineRows=await env.DB.prepare("SELECT id,po_id,line_no,item_description,specification,hs_code,quantity,quantity_unit,unit_rate,line_amount,net_weight_kg,gross_weight_kg,marks FROM po_lines WHERE company_id=? ORDER BY po_id,line_no").bind(user.company_id).all<Record<string,unknown> & {po_id:string}>();
    const linesByOrder=new Map<string,Record<string,unknown>[]>();
    for(const {po_id,...line} of lineRows.results){const rows=linesByOrder.get(po_id)||[];rows.push(line);linesByOrder.set(po_id,rows)}
    for(const order of workspace.orders){const lines=linesByOrder.get(String(order.id));if(lines?.length)order.lines=lines.map((line,index)=>({id:line.id,lineNo:index+1,item:line.item_description,spec:line.specification,hsCode:line.hs_code,quantity:line.quantity,quantityUnit:line.quantity_unit,unitRate:line.unit_rate,lineAmount:line.line_amount,netWeight:line.net_weight_kg,grossWeight:line.gross_weight_kg,marks:line.marks}))}
    return json({ workspace, count: result.results.length });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await authorize(env, user, "workspace", "create"))) return json({ error: "Forbidden" }, 403);
  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > 2_000_000) return json({ error: "Request body is too large" }, 413);
    body = JSON.parse(raw);
  } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body || typeof body !== "object" || !Array.isArray((body as { records?: unknown }).records)) return json({ error: "Provide records" }, 400);
  const records = (body as { records: unknown[] }).records;
  if (!records.length || records.length > 50) return json({ error: "Save 1 to 50 records per request" }, 400);
  const importBody = body as { import_job_id?: unknown; chunk_index?: unknown; row_start?: unknown; row_end?: unknown };
  let importChunk: { jobId: string; chunkIndex: number; hash: string; rowStart: number | null; rowEnd: number | null } | null = null;
  if (importBody.import_job_id !== undefined || importBody.chunk_index !== undefined) {
    if (typeof importBody.import_job_id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(importBody.import_job_id) || !Number.isSafeInteger(importBody.chunk_index) || Number(importBody.chunk_index) < 0) return json({ error: "Invalid import job chunk metadata" }, 400);
    const job = await env.DB.prepare("SELECT id,status,next_chunk_index FROM import_jobs WHERE id=? AND company_id=?").bind(importBody.import_job_id, user.company_id).first<{ id: string; status: string; next_chunk_index: number }>();
    if (!job) return json({ error: "Import job not found" }, 404);
    if (job.status !== "receiving") return json({ error: "Import job is no longer receiving chunks" }, 409);
    const chunkIndex = Number(importBody.chunk_index);
    const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(records)));
    const hash = Array.from(new Uint8Array(hashBuffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const priorChunk = await env.DB.prepare("SELECT chunk_hash,record_count FROM import_job_chunks WHERE job_id=? AND chunk_index=?").bind(job.id, chunkIndex).first<{ chunk_hash: string; record_count: number }>();
    if (priorChunk) return priorChunk.chunk_hash === hash && priorChunk.record_count === records.length
      ? json({ saved: records.length, duplicate: true })
      : json({ error: "This import chunk index was already used with different data" }, 409);
    if (job.next_chunk_index !== chunkIndex) return json({ error: "Import resume point changed", expected_chunk_index: job.next_chunk_index }, 409);
    const rowStart = Number.isSafeInteger(importBody.row_start) && Number(importBody.row_start) > 0 ? Number(importBody.row_start) : null;
    const rowEnd = Number.isSafeInteger(importBody.row_end) && Number(importBody.row_end) >= (rowStart ?? 0) ? Number(importBody.row_end) : null;
    importChunk = { jobId: job.id, chunkIndex, hash, rowStart, rowEnd };
  }
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  if (importChunk) {
    statements.push(env.DB.prepare("INSERT INTO import_job_chunks(job_id,chunk_index,chunk_hash,record_count,row_start,row_end,saved_at) VALUES(?,?,?,?,?,?,?)")
      .bind(importChunk.jobId, importChunk.chunkIndex, importChunk.hash, records.length, importChunk.rowStart, importChunk.rowEnd, now));
    statements.push(env.DB.prepare("UPDATE import_jobs SET records_saved=records_saved+?,next_chunk_index=next_chunk_index+1,updated_at=? WHERE id=? AND company_id=? AND status='receiving' AND next_chunk_index=?")
      .bind(records.length, now, importChunk.jobId, user.company_id, importChunk.chunkIndex));
  }
  for (const value of records) {
    if (!value || typeof value !== "object") return json({ error: "Invalid record" }, 400);
    const item = value as { id?: unknown; type?: unknown; payload?: unknown };
    if (typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(item.id) || !["order", "release", "document", "activity"].includes(String(item.type)) || !item.payload || typeof item.payload !== "object" || Array.isArray(item.payload)) return json({ error: "Invalid record shape" }, 400);
    const type = item.type as "order" | "release" | "document" | "activity";
    const payload = item.payload as Record<string, unknown>;
    const canWriteType = user.role === "admin" || user.role === "manager" || type === "activity" ||
      (user.role === "sales" && (type === "order" || type === "document")) ||
      (user.role === "dispatch" && (type === "release" || type === "document")) ||
      (user.role === "accounts" && type === "document");
    if (!canWriteType) return json({ error: "Your role cannot create this record type" }, 403);
    if (type === "document" && ((user.role === "dispatch" && payload.type !== "Packing list") || (user.role === "accounts" && payload.type !== "Invoice"))) return json({ error: "Your role cannot create this document type" }, 403);
    if (payload.id !== item.id) return json({ error: "Record ID mismatch" }, 400);
    if (type === "order" && (typeof payload.po !== "string" || !payload.po.trim() || typeof payload.customer !== "string" || !payload.customer.trim() || typeof payload.item !== "string" || !payload.item.trim() || typeof payload.quantity !== "number" || !Number.isSafeInteger(payload.quantity) || payload.quantity <= 0 || typeof payload.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload.date))) return json({ error: "Purchase order is incomplete or invalid" }, 422);
    if(type==="order"&&payload.lines!==undefined){if(!Array.isArray(payload.lines)||payload.lines.length<1||payload.lines.length>100)return json({error:"Provide 1 to 100 purchase order lines",fields:{lines:"invalid"}},422);const lineQty=payload.lines.reduce((sum,value)=>{if(!value||typeof value!=="object")return NaN;const line=value as Record<string,unknown>;if(typeof line.item!=="string"||!line.item.trim()||typeof line.quantity!=="number"||!Number.isSafeInteger(line.quantity)||line.quantity<=0)return NaN;return sum+line.quantity},0);if(!Number.isSafeInteger(lineQty)||lineQty!==payload.quantity)return json({error:"Line quantities must be positive whole numbers and add up to the order quantity",fields:{lines:"quantity_total_mismatch"}},422)}
    if (type === "release" && (typeof payload.orderId !== "string" || typeof payload.quantity !== "number" || !Number.isSafeInteger(payload.quantity) || payload.quantity <= 0 || typeof payload.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload.date))) return json({ error: "Release is incomplete or invalid" }, 422);
    if (type === "release" && payload.lines !== undefined) {
      if (!Array.isArray(payload.lines) || payload.lines.length < 1 || payload.lines.length > 100) return json({ error: "Provide 1 to 100 release line quantities", fields: { lines: "invalid" } }, 422);
      const seen = new Set<number>();
      const sum = payload.lines.reduce((total, value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return NaN;
        const line = value as Record<string, unknown>, lineNo = Number(line.lineNo), lineQuantity = Number(line.quantity);
        if (!Number.isSafeInteger(lineNo) || lineNo < 1 || seen.has(lineNo) || !Number.isSafeInteger(lineQuantity) || lineQuantity < 1) return NaN;
        seen.add(lineNo); return total + lineQuantity;
      }, 0);
      if (!Number.isSafeInteger(sum) || sum !== payload.quantity) return json({ error: "Release line quantities must be positive, unique, and add up to the release quantity", fields: { lines: "quantity_total_mismatch" } }, 422);
    }
    if (type === "document" && (typeof payload.orderId !== "string" || typeof payload.number !== "string" || !payload.number.trim() || !["Invoice", "Packing list"].includes(String(payload.type)))) return json({ error: "Document is incomplete or invalid" }, 422);
    if (type === "activity" && (typeof payload.text !== "string" || payload.text.length > 500)) return json({ error: "Activity entry is invalid" }, 422);
    const payloadJson = JSON.stringify(payload);
    if (payloadJson.length > 100_000) return json({ error: "Record is too large" }, 413);
    const parentId = type === "release" || type === "document" ? String(payload.orderId) : null;
    const quantity = type === "order" || type === "release" ? Number(payload.quantity) : null;
    const recordKey = type === "order" ? String(payload.po).trim().toLocaleUpperCase("en-US") : type === "document" ? `${String(payload.type)}:${String(payload.number).trim().toLocaleUpperCase("en-US")}` : null;
    statements.push(env.DB.prepare("INSERT INTO workspace_records(id,company_id,record_type,parent_id,record_key,quantity,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .bind(item.id, user.company_id, type, parentId, recordKey, quantity, payloadJson, now, now));
    if(type==="order"){
      const legacyLine={item:String(payload.item),spec:String(payload.spec||""),quantity:Number(payload.quantity),quantityUnit:String(payload.quantityUnit||"units"),lineAmount:payload.totalAmount??null,netWeight:payload.netWeight??null,grossWeight:payload.grossWeight??null,marks:payload.marks??null};
      const lines=(Array.isArray(payload.lines)?payload.lines:[legacyLine]) as Array<Record<string,unknown>>;
      lines.forEach((line,index)=>statements.push(env.DB.prepare("INSERT OR IGNORE INTO po_lines(id,company_id,po_id,line_no,item_description,specification,hs_code,quantity,quantity_unit,unit_rate,line_amount,net_weight_kg,gross_weight_kg,marks,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(uuid7(),user.company_id,item.id,index+1,String(line.item||line.item_description||""),String(line.spec||line.specification||"")||null,String(line.hsCode||line.hs_code||"")||null,Number(line.quantity),String(line.quantityUnit||line.quantity_unit||"units"),line.unitRate==null&&line.unit_rate==null?null:String(line.unitRate??line.unit_rate),line.lineAmount==null&&line.line_amount==null?null:String(line.lineAmount??line.line_amount),line.netWeight==null&&line.net_weight_kg==null?null:String(line.netWeight??line.net_weight_kg),line.grossWeight==null&&line.gross_weight_kg==null?null:String(line.grossWeight??line.gross_weight_kg),String(line.marks||"")||null,now)));
    }
    if (type !== "activity") statements.push(env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,?,?,?,?,?,?,?,? WHERE changes()>0")
      .bind(uuid7(), user.company_id, type, item.id, "created", "[]", actorId(env, user.id), request.headers.get("cf-connecting-ip"), request.headers.get("cf-ray") ?? uuid7(), "workspace"));
  }
  try {
    await env.DB.batch(statements);
    const savedRows = await env.DB.prepare(`SELECT id,payload_json FROM workspace_records WHERE company_id=? AND id IN (${records.map(() => "?").join(",")})`)
      .bind(user.company_id, ...records.map((row) => (row as { id: string }).id)).all<{ id: string; payload_json: string }>();
    const byId = new Map(savedRows.results.map((row) => [row.id, row.payload_json]));
    if (records.some((row) => byId.get((row as { id: string }).id) !== JSON.stringify((row as { payload: unknown }).payload))) return json({ error: "A record ID already exists with different data" }, 409);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : "Workspace save failed";
    if (importChunk && (message.includes("UNIQUE") || message.includes("import_chunk_out_of_order"))) {
      const savedChunk = await env.DB.prepare("SELECT chunk_hash,record_count FROM import_job_chunks WHERE job_id=? AND chunk_index=?").bind(importChunk.jobId, importChunk.chunkIndex).first<{ chunk_hash: string; record_count: number }>();
      if (savedChunk?.chunk_hash === importChunk.hash && savedChunk.record_count === records.length) return json({ saved: records.length, duplicate: true });
      const job = await env.DB.prepare("SELECT next_chunk_index FROM import_jobs WHERE id=? AND company_id=?").bind(importChunk.jobId, user.company_id).first<{ next_chunk_index: number }>();
      if (job && job.next_chunk_index !== importChunk.chunkIndex) return json({ error: "Import resume point changed", expected_chunk_index: job.next_chunk_index }, 409);
    }
    const status = message.includes("UNIQUE") ? 409 : 422;
    const detail = message.includes("workspace_release_exceeds_order") ? "Release quantity exceeds the remaining order quantity" : message.includes("workspace_release_line_exceeds_remaining") ? "A release line exceeds its remaining units" : message.includes("workspace_release_lines_total_mismatch") ? "Release line quantities do not match the release total" : message.includes("workspace_order_cancelled") ? "Cancelled purchase orders cannot receive releases" : message.includes("workspace_order_on_hold") ? "Purchase orders on hold cannot receive releases" : message.includes("workspace_parent_order_required") ? "The linked order was not found in this company" : message.includes("UNIQUE") ? "The record ID or document/order number already exists" : "Record could not be saved";
    return json({ error: detail }, status);
  }
  return json({ saved: records.length }, 201);
}

async function importJobsRoute(request: Request, env: Env, auth: NonNullable<Awaited<ReturnType<typeof authenticate>>>): Promise<Response> {
  const companyId = auth.user.company_id;
  const pathname = new URL(request.url).pathname;
  const match = pathname.match(/^\/api\/v1\/import-jobs\/([A-Za-z0-9_-]{1,80})(?:\/(complete))?$/);
  if (request.method === "POST" && !match) {
    if (!(await authorize(env, auth.user, "workspace", "create"))) return json({ error: "Forbidden" }, 403);
    let body: unknown;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Provide import job details" }, 400);
    const input = body as Record<string, unknown>;
    const id = typeof input.id === "string" ? input.id : "";
    const fileHash = typeof input.file_hash === "string" ? input.file_hash.toLowerCase() : "";
    const fileName = typeof input.file_name === "string" ? input.file_name.trim().slice(0, 255) : "";
    const expectedRecords = Number(input.expected_records);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !/^[a-f0-9]{64}$/.test(fileHash) || !fileName || !Number.isSafeInteger(expectedRecords) || expectedRecords < 0 || expectedRecords > 5000) return json({ error: "Import job details are invalid" }, 422);
    const now = new Date().toISOString();
    try {
      const requestId = request.headers.get("cf-ray") ?? uuid7();
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO import_jobs(id,company_id,file_hash,file_name,expected_records,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
          .bind(id, companyId, fileHash, fileName, expectedRecords, now, now),
        env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'import_job',?,'started',?,?,?,?,'import' WHERE changes()>0")
          .bind(uuid7(), companyId, id, JSON.stringify([{ field: "file_name", from: null, to: fileName }, { field: "expected_records", from: null, to: expectedRecords }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId),
      ]);
      const job = await env.DB.prepare("SELECT id,file_hash,file_name,expected_records,records_saved,next_chunk_index,status,created_at,updated_at,completed_at FROM import_jobs WHERE id=? AND company_id=?")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!job || job.file_hash !== fileHash) return json({ error: "Import job ID conflicts with another file" }, 409);
      return json({ job }, 200);
    } catch {
      return json({ error: "Could not start the import job" }, 422);
    }
  }
  if (!match) return json({ error: "Import job not found" }, 404);
  const jobId = match[1];
  if (request.method === "GET" && !match[2]) {
    if (!(await authorize(env, auth.user, "workspace", "read"))) return json({ error: "Forbidden" }, 403);
    const job = await env.DB.prepare("SELECT id,file_hash,file_name,expected_records,records_saved,next_chunk_index,status,created_at,updated_at,completed_at FROM import_jobs WHERE id=? AND company_id=?")
      .bind(jobId, companyId).first<Record<string, unknown>>();
    if (!job) return json({ error: "Import job not found" }, 404);
    const chunks = await env.DB.prepare("SELECT chunk_index,record_count,row_start,row_end,saved_at FROM import_job_chunks WHERE job_id=? ORDER BY chunk_index")
      .bind(jobId).all<Record<string, unknown>>();
    return json({ job, chunks: chunks.results });
  }
  if (request.method === "POST" && match[2] === "complete") {
    if (!(await authorize(env, auth.user, "workspace", "create"))) return json({ error: "Forbidden" }, 403);
    const job = await env.DB.prepare("SELECT expected_records,records_saved,status FROM import_jobs WHERE id=? AND company_id=?")
      .bind(jobId, companyId).first<{ expected_records: number; records_saved: number; status: string }>();
    if (!job) return json({ error: "Import job not found" }, 404);
    if (job.status === "complete") return json({ status: "complete", records_saved: job.records_saved });
    if (job.records_saved !== job.expected_records) return json({ error: "Import is not complete yet", records_saved: job.records_saved, expected_records: job.expected_records }, 409);
    const completedAt = new Date().toISOString();
    const requestId = request.headers.get("cf-ray") ?? uuid7();
    await env.DB.batch([
      env.DB.prepare("UPDATE import_jobs SET status='complete',completed_at=?,updated_at=? WHERE id=? AND company_id=? AND status='receiving'")
        .bind(completedAt, completedAt, jobId, companyId),
      env.DB.prepare("INSERT INTO audit_log(id,company_id,entity_type,entity_id,action,changes_json,user_id,ip,request_id,source) SELECT ?,?,'import_job',?,'completed',?,?,?,?,'import' WHERE changes()>0")
        .bind(uuid7(), companyId, jobId, JSON.stringify([{ field: "status", from: "receiving", to: "complete" }, { field: "records_saved", from: null, to: job.records_saved }]), actorId(env, auth.user.id), request.headers.get("cf-connecting-ip"), requestId),
    ]);
    return json({ status: "complete", records_saved: job.records_saved, completed_at: completedAt });
  }
  return json({ error: "Method not allowed" }, 405);
}

async function route(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (env.DEMO_MODE === "true" && ["/api/v1/auth/bootstrap-admin", "/api/v1/auth/login", "/api/v1/auth/logout"].includes(url.pathname)) {
      return json({ error: "Authentication is disabled in demo mode" }, 404);
    }
    if (url.pathname === "/api/v1/auth/bootstrap-admin" && request.method === "POST") return bootstrapAdmin(request, env);
    if (url.pathname === "/api/v1/auth/login" && request.method === "POST") return login(request, env);
    const auth = env.DEMO_MODE === "true" ? demoAuth : await authenticate(request, env);
    const publicFxRead = ["/api/v1/fx/latest", "/api/v1/fx/status", "/api/v1/fx/history", "/api/v1/convert", "/api/fx"].includes(url.pathname) && request.method === "GET";
    if (url.pathname.startsWith("/api/v1/") && !auth && !["/api/v1/currencies"].includes(url.pathname) && !publicFxRead) return json({ error: "Authentication required" }, 401);
    if (url.pathname === "/api/v1/auth/me" && request.method === "GET" && auth) return json({ user: auth.user, demo_mode: env.DEMO_MODE === "true" });
    if (url.pathname === "/api/v1/auth/logout" && request.method === "POST" && auth) return logout(request, env, auth);
    if (url.pathname === "/api/v1/settings/company" && auth && ["GET", "PATCH"].includes(request.method)) {
      return settingsRoute(request, env, auth, request.method as "GET" | "PATCH");
    }
    if (url.pathname === "/api/v1/exchange-rates" && auth) return exchangeRateRoute(request, env, auth);
    if ((url.pathname.startsWith("/api/v1/fx/") || url.pathname === "/api/fx") && (auth || publicFxRead)) return fxRoute(request, env, auth?.user.company_id ?? "nexus-engitech", auth?.user.role ?? "viewer");
    if (url.pathname === "/api/v1/convert" && publicFxRead) return fxRoute(request, env, "nexus-engitech", "viewer");
    if (url.pathname === "/api/v1/settings/backups" && auth) return json({ error: "Backups are temporarily unavailable for this demo because R2 storage is not configured." }, 503);
    if (url.pathname === "/api/v1/audit-log" && auth) return auditLogRoute(request, env, auth);
    if ((url.pathname === "/api/v1/vendors" || url.pathname.startsWith("/api/v1/vendors/")) && auth) return vendorsRoute(request, env, auth);
    if ((url.pathname === "/api/v1/customers" || url.pathname.startsWith("/api/v1/customers/")) && auth) return customersRoute(request, env, auth);
    if ((url.pathname === "/api/v1/consignees" || url.pathname.startsWith("/api/v1/consignees/")) && auth) return consigneesRoute(request, env, auth);
    const voidReleaseMatch = url.pathname.match(/^\/api\/v1\/releases\/([A-Za-z0-9_-]{1,80})\/void$/);
    if (voidReleaseMatch && auth) return voidReleaseRoute(request, env, auth, voidReleaseMatch[1]);
    const cancelOrderMatch = url.pathname.match(/^\/api\/v1\/orders\/([A-Za-z0-9_-]{1,80})\/cancel$/);
    if (cancelOrderMatch && auth) return cancelOrderRoute(request, env, auth, cancelOrderMatch[1]);
    const holdOrderMatch = url.pathname.match(/^\/api\/v1\/orders\/([A-Za-z0-9_-]{1,80})\/hold$/);
    if (holdOrderMatch && auth) return setOrderHoldRoute(request, env, auth, holdOrderMatch[1]);
    const editOrderMatch = url.pathname.match(/^\/api\/v1\/orders\/([A-Za-z0-9_-]{1,80})$/);
    if (editOrderMatch && auth && request.method === "PATCH") return editOrderRoute(request, env, auth, editOrderMatch[1]);
    if (url.pathname.startsWith("/api/v1/import-jobs") && auth) return importJobsRoute(request, env, auth);
    if (url.pathname === "/api/v1/workspace" && auth) return workspaceRoute(request, env, auth);
    if (url.pathname === "/health" || url.pathname === "/api/health") {
      try {
        await env.DB.prepare("SELECT 1 AS ok").first();
        return json({ status: "ok", database: "ok", timestamp: new Date().toISOString() });
      } catch {
        return json({ status: "degraded", database: "unavailable" }, 503);
      }
    }
    if (url.pathname === "/favicon.ico") return Response.redirect(new URL("/favicon.svg", request.url).toString(), 302);
    if (url.pathname === "/api/v1/currencies" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT code, name, symbol, decimals, is_top, top_rank FROM currencies WHERE is_active = 1 ORDER BY CASE WHEN top_rank IS NULL THEN 1 ELSE 0 END, top_rank, name LIMIT 200",
        ).all();
        return json({ currencies: results });
      } catch {
        return json({ error: "Currency reference data is unavailable" }, 503);
      }
    }
    const printDocumentMatch = url.pathname.match(/^\/documents\/([A-Za-z0-9_-]{1,80})\/print$/);
    if (request.method === "GET" && printDocumentMatch) {
      const shellUrl = new URL(request.url);
      shellUrl.pathname = "/index.html";
      const shell = await env.ASSETS.fetch(new Request(shellUrl, request));
      if (!shell.ok) return shell;
      const html = await shell.text();
      const clientScript = /<script\b[^>]*\bsrc=["'](app\.js(?:\?[^"']*)?)["'][^>]*><\/script>/i;
      const scriptMatch = html.match(clientScript);
      if (!scriptMatch) return new Response("The document print page could not be prepared.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      const script = `<script>window.NEXUS_PRINT_DOCUMENT_ID=${JSON.stringify(printDocumentMatch[1])};</script>`;
      return new Response(html.replace(clientScript, `${script}<script type="module" src="${scriptMatch[1]}"></script>`), {
        status: shell.status,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
}

async function secure(response: Response, request: Request): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", "default-src 'self'; img-src 'self' data: blob:; font-src 'self' https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (new URL(request.url).protocol === "https:") headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  if (new URL(request.url).pathname.startsWith("/api/") && response.status >= 400) {
    let body: Record<string, unknown> = {};
    try { const parsed: unknown = await response.clone().json(); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>; } catch { body = {}; }
    const requestId = request.headers.get("cf-ray") ?? uuid7();
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(apiErrorPayload(response.status, body, requestId)), { status: response.status, statusText: response.statusText, headers });
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try { return secure(await route(request, env), request); }
    catch (error) {
      const requestId = request.headers.get("cf-ray") ?? uuid7();
      console.error(JSON.stringify({ event: "request_failed", request_id: requestId, error: error instanceof Error ? error.name : "UnknownError" }));
      return secure(json({ code: "INTERNAL_ERROR", message: "Internal server error", request_id: requestId }, 500), request);
    }
  },
  async scheduled(controller: ScheduledController, env: Env, context: ExecutionContext): Promise<void> {
    context.waitUntil((async () => {
      if (controller.cron === "0 * * * *") { await refreshFx(env); return; }
      if (controller.cron !== "30 20 * * *") return;
      await env.DB.prepare("DELETE FROM auth_rate_limits WHERE window_started_at < ?").bind(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()).run();
    })());
  },
};
