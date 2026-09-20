# 🐶 DogSkin API

Backend REST API for the **Dog Skin Disease Detection System**. It serves:

- **Mobile app (Flutter):** dog owners
- **Web portal (React):** vets and admins

Tech stack: Node.js + Express, MySQL 8, JWT auth, email verification codes, image uploads.

---

## 1. Setup

```bash
# 1. install
npm install

# 2. database (MySQL 8)
mysql -u root -p < sql/schema.sql

# 3. config
cp .env.example .env        # then edit DB_USER / DB_PASSWORD and the two secrets

# 4. first admin account
npm run create-admin -- "Your Name" you@email.com "StrongPassword1"

# 5. run
npm run dev                  # auto-restart on changes (or: npm start)
```

Check it's running: open <http://localhost:4000/api/health>

### Email codes
- **Development:** leave `SMTP_HOST` empty. Verification and reset codes are **printed in the server console**.
- **Real emails with Gmail:**
  1. Turn on 2-Step Verification on the Google account.
  2. Create an **App password** (Google Account → Security → App passwords).
  3. Set these in `.env`:
     ```
     SMTP_HOST=smtp.gmail.com
     SMTP_PORT=465
     SMTP_SECURE=true
     SMTP_USER=yourgmail@gmail.com
     SMTP_PASS=<16-char app password>
     ```

### Testing from a real phone
Use your computer's LAN IP (e.g. `http://192.168.1.10:4000`), not `localhost`. The Android emulator uses `http://10.0.2.2:4000`.

### End-to-end test (48 checks of the whole workflow)
```bash
mysql -u root -p -e "DROP DATABASE IF EXISTS dogskin" && mysql -u root -p < sql/schema.sql
npm run create-admin -- "Test Admin" admin@test.com "Admin12345"
npm start > server.log          # keep running; SMTP must be empty
npm run test:e2e                # in a second terminal
```

---

## Free online hosting
See **DEPLOY.md**: Render + Aiven + Cloudinary + Brevo, no credit card needed.

---

## 2. How it works

**Scan workflow**
1. The app runs the TFLite model on the phone.
2. It uploads the image(s) and the prediction → the scan is `pending_review`.
3. The owner immediately gets the admin-managed care instructions for that disease. Instructions marked *requires vet confirmation* (all **medication** ones) are hidden.
4. A vet **claims** the case → `in_review`. Other vets can't take it.
5. The vet's review is one of:
   - `confirmed`: vet-only instructions (e.g. medication) are unlocked.
   - `corrected`: the old instructions are withdrawn and the correct disease's instructions are added.
   - `more_images_requested`: the owner uploads more images → the case returns to the same vet.
   - `visit_clinic`: the case is closed with a recommendation to visit a clinic.
6. The owner gets a notification and sees the vet's opinion, urgency, spread % and clinic contact. The owner and vet can message each other about the scan.

**Rules worth knowing**
- A scan with `confidence` below the active model's `confidence_threshold` gets `is_uncertain = true`. Show "not sure — a vet will check" in the app.
- Vets must be **approved by an admin** before they can see any case.
- Deleting a dog is a **soft delete**, so vet history is kept. `?delete_history=true` also removes its scans.
- The owner sees a **snapshot** of each instruction, so later admin edits don't change past records.

---

## 3. Authentication

All protected routes need this header:

```
Authorization: Bearer <access_token>
```

- The access token expires after 15 minutes. When a request returns `401 TOKEN_EXPIRED`, call `POST /api/auth/refresh` with the refresh token. You get a **new pair**, and the old refresh token stops working.

Errors always look like this:

```json
{ "error": { "code": "EMAIL_NOT_VERIFIED", "message": "Please verify your email first", "details": [] } }
```

Useful codes to handle in the app:

| Code | Meaning |
|---|---|
| `VALIDATION_ERROR` | Field problems; see `details[]` |
| `EMAIL_NOT_VERIFIED` | Show the "enter code" screen |
| `BAD_CREDENTIALS` | Wrong email or password |
| `TOKEN_EXPIRED` | Refresh the token |
| `REFRESH_INVALID` | Go back to the login screen |
| `ACCOUNT_SUSPENDED` | Account is suspended |
| `VET_NOT_APPROVED` | Vet is waiting for admin approval |
| `CODE_WRONG` / `CODE_INVALID` / `CODE_LOCKED` / `CODE_COOLDOWN` | Verification code problems |
| `ALREADY_CLAIMED` | Another vet is reviewing the case |

---

## 4. Endpoints

