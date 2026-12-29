# Automated Job Application System — Complete Workflow (Short Hinglish Guide)

Yeh document poore project ka **start-to-end short summary** hai (MCA-353 viva & quick revision ke liye).

---

## 1. Project Kya Karta Hai? (1-Line Idea)
User apna **Target Role**, **Skills**, **Resume**, aur **Job Posts** dashboard mein dalta hai → Backend recruiter emails nikalta hai → Duplicates hataata hai → AI (ya Template) se personalized email draft banata hai → User **Review/Edit** karta hai → Approved emails **Ethereal Sandbox** (ya opt-in Gmail Live) par send hote hain → Sab record **SQLite** mein save hota hai.

---

## 2. End-to-End Flow Diagram

```mermaid
flowchart LR
    A["1. Frontend Form\n(Role, Skills, Mode, Resume)"] --> B["2. Resume Check\n(5 MB + PDF/DOC/DOCX\n+ Magic Bytes)"]
    B --> C["3. Job Discovery Adapter\n(Manual Paste / LinkedIn Helper /\nPublic API / Optional LinkedIn)"]
    C --> D["4. Email Clean & Filter\n(Lowercase + Block noreply@\n+ SQLite Duplicate Check)"]
    D --> E["5. Draft Generation\n(OpenAI Prompt Safe LLM01\nor Template Fallback)"]
    E --> F{"6. Mode?"}
    F -- "Sandbox (Default)" --> G["Pause: Human Review\n(Edit / Approve / Skip)"]
    G --> H["7. Ethereal Email\n(Preview URL, No Real Send)"]
    F -- "Live (Opt-In)" --> I["7. Gmail SMTP\n(Send Cap Applied)"]
    H --> J["8. SQLite History + CSV Export\n+ Auto Delete Resume File"]
    I --> J
```

---

## 3. Step-by-Step Workflow (Short Hinglish)

1. **Setup & Health Check**
   - Frontend (`Next.js`, port `3000`) backend (`Express`, port `4000`) ke `/health` API ko ping karta hai.
   - Screen par green **API Online** badge aur `Template Fallback Mode` (ya `OpenAI Ready`) dikhta hai.

2. **User Input (Dashboard)**
   - **Execution Mode:** Default `Sandbox (Dry-Run + Review)` hota hai (safe demo, real email nahi jata). `Live SMTP` sirf explicit opt-in hai.
   - **Job Source:**
     - `Manual Paste` (offline safe) + **LinkedIn Search Helper** (24h hiring posts/jobs link kholo, post copy karo, neeche paste karo — zero ban risk).
     - `Public API` (Remotive API + offline sample fallback).
     - `LinkedIn (Optional)` (disabled by default; Sec. 8.2 compliance ke liye).
   - **Target Job Title, Core Skills, & Signature** (Name, Phone, LinkedIn URL).

3. **Secure Resume Upload (`POST /api/upload-resume`)**
   - File **5 MB** se chhoti honi chahiye.
   - Sirf `.pdf`, `.doc`, `.docx` allowed + **Magic Bytes** check (agar koi `.exe` ko `.pdf` rename kare toh reject ho jayega).
   - File ko random **UUID** naam se `backend/uploads/resumes/` mein store karke metadata SQLite `resumes` table mein save hota hai.

4. **Pipeline Start (`POST /api/start-bot`)**
   - Server input validate karta hai, CORS allowlist + Rate Limiter check karta hai, aur ek `jobId` banakar background mein pipeline start karta hai.
   - Live progress **SSE (Server-Sent Events)** se dashboard ke `Live Console` mein stream hota hai (passwords/API keys auto-redact hote hain).

5. **Lead Discovery & Email Cleaning (`emailUtils.js`)**
   - Selected adapter se job posts aati hain.
   - Regex valid emails nikalta hai, sabko **lowercase** karta hai, duplicates hataata hai, aur generic emails block karta hai (`noreply@`, `support@`, `admin@`, `privacy@`, etc.).

6. **Cross-Run Duplicate Check (`db.js` — SQLite)**
   - Check hota hai ki kya same `(recruiter_email, target_role)` pehle kisi run mein email ho chuka hai?
   - Agar haan, toh usko **`skipped_duplicate`** mark karke dubara email nahi bheja jata.

7. **Draft Generation (`emailDraft.js`)**
   - Agar `OPENAI_API_KEY` set hai → OpenAI API se draft banta hai (untrusted job post `<untrusted_job_post>` XML tags mein isolated hota hai — **OWASP LLM01 protection**, `max_output_tokens` limit **LLM09**, HTML strip/escape **LLM05**).
   - Agar key nahi hai (ya fail ho) → Clean **Template Fallback** aapke exact skills aur signature ke saath draft bana deta hai.

8. **Human-in-the-Loop Review (Sandbox Pause)**
   - Sandbox mode mein pipeline **`awaiting_review`** par ruk jata hai.
   - User har draft ko **Edit modal** mein badal sakta hai, aur **Approved / Skipped** toggle kar sakta hai.
   - Click **Dispatch Approved to Ethereal** → `POST /api/runs/:runId/review` call hota hai.

9. **Email Dispatch & Cleanup (`mailerService.js`)**
   - **Sandbox Mode:** Approved drafts **Ethereal Email** par jate hain aur clickable **Preview URL** milta hai (koi real email nahi jata).
   - **Live Mode:** Gmail App Password se real email jata hai (per-run send cap ke saath).
   - Run khatam/cancel hote hi uploaded resume file disk se **automatically delete** ho jati hai.

10. **History & Export (`RunHistoryTable.jsx`)**
    - SQLite mein 4 normalized tables hain:
      1. `resumes`
      2. `automation_runs`
      3. `discovered_leads`
      4. `email_dispatches`
    - Dashboard se role/email/status filter karke purane runs dekho, **Details** mein Ethereal Preview link kholo, aur **Export CSV** download karo.

---

## 4. Viva Quick Cheat-Sheet (Key Security & Tech Points)

- **Database:** Built-in `node:sqlite` (koi separate MySQL/Mongo server nahi chahiye).
- **Passwords:** SQLite ya logs mein kabhi save nahi hote; UI mein masked (`type="password"`) hain.
- **CORS & Abuse Protection:** Exact allowlist (no wildcard `*`), sliding-window rate limiting, optional `DEMO_PASSCODE`.
- **Upload Security:** Extension + MIME + 5 MB limit + Binary Magic Bytes (`%PDF-`, OLE2, ZIP) + UUID filename + post-run deletion.
- **Prompt Injection Defense:** XML delimiter isolation (`<untrusted_job_post>`) + control-char stripping + length caps.
- **Compliance:** LinkedIn auto-scraping default OFF hai (Sec. 8.2 compliance); safe **LinkedIn Search Helper** default ON hai.
