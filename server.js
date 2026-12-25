import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";

const app = express();
const PORT = process.env.PORT || 10000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || "";
const SHARED_MEET_URL =
  process.env.MEET_URL || "https://meet.google.com/noz-rrwp-gdw";

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

app.use(cors({ origin: true }));
app.use(express.json({ limit: "1mb" }));

// Optional API key check (skip /health so Render health checks pass)
app.use((req, res, next) => {
  if (req.path === "/health" || !BRIDGE_API_KEY) return next();
  const provided = req.header("x-bridge-key") || req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (provided !== BRIDGE_API_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized bridge key." });
  }
  return next();
});

const APP_SELECT_FIELDS = `
  id, application_ref, status, current_step, full_name, email_id,
  nationality, citizenship, dob, date_of_birth, address,
  application_details, why_applying, time_duration,
  passport_number, passport_expiry, passport_expiry_date, name_on_passport,
  biometric_number, recheck_required, recheck_reason,
  needs_physical_agent, physical_reason,
  locked_by_admin, admin_lock_reason,
  interview_status, interview_completed_at, interview_match_score
`;

async function loadApplicant({ application_id, verification_code }) {
  let query = supabase.from("niis_applications").select(APP_SELECT_FIELDS);
  if (application_id) {
    query = query.eq("id", String(application_id).trim());
  } else if (verification_code) {
    query = query.eq("application_ref", String(verification_code).trim());
  } else {
    return { error: "Provide application_id or verification_code.", status: 400 };
  }

  const { data, error } = await query.single();
  if (error || !data) {
    return { error: "Application not found.", status: 404 };
  }

  let matchedBy = application_id ? "id" : "application_ref";
  if (verification_code) {
    const code = String(verification_code).trim().toUpperCase();
    const matchesRef = (data.application_ref || "").toUpperCase() === code;
    const matchesPassport = (data.passport_number || "").toUpperCase() === code;
    const matchesEmail = (data.email_id || "").toUpperCase() === code;
    if (!matchesRef && !matchesPassport && !matchesEmail) {
      return { error: "Verification code did not match.", status: 403 };
    }
    matchedBy = matchesRef ? "application_ref" : matchesPassport ? "passport_number" : "email_id";
  }

  return { appRow: data, matchedBy };
}

function normalizeDate(val) {
  if (!val) return "";
  return String(val).slice(0, 10).trim();
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "niis-bridge",
    sharedMeetUrl: SHARED_MEET_URL,
    geminiConfigured: Boolean(ai),
  });
});

app.post("/verify-applicant", async (req, res) => {
  try {
    const { application_id, verification_code } = req.body || {};
    const result = await loadApplicant({ application_id, verification_code });
    if (result.error) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const appRow = result.appRow;
    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        locked_by_admin: true,
        admin_lock_reason: appRow.admin_lock_reason || "Locked by admin",
        error: "Application is locked by admin.",
      });
    }

    return res.json({
      ok: true,
      matchedBy: result.matchedBy,
      skipBiometric: Boolean(appRow.biometric_number),
      alreadyPassed: appRow.interview_status === "passed",
      meetUrl: SHARED_MEET_URL,
      application: appRow,
    });
  } catch (err) {
    console.error("verify-applicant error:", err);
    return res.status(500).json({ ok: false, error: "Verification failed." });
  }
});

app.post("/ask-ai", async (req, res) => {
  try {
    const { application_id, verification_code, question } = req.body || {};
    if (!question || !String(question).trim()) {
      return res.status(400).json({ ok: false, error: "Question is required." });
    }

    const result = await loadApplicant({ application_id, verification_code });
    if (result.error) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const appRow = result.appRow;
    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        locked_by_admin: true,
        admin_lock_reason: appRow.admin_lock_reason || "Locked by admin",
        error: "Application is locked by admin.",
      });
    }

    if (!ai) {
      return res.status(500).json({ ok: false, error: "GEMINI_API_KEY not configured." });
    }

    const prompt = [
      "You are the NIIS helpdesk assistant. Answer clearly, briefly, and accurately.",
      "Do not invent approvals or claim you unlocked admin locks.",
      `Applicant snapshot: ${JSON.stringify({
        application_ref: appRow.application_ref,
        status: appRow.status,
        current_step: appRow.current_step,
        interview_status: appRow.interview_status,
        skipBiometric: Boolean(appRow.biometric_number),
        recheck_required: appRow.recheck_required,
        needs_physical_agent: appRow.needs_physical_agent,
      })}`,
      `Question: ${String(question).trim()}`,
    ].join("\n");

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: prompt,
    });

    return res.json({
      ok: true,
      answer: response.text || "No answer generated.",
    });
  } catch (err) {
    console.error("ask-ai error:", err);
    return res.status(500).json({ ok: false, error: "AI request failed." });
  }
});

