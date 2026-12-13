# MSc Ag Entrance Preparation


Mobile practice app for MSc Ag entrance preparation. It is a static site: `index.html` plus a few small files, with no build step.

## Learner progress
Open **My progress** on the home screen for score history, topics ranked weakest first, and practice on wrong or flagged questions.
This works on one device without any setup. The steps below add Google sign-in and sync across devices.

## Deploy on Vercel
1. Sign in to vercel.com with GitHub.
2. Add New > Project, import `mscagentrance`, choose Framework Preset **Other**, leave the build settings empty and tap Deploy.
3. Note the address, for example `https://mscagentrance.vercel.app`. Every push to `main` redeploys it.

## Turn on sync (Supabase and Google)
1. At supabase.com create a free project.
2. Open SQL Editor, paste `supabase/schema.sql`, replace `YOUR_EMAIL@gmail.com` with your Google address **in the editor only** (this repo is public), and run it.
3. Go to Authentication > Providers > Google and copy the **Callback URL** shown there.
4. At console.cloud.google.com create a project, open Google Auth Platform and set up the consent screen (External; add your address as a test user). Under Clients create an OAuth client of type **Web application**:
   - Authorized JavaScript origins: your Vercel address
   - Authorized redirect URIs: the callback URL from step 3
5. Paste the Client ID and Client Secret into the Supabase Google provider and save.
6. In Supabase, Authentication > URL Configuration: set **Site URL** to your Vercel address and add it, ending in `/`, to **Redirect URLs**.
7. Put the Project URL and the publishable (anon) key into `config.js` and commit. Never use the secret or `service_role` key.
