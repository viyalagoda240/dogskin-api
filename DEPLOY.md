# 🚀 Free online hosting (no credit card)

| Part | Service |
|---|---|
| API | **Render** (free web service) |
| MySQL | **Aiven** (free MySQL) |
| Images | **Cloudinary** (free) |
| Emails | **Brevo** (free, sent over HTTPS) |

**Why Cloudinary and Brevo?** Render's free servers delete local files when they restart, and they block normal email (SMTP) ports. The API switches to Cloudinary and Brevo automatically when their keys are set.

Do the steps in order. Keep a text file with every value you copy.

---

## 1. Aiven: create the database
1. Sign up at **aiven.io**. No card is needed.
2. **Create service → MySQL → Free plan**. Pick any region and give it a name, e.g. `dogskin-db`.
3. Wait until the service shows **Running** (about 2–5 minutes).
4. On the service **Overview** page, copy:
   - **Host**
   - **Port**
   - **User** (`avnadmin`)
   - **Password**

## 2. Create the tables (from your Mac, no local MySQL needed)
In the `dogskin-api` folder:

```bash
npm install
cp .env.example .env
open -e .env
```

In the TextEdit window, set these values and save:

```
DB_HOST=<Aiven host>
DB_PORT=<Aiven port>
DB_USER=avnadmin
DB_PASSWORD=<Aiven password>
DB_NAME=dogskin
DB_SSL=true
```

Then run:

```bash
sed -i '' "s/^JWT_ACCESS_SECRET=.*/JWT_ACCESS_SECRET=$(openssl rand -hex 32)/" .env
sed -i '' "s/^CODE_SECRET=.*/CODE_SECRET=$(openssl rand -hex 32)/" .env
npm run db:init
npm run create-admin -- "Admin" admin@dogskin.com "Admin12345"
grep -E "JWT_ACCESS_SECRET|CODE_SECRET" .env
```

- `db:init` should print `✅ Tables created`.
- Copy the two secret values printed by the last command. You need them in step 5.

## 3. Cloudinary: image storage
1. Sign up at **cloudinary.com**.
2. On the **Dashboard**, find **API environment variable** and copy it. It looks like `cloudinary://123456:abcDEF@yourcloud`, and it's your `CLOUDINARY_URL`.

## 4. Brevo: verification emails
1. Sign up at **brevo.com**.
2. Go to **Senders, Domains & Dedicated IPs → Senders → Add a sender**. Use your own Gmail address, then click the confirmation link Brevo emails you.
3. Go to **SMTP & API → API Keys → Generate a new API key**, and copy it.

## 5. Put the code on GitHub
1. Create a free account on **github.com**.
2. Create a **new private repository** named `dogskin-api`. Don't add a README.

Then, in the `dogskin-api` folder, run the commands below. Replace `YOUR_USERNAME` with your GitHub username.

```bash
git init
git add .
git commit -m "DogSkin API"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/dogskin-api.git
git push -u origin main
```

- If git asks for a password, use a GitHub **Personal access token**: GitHub → Settings → Developer settings → Tokens (classic), with the `repo` scope. Or use the GitHub Desktop app instead.
- Your `.env` file is **not** uploaded (it's in `.gitignore`), which is correct because it holds your passwords.

## 6. Render: run the API
1. Sign up at **render.com** with your GitHub account.
2. Click **New → Web Service**, and pick the `dogskin-api` repository.
3. Fill in:
   - **Runtime:** Node
   - **Build command:** `npm install`
   - **Start command:** `npm start`
   - **Instance type:** Free
4. Open **Advanced → Health check path** and enter `/api/health`.
5. Under **Environment variables**, add:

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` | from Aiven |
| `DB_NAME` | `dogskin` |
| `DB_SSL` | `true` |
| `JWT_ACCESS_SECRET` | from step 2 |
| `CODE_SECRET` | from step 2 |
| `CLOUDINARY_URL` | from step 3 |
| `BREVO_API_KEY` | from step 4 |
| `BREVO_SENDER_EMAIL` | the Gmail you verified in Brevo |
| `CORS_ORIGINS` | leave empty for now (you'll set it to the web portal URL later) |

6. Click **Deploy**. When it's live, open this address in your browser:

```
https://<your-service>.onrender.com/api/health
```

You should see `{"status":"ok",...}`.

## 7. Run the Flutter app against the online API
```bash
flutter run --dart-define=API_URL=https://<your-service>.onrender.com
```

This works on the emulator and on a real phone, from any Wi-Fi or mobile data.

---

## Things to know
- **The server sleeps after 15 minutes with no requests.** The first request after that takes about a minute; after that it's normal speed. Before a demo, open `/api/health` in a browser a minute early.
- **Optional, to keep it awake:** create a free job on **cron-job.org** that opens `https://<your-service>.onrender.com/api/health` every 10 minutes. One service running all month fits inside Render's free monthly hours.
- **Aiven may power off a free database that isn't used for a long time.** It sends you an email first. Turn it back on from the Aiven console.
- **To update the API:** `git add . && git commit -m "update" && git push`. Render redeploys automatically.
- **Logs:** Render dashboard → your service → **Logs**. Email or database errors appear there.
