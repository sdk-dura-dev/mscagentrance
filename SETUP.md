# Setting up Vercel, Supabase and Google sign-in

Do this once, in order. All three services have free plans.

## 1. Supabase (database)
1. Sign in at https://supabase.com and create a **New project**.
   If you already ran the schema from the `add-vercel-progress-tracking` branch, the
   tables clash. First run `drop table if exists attempts, user_state, allowed_users;`
   (this erases anything stored in them).
2. Open **SQL Editor**, paste all of `supabase/schema.sql`, replace `you@example.com`
   with your Google email, then **Run**.
3. From **Project Settings > API Keys**, note the **Project URL** and the
   **publishable** (or legacy `anon`) key. Never use the secret / `service_role` key.
4. Under **Authentication > Sign In / Providers > Google**, copy the **Callback URL**
   (`https://<project>.supabase.co/auth/v1/callback`). You need it in step 2.

## 2. Google (sign-in)
1. At https://console.cloud.google.com create a project.
2. Set up the **OAuth consent screen** (also called Google Auth Platform): External,
   app name, your email. While it is in "Testing", add your email as a test user.
3. **Credentials > Create credentials > OAuth client ID > Web application**.
   Under **Authorized redirect URIs** paste the Supabase Callback URL.
4. Copy the **Client ID** and **Client secret** into Supabase's Google provider,
   enable it and save. Also turn **off** the Email provider.

## 3. Vercel (hosting)
1. At https://vercel.com sign in with GitHub, then **Add New > Project** and import
   `mscagentrance`. Leave the framework as **Other**; no build command is needed.
2. Add two **Environment Variables**:
   - `SUPABASE_URL` = your Project URL
   - `SUPABASE_ANON_KEY` = the publishable / anon key
3. **Deploy**, and copy the site address (for example `https://mscagentrance.vercel.app`).

## 4. Connect the address
In Supabase, **Authentication > URL Configuration**: set **Site URL** to your Vercel
address and add the same address followed by `/` under **Redirect URLs**.

## 5. Check
Open the Vercel address on your phone, tap **Sign in with Google**, finish a short
test, then open **My progress**. The line under the title should say **Synced**.
If you changed an environment variable, redeploy in Vercel first.

## Notes
- Without the two variables (or on GitHub Pages) there is no sign-in: the app is open
  to anyone and keeps progress in the browser only. Turn GitHub Pages off if you do
  not want that copy.
- Progress saved on the GitHub Pages address stays there: browsers keep each site's
  storage separate, so the Vercel site starts empty.
- The app shows only a sign-in button until you sign in with an allowed email. After
  that it stays open on that phone, also without internet, until you sign out.
- The lock hides the screens. It does not encrypt what is saved on the phone, and the
  questions remain public in the GitHub repository.
- Free Supabase projects pause after a period without use; resume it from the
  Supabase dashboard if sync stops working.