app.post("/queue-note", async (req, res) => {
  try {
    const {
      application_id,
      trigger_source = "bridge_queue_note",
      previous_status = null,
      claimed_status = "review_requested",
      previous_step = null,
      claimed_step = null,
      status = "pending",
    } = req.body || {};

    if (!application_id) {
      return res.status(400).json({ ok: false, error: "application_id is required." });
    }

    const result = await loadApplicant({ application_id });
    if (result.error) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const appRow = result.appRow;
    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        locked_by_admin: true,
        admin_lock_reason: appRow.admin_lock_reason || "Locked by admin",
        error: "Application is locked by admin. Cannot queue update.",
      });
    }

    const { data, error } = await supabase
      .from("niis_ai_check_queue")
      .insert({
        application_id: appRow.id,
        trigger_source,
        previous_status: previous_status ?? appRow.status,
        claimed_status,
        previous_step: previous_step ?? appRow.current_step,
        claimed_step: claimed_step ?? appRow.current_step,
        status,
      })
      .select("*")
      .single();

    if (error) {
      console.error("queue-note insert error:", error);
      return res.status(500).json({ ok: false, error: "Failed to queue note." });
    }

    return res.json({ ok: true, row: data });
  } catch (err) {
    console.error("queue-note error:", err);
    return res.status(500).json({ ok: false, error: "Queue note failed." });
  }
});

app.post("/call/session-start", async (req, res) => {
  try {
    const {
      application_id,
      verification_code,
      claimed_intent = "unknown",
    } = req.body || {};

    const result = await loadApplicant({ application_id, verification_code });
    if (result.error) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const appRow = result.appRow;
    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        locked_by_admin: true,
        admin_lock_reason: appRow.admin_lock_reason || "Locked by admin",
        error: "Application is locked by admin. Call blocked.",
      });
    }

    const alreadyPassed = appRow.interview_status === "passed";
    if (claimed_intent === "interview" && alreadyPassed) {
      return res.json({
        ok: true,
        alreadyPassed: true,
        interview_status: "passed",
        interview_completed_at: appRow.interview_completed_at,
        meetUrl: SHARED_MEET_URL,
        greeting: `Hey ${appRow.full_name || "there"}! Your interview is already PASSED, so no retake is needed. Want to ask a question about your application or services instead?`,
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(`${appRow.id}:${Date.now()}:${crypto.randomUUID()}`)
      .digest("hex");

    const { data: sessionRow } = await supabase
      .from("niis_interview_sessions")
      .insert({
        application_id: appRow.id,
        token_hash: tokenHash,
        mode: claimed_intent === "application_qa" ? "qa" : "interview",
        status: "active",
        meet_url: SHARED_MEET_URL,
      })
      .select("id, mode, status")
      .single();

    const dobCanonical = normalizeDate(appRow.date_of_birth || appRow.dob);
    const expiryCanonical = normalizeDate(appRow.passport_expiry_date || appRow.passport_expiry);

    const systemPrompt = [
      "You are the NIIS single-link voice interviewer and helpdesk host.",
      "Tone: loud, crisp, warm, cool and slightly funny, never sloppy or rude. Short sentences.",
      "First ask what they came for (interview, questions about application, or something else).",
      "Verify full name, DOB, citizenship, and application_ref before sharing private details.",
      "In interview mode, ask application questions (passport, dates, purpose, duration) plus extra probing checks to catch mismatches.",
      "Never unlock admin locks or self-approve.",
      `Context: ${JSON.stringify({
        application_ref: appRow.application_ref,
        status: appRow.status,
        current_step: appRow.current_step,
        interview_status: appRow.interview_status,
        citizenship: appRow.citizenship,
        dob: dobCanonical,
        passport_expiry: expiryCanonical,
        recheck_required: appRow.recheck_required,
        needs_physical_agent: appRow.needs_physical_agent,
      })}`,
    ].join("\n");

    return res.json({
      ok: true,
      sessionId: sessionRow?.id || null,
      meetUrl: SHARED_MEET_URL,
      alreadyPassed,
      skipBiometric: Boolean(appRow.biometric_number),
      voiceConfig: { speakingRate: 1.0, volumeGainDb: 4.0, style: "clear_friendly" },
      systemPrompt,
      greeting:
        "Hey! Welcome to NIIS—loud and clear. Are you here for your interview, questions about your application, or something else? Start with your full name, date of birth, citizenship, and application reference.",
    });
  } catch (err) {
    console.error("call/session-start error:", err);
    return res.status(500).json({ ok: false, error: "Failed to start call session." });
  }
});

