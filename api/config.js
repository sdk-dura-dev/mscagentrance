// Vercel serverless function: hands the browser the public Supabase settings.
// SUPABASE_ANON_KEY is the publishable/anon key, which is safe to expose because
// row-level security (supabase/schema.sql) protects the data.
function isSecretKey(key) {
  if (key.startsWith('sb_secret_')) return true;
  try { return JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role === 'service_role'; }
  catch (e) { return false; }
}

module.exports = (req, res) => {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_ANON_KEY || '').trim();
  res.setHeader('Cache-Control', 'no-store');
  if (!url || !key) return res.status(404).json({ error: 'Supabase is not configured' });
  if (isSecretKey(key)) return res.status(500).json({ error: 'SUPABASE_ANON_KEY holds a secret key; use the anon/publishable key' });
  res.status(200).json({ url, key });
};