### Auth: `/api/auth`
| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/register` | `full_name, email, password, phone?` | Owner account; sends a 6-digit code |
| POST | `/register-vet` | + `license_no, clinic_name?, clinic_address?, clinic_phone?, specialization?` | Needs admin approval after verification |
| POST | `/verify-email` | `email, code` | Returns `user + access_token + refresh_token` |
| POST | `/resend-code` | `email, purpose?` (`verify_email` / `reset_password`) | 60 s cooldown |
| POST | `/login` | `email, password` | |
| POST | `/refresh` | `refresh_token` | |
| POST | `/logout` | `refresh_token` | |
| POST | `/forgot-password` | `email` | Sends a reset code |
| POST | `/reset-password` | `email, code, new_password` | Logs out all devices |
| GET | `/me` | | Current user (+ `vet_profile`) |
| PATCH | `/me` | `full_name?, phone?` | |
| POST | `/change-password` | `current_password, new_password` | |
| DELETE | `/me` | `password` | Deletes and anonymises the account |

Passwords must be 8+ characters with at least one letter and one number.

### Dogs (owner): `/api/dogs`
| Method | Path | Notes |
|---|---|---|
| GET | `/` | My dogs, each with its latest scan summary |
| POST | `/` | **multipart**: `name`, `breed?`, `sex?`, `is_neutered?`, `date_of_birth?` (YYYY-MM-DD), `weight_kg?`, `coat_color?`, `notes?`, `photo?` (file) |
| GET | `/:id` | |
| PATCH | `/:id` | Multipart or JSON; only the fields you send change; `remove_photo=true` removes the photo |
| DELETE | `/:id` | Soft delete; `?delete_history=true` also deletes its scans |
| GET | `/:id/timeline` | All scans in date order (date, disease, spread %, severity, thumbnail), for the progress chart |

### Scans (owner): `/api/scans`
| Method | Path | Notes |
|---|---|---|
| POST | `/` | **multipart** (see below) |
| GET | `/` | `?dog_id=&status=&quick=true&page=&limit=` |
| GET | `/:id` | Full report: `scan, dog, images, instructions, reviews, image_requests` |
| PATCH | `/:id` | `dog_id?` (save a quick scan to a dog), `body_area?`, `owner_notes?` |
| DELETE | `/:id` | |
| POST | `/:id/request-review` | Send a scan (made without review) to the vets |
| POST | `/:id/images` | **multipart** `images` (1–5) + `image_request_id?`; answers a vet's request |
| GET / POST | `/:id/messages` | Chat with the vet; POST body `{ "body": "..." }` |

**`POST /api/scans` fields**

| Field | Required | Example |
|---|---|---|
| `images` | ✅ 1–5 files | JPG/PNG/WEBP, ≤ 8 MB each |
| `predicted_code` | ✅ | `dermatitis` (label from `labels.txt`) |
| `confidence` | ✅ | `0.61` |
| `top_predictions` | | JSON string: `[{"code":"dermatitis","p":0.61},{"code":"hypersensitivity","p":0.246}]` |
| `dog_id` | | Omit for a **quick scan** |
| `model_version` | | `effb0-v2` |
| `body_area`, `owner_notes` | | |
| `affected_area_percent`, `severity_level` | | Owner's rough estimate (the vet can override) |
| `vet_review_requested` | | Default `true` |

### Vet: `/api/vet` (role `vet`; everything except `/profile` needs admin approval)
| Method | Path | Notes |
|---|---|---|
| GET / PATCH | `/profile` | Clinic details, `show_contact` |
| GET | `/stats` | Dashboard numbers |
| GET | `/queue` | `?filter=open\|mine\|waiting_images\|uncertain&page=`; oldest first |
| GET | `/scans/:id` | Case + `owner` + `dog_history` |
| POST | `/scans/:id/claim` | Lock the case |
| POST | `/scans/:id/release` | Give it back to the queue |
| POST | `/scans/:id/review` | See below |
| GET | `/reviews` | My review history |
| GET / POST | `/scans/:id/messages` | |

**Review body**

```json
{
  "decision": "confirmed | corrected | more_images_requested | visit_clinic",
  "corrected_disease_code": "ringworm",
  "affected_area_percent": 18,
  "severity_level": "mild | moderate | severe",
  "urgency": "routine | soon | urgent",
  "opinion": "Text for the owner (required)",
  "custom_instructions": "Extra instructions from the vet",
  "withdraw_instruction_ids": [3, 4],
  "image_request_message": "Close-up of the ear in daylight"
}
```

- `corrected_disease_code` is required when `decision` is `corrected`.
- `image_request_message` is required when `decision` is `more_images_requested`.
- `withdraw_instruction_ids` are `instructions[].id` values from the case, for app instructions the vet marks as wrong.

### Admin: `/api/admin`
| Method | Path | Notes |
|---|---|---|
| GET | `/stats` | Users, scans, reviews, **model agreement with vets**, scans per disease |
| GET | `/users` | `?role=&status=&q=&pending_vets=true&page=` |
| GET | `/users/:id` | |
| POST | `/users` | Create an owner/vet/admin directly (already verified) |
| PATCH | `/users/:id/status` | `{ status: active\|suspended, reason? }` |
| DELETE | `/users/:id` | |
| POST | `/vets/:id/approve` | |
| POST | `/vets/:id/revoke` | |
| GET / POST / PATCH | `/diseases`, `/diseases/:id` | |
| GET / POST / PATCH / DELETE | `/instructions`, `/instructions/:id` | `?disease_id=`; `medication` is always vet-confirmation-only |
| GET / POST | `/models` | Register a model version (`classes`, `metrics`, `confidence_threshold`, `activate`) |
| POST | `/models/:id/activate` | |
| GET / PUT | `/pages`, `/pages/:slug` | About, disclaimer, … |
| GET | `/audit-logs` | |

### Public & shared
| Method | Path | Notes |
|---|---|---|
| GET | `/api/public/pages/:slug` | `about`, `disclaimer` (no login needed) |
| GET | `/api/public/diseases` | Disease info cards |
| GET | `/api/public/model` | Active model version + threshold |
| GET | `/api/public/vets` | Logged in; approved vets who share their contact details |
| GET | `/api/notifications` | `?unread=true`; returns `unread` count |
| POST | `/api/notifications/:id/read` | |
| POST | `/api/notifications/read-all` | |

Images are served at `GET /uploads/...`. Prefix the returned `image_url` with the server address.

---

## 5. Before real deployment
- Use long random values for `JWT_ACCESS_SECRET` and `CODE_SECRET`.
- Use HTTPS, and set `NODE_ENV=production` and `CORS_ORIGINS`.
- Uploaded images are served by unguessable file names. For stricter privacy, move them to cloud storage with signed URLs.
- Back up the MySQL database regularly.