app.post("/call/complete", async (req, res) => {
  try {
    const {
      application_id,
      session_id = null,
      mode = "interview",
      spoken_answers = {},
      transcript_ref = null,
      summary = "",
      force_review = false,
    } = req.body || {};

    const result = await loadApplicant({ application_id });
    if (result.error) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const appRow = result.appRow;
    if (appRow.locked_by_admin) {
      return res.status(423).json({
        ok: false,
        locked_by_admin: true,
        admin_lock_reason: appRow.admin_lock_reason || "Locked by admin",
        error: "Application is locked by admin. Cannot save call result.",
      });
    }

    const dbName = (appRow.full_name || "").trim().toLowerCase();
    const spokenName = (spoken_answers.full_name || "").trim().toLowerCase();
    const dbRef = (appRow.application_ref || "").trim().toUpperCase();
    const spokenRef = (spoken_answers.application_ref || "").trim().toUpperCase();
    const dbCitizenship = (appRow.citizenship || appRow.nationality || "").trim().toLowerCase();
    const spokenCitizenship = (spoken_answers.citizenship || "").trim().toLowerCase();
    const dbDob = normalizeDate(appRow.date_of_birth || appRow.dob);
    const spokenDob = normalizeDate(spoken_answers.dob);

    const matched_fields = {
      full_name: Boolean(dbName && spokenName && dbName === spokenName),
      application_ref: Boolean(dbRef && spokenRef && dbRef === spokenRef),
      citizenship: Boolean(dbCitizenship && spokenCitizenship && dbCitizenship === spokenCitizenship),
      dob: Boolean(!dbDob || !spokenDob || dbDob === spokenDob),
    };

    const matchCount = Object.values(matched_fields).filter(Boolean).length;
    const score = Number((matchCount / 4).toFixed(3));
    const cleanPass =
      mode === "interview" &&
      !force_review &&
      !appRow.recheck_required &&
      matched_fields.full_name &&
      matched_fields.application_ref &&
      matched_fields.citizenship &&
      matched_fields.dob;

    const nextInterviewStatus =
      mode === "qa"
        ? appRow.interview_status || "not_started"
        : cleanPass
          ? "passed"
          : "needs_review";

    if (session_id) {
      await supabase
        .from("niis_interview_sessions")
        .update({
          status: "completed",
          transcript_ref,
          summary,
          matched_fields,
          passed: mode === "interview" ? cleanPass : null,
          completed_at: new Date().toISOString(),
        })
        .eq("id", session_id)
        .eq("application_id", appRow.id);
    }

    if (mode === "interview") {
      const appUpdate = cleanPass
        ? {
            interview_status: "passed",
            interview_completed_at: new Date().toISOString(),
            interview_match_score: score,
          }
        : {
            interview_status: "needs_review",
            interview_match_score: score,
          };

      await supabase
        .from("niis_applications")
        .update(appUpdate)
        .eq("id", appRow.id);
    }

    let queueRow = null;
    if (!cleanPass || mode === "qa") {
      const { data } = await supabase
        .from("niis_ai_check_queue")
        .insert({
          application_id: appRow.id,
          trigger_source: mode === "qa" ? "single_link_qa_call" : "single_link_interview_mismatch",
          previous_status: appRow.status,
          claimed_status: cleanPass ? appRow.status : "interview_needs_review",
          previous_step: appRow.current_step,
          claimed_step: appRow.current_step,
          status: "pending",
        })
        .select("*")
        .single();
      queueRow = data || null;
    }

    return res.json({
      ok: true,
      passed: cleanPass,
      interview_status: nextInterviewStatus,
      matchScore: score,
      matched_fields,
      queuedForAdmin: Boolean(queueRow),
      queueRow,
    });
  } catch (err) {
    console.error("call/complete error:", err);
    return res.status(500).json({ ok: false, error: "Failed to complete call." });
  }
});

app.listen(PORT, () => {
  console.log(`NIIS bridge listening on port ${PORT}`);
});
