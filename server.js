const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const MEET_URL = (process.env.MEET_URL || "https://meet.google.com/noz-rrwp-gdw").trim();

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

if (!SUPABASE_SECRET_KEY) {
  console.warn("Warning: SUPABASE_SECRET_KEY is not set.");
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    meetUrl: MEET_URL,
    hasGeminiKey: Boolean(GEMINI_API_KEY),
  });
});

app.post("/verify-applicant", async (req, res) => {
  try {
    const { application_id, verification_code } = req.body || {};

    if (!application_id || !verification_code) {
      return res.status(400).json({
        ok: false,
        error: "application_id and verification_code are required",
      });
    }

    const { data, error } = await supabase
      .from("niis_applications")
      .select("id, status, step, biometric_number, locked_by_admin")
      .eq("id", application_id)
      .single();

    if (error || !data) {
      return res.status(404).json({ ok: false, error: "Application not found" });
    }

    const skipBiometric = Boolean(data.biometric_number);

    return res.json({
      ok: true,
      verified: true,
      meetUrl: MEET_URL,
      skipBiometric,
      application: data,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/queue-note", async (req, res) => {
  try {
    const {
      application_id,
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
