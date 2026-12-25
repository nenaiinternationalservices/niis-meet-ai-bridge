const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json());

const PORT = process.env.PORT || 10000;
const MEET_URL = (process.env.MEET_URL || "https://meet.google.com/noz-rrwp-gdw").trim();
const BRIDGE_API_KEY = (process.env.BRIDGE_API_KEY || "").trim();

const rawSupabaseUrl = (process.env.SUPABASE_URL || "").trim();
const SUPABASE_URL = /^https?:\/\//i.test(rawSupabaseUrl)
  ? rawSupabaseUrl
  : "https://esiseqtolvsiqtpwijbk.supabase.co";

const SUPABASE_SECRET_KEY = (
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  ""
).trim();

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

if (!SUPABASE_SECRET_KEY) {
  console.warn("Warning: SUPABASE_SECRET_KEY is not set.");
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

function requireBridgeAuth(req, res, next) {
  if (!BRIDGE_API_KEY) return next();
  const auth = req.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (token !== BRIDGE_API_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  return next();
}

const rateBuckets = new Map();
function rateLimit(maxPerMinute) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const windowMs = 60_000;

    const entry = rateBuckets.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count += 1;
    rateBuckets.set(key, entry);

    if (entry.count > maxPerMinute) {
      return res.status(429).json({
        ok: false,
        error: "Too many requests. Please wait a minute and try again.",
      });
    }
    return next();
  };
}

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    meetUrl: MEET_URL,
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    geminiModel: GEMINI_MODEL,
    authEnabled: Boolean(BRIDGE_API_KEY),
    verifyField: "application_ref (fallback: passport_number / email_id)",
  });
});

app.post("/verify-applicant", requireBridgeAuth, rateLimit(30), async (req, res) => {
  try {
    const application_id = String(req.body?.application_id || "").trim();
    const verification_code = String(
      req.body?.verification_code || req.body?.application_ref || ""
    ).trim();

    if (!application_id || !verification_code) {
      return res.status(400).json({
        ok: false,
        error: "application_id and verification_code are required",
      });
    }

    const { data, error } = await supabase
      .from("niis_applications")
      .select(
        "id, application_ref, passport_number, email_id, status, current_step, biometric_number, locked_by_admin, admin_lock_reason, recheck_required, needs_physical_agent"
      )
      .eq("id", application_id)
      .single();

    if (error || !data) {
      return res.status(404).json({
        ok: false,
        error: "Application not found",
        details: error?.message || null,
      });
    }

    const codeLower = verification_code.toLowerCase();
    const expectedRef = String(data.application_ref || "").trim().toLowerCase();
    const expectedPassport = String(data.passport_number || "").trim().toLowerCase();
    const expectedEmail = String(data.email_id || "").trim().toLowerCase();

    let verified = false;
    let matchedBy = null;

    if (expectedRef) {
      verified = codeLower === expectedRef;
      if (verified) matchedBy = "application_ref";
    } else {
      if (expectedPassport && codeLower === expectedPassport) {
        verified = true;
        matchedBy = "passport_number";
      } else if (expectedEmail && codeLower === expectedEmail) {
        verified = true;
        matchedBy = "email_id";
      }
    }

    if (!verified) {
      return res.status(403).json({
        ok: false,
        error: expectedRef
          ? "Verification code does not match application_ref"
          : "application_ref is not set; enter matching passport_number or email_id",
      });
    }

    const skipBiometric = Boolean(data.biometric_number);

    return res.json({
      ok: true,
      verified: true,
      matchedBy,
      meetUrl: MEET_URL,
      skipBiometric,
      application: {
        id: data.id,
        application_ref: data.application_ref,
        status: data.status,
        current_step: data.current_step,
        biometric_number: data.biometric_number,
        locked_by_admin: data.locked_by_admin,
        admin_lock_reason: data.admin_lock_reason,
        recheck_required: data.recheck_required,
        needs_physical_agent: data.needs_physical_agent,
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/ask-ai", requireBridgeAuth, rateLimit(20), async (req, res) => {
  try {
    const application_id = req.body?.application_id
      ? String(req.body.application_id).trim()
      : null;
    const question = String(req.body?.question || "").trim();
    const context = req.body?.context || null;

    if (!question) {
      return res.status(400).json({ ok: false, error: "question is required" });
    }

    if (!GEMINI_API_KEY) {
      return res.status(500).json({ ok: false, error: "GEMINI_API_KEY is not configured" });
    }

    let appSummary = null;
    if (application_id) {
      const { data: appRow, error: appErr } = await supabase
        .from("niis_applications")
        .select(
          "id, application_ref, status, current_step, biometric_number, locked_by_admin, admin_lock_reason, recheck_required, needs_physical_agent"
        )
        .eq("id", application_id)
        .single();

      if (appErr || !appRow) {
        return res.status(404).json({ ok: false, error: "Application not found" });
      }
      appSummary = appRow;
    }

    const systemPrompt = [
      "You are the NIIS Virtual Helpdesk and interview assistant.",
      "Give clear, concise, factual answers.",
      "Never claim you changed an application status, unlocked an admin lock, or queued a review unless explicitly told so.",
      "If asked about account locks or status overrides, tell the applicant an admin must review it.",
    ].join(" ");

    const userPrompt = JSON.stringify({
      application: appSummary,
      context,
      question,
    });

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      GEMINI_MODEL
    )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    const geminiRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      }),
    });

    const geminiJson = await geminiRes.json();
    if (!geminiRes.ok) {
      return res.status(502).json({
        ok: false,
        error: geminiJson?.error?.message || "Gemini request failed",
      });
    }

    const answer =
      geminiJson?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("")
        .trim() || "";

    return res.json({
      ok: true,
      application_id,
      locked_by_admin: appSummary ? Boolean(appSummary.locked_by_admin) : null,
      answer,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/queue-note", requireBridgeAuth, rateLimit(15), async (req, res) => {
  try {
    const application_id = String(req.body?.application_id || "").trim();
    const {
      trigger_source = "meet_ai",
      previous_status = null,
      claimed_status = null,
      previous_step = null,
      claimed_step = null,
      status = "pending",
    } = req.body || {};

    if (!application_id) {
      return res.status(400).json({ ok: false, error: "application_id is required" });
    }

    const { data: appRow, error: appErr } = await supabase
      .from("niis_applications")
      .select("id, locked_by_admin")
      .eq("id", application_id)
      .single();

    if (appErr || !appRow) {
      return res.status(404).json({ ok: false, error: "Application not found" });
    }

    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        error: "Application is locked by admin",
      });
    }

    const { data, error } = await supabase
      .from("niis_ai_check_queue")
      .insert({
        application_id,
        trigger_source,
        previous_status,
        claimed_status,
        previous_step,
        claimed_step,
        status,
      })
      .select()
      .single();

    if (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }

    return res.status(200).json({ ok: true, queued: true, row: data });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NIIS bridge listening on port ${PORT}`);
});
