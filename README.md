<div align="center">

[![Telegram](https://img.shields.io/badge/Telegram-@tscsam-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/tscsam)
[![YouTube](https://img.shields.io/badge/YouTube-@TSCSAM-FF0000?style=for-the-badge&logo=youtube&logoColor=white)](https://www.youtube.com/@TSCSAM)
[![Instagram](https://img.shields.io/badge/Instagram-@tscsam.dev-E4405F?style=for-the-badge&logo=instagram&logoColor=white)](https://www.instagram.com/tscsam.dev)
[![Website](https://img.shields.io/badge/Website-digitkey.online-0EA5E9?style=for-the-badge&logo=googlechrome&logoColor=white)](https://digitkey.online)

**⭐ اگر این پروژه به کارتان آمد، با یک ستاره در گیت‌هاب و انتشار آن در حد توان‌تان از ما حمایت کنید.**
**برای آموزش، پشتیبانی فارسی و اطلاع از نسخه‌های تازه، ما را در تلگرام و یوتیوب دنبال کنید.**

</div>

---

# OpenCode Chat

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js" src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white"></a>
  <a href="https://github.com/TSCSAM-DEV/opencode-chat/releases"><img alt="Version" src="https://img.shields.io/badge/version-1.15.25-blue"></a>
  <a href="https://opencode.ai"><img alt="OpenCode" src="https://img.shields.io/badge/OpenCode-v2-4B74E1"></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey">
</p>

<p align="center">
  <img src="docs/assets/opencode-chat-dashboard.png" alt="OpenCode Chat dashboard: conversation view, model picker, relay status and composer" width="100%">
</p>

<p align="center">
  <b>A bilingual (English / Persian) web UI for the OpenCode engine</b><br>
  Telegram-style chat, agents, models, permissions, projects, a local 20-group tool hub,<br>
  custom providers, an image editor and opt-in relay routing — all in your browser.
</p>

<p align="center">
  <b>English</b> · <a href="#فارسی">فارسی</a> · <a href="docs/README.md">Full documentation</a>
</p>

## Why OpenCode Chat?

The OpenCode terminal UI has no Unicode bidi handling, so Persian text is hard to read,
select and scroll. This project puts the same engine behind a web interface that supports
both English (LTR) and Persian (RTL). Chat bubbles, Markdown with LTR code blocks,
complete session controls and settings live in the browser.

**English is the default language.** Use the `EN / فا` button at the bottom of the sidebar
or **Settings → General → Language** to switch. The choice is stored in `localStorage`
(`oc-lang`) and applied immediately, including `lang` and `dir` on the document.

## Requirements

- **Node.js 20 or newer** (22.5+ recommended for the built-in `node:sqlite` tool)
- **The OpenCode engine** installed globally: `npm install -g @opencode/cli` — the panel
  starts `opencode serve --service` itself. The Linux launcher offers to install it if it
  is missing; on Windows, install it before running the launcher.
- **A modern browser** (Chrome, Edge or Firefox)
- **An internet connection** on first run, to install `app/` dependencies and build the
  frontend. Later runs work offline if the engine and models are local.
- **Windows, Linux or macOS** for the double-click launcher (`Start OpenCode Chat.cmd` or
  `Start-OpenCode-Chat.sh`). Two separate archives are published: one for Windows, one for
  Linux and macOS.

## Highlights

- **Telegram-style chat** with message bubbles, Markdown, LTR code blocks, edit, queue,
  undo, compact, export and live token usage.
- **Projects and permission modes** — keep several workspace folders, switch between them,
  and choose **Plan / Ask / Auto / Full** per session.
- **Agents, models, providers and custom endpoints** — the model picker lists providers
  first and then that provider's models, so a long catalog stays short. Manage credentials,
  OAuth, environment variables, model limits and any OpenAI-, Anthropic- or
  Responses-compatible endpoint from Settings.
- **A local 20-group MCP tool hub** — files, documents, web/browser, images, media, data,
  SQLite, computer control, shell, code, Git/GitHub, DevOps, maps, SEO, messaging, memory,
  workflows and translation, registered with the engine automatically.
- **Images and files** — paste, drag and drop or attach any file; annotate images with
  point zoom, pan and drawing tools, then save the result back to the composer.
- **Relay routing (opt-in)** — the direct connection and cloud relays on Vercel, Netlify
  and Railway share one pool with a selectable primary route, automatic rotation and
  429/error failover. Vercel and Netlify deploy a function; Railway runs the relay as an
  always-on container. Vercel and Railway both take several regions at once. The Test
  button sends a real model call through the relay and *Test All* runs that test on
  the whole pool with a summary. Relays can be deleted one by one, several at once or all
  together, and every delete also removes the deployed project, site or service on the
  provider.
- **API bridge for other harnesses** — the API / Connect tab in Settings exposes
  `/v1/chat/completions`, `/v1/messages`, `/v1/models` and `/health` behind a bearer
  token, so Cline, Claude Code, Cursor or a script can use the models configured here.
  A request with `tools` runs in harness mode (the provider is called directly and the
  client's tools are honoured); a request without tools runs in agent mode (the engine
  runs its own tools and returns the final answer). Off by default, loopback only.
- **About tab** — developer links, the panel and engine versions, and the licence line,
  all in Settings.
- **Bilingual, secure and self-contained** — English and Persian RTL everywhere; the engine
  token never reaches the browser; a local authenticated proxy enforces Host/Origin
  allowlists, CSP and body limits.
- **Engine updates** — check npm, show the latest version, install and restart with
  streamed output.
- **Exit from the panel** — the red power button stops the hidden server and the OpenCode
  engine together, with no console window left open.

## What's new in v1.15.25

**Removed: the Vercel rewrite relay.** It was a Vercel project with only an external
rewrite and no Function, but it ran on Vercel's Fluid compute and was heavily limited, so
the option is gone: the deploy card, the region list, the server-side deploy, test,
recycle and delete paths and the two style rules. Relays are Vercel, Netlify and Railway
again. A relay list saved by an older version drops its rewrite entries when loaded, so
they do not show up as routes that can no longer be tested or deleted.

## What's new in v1.15.24

- **The relay Test uses the chat session's model and reasoning variant**, so it no longer
  reports a 429 from a fixed probe model that chat never sends.
- **The relay Test is isolated from the chat path's spent-address list.** It sends no
  avoid header and writes nothing back to the spent book, so its verdict is the relay's
  real answer: a real 429 shows 429, a healthy relay shows healthy.

## What's new in v1.15.23

**A relay under test is no longer shown Ready before its result.** It reads *Testing…*
for the whole test, the row's address changes only when the result arrives, and a test
that ran out of addresses reads *HTTP 429* instead of an HTTP 409 error.

## What's new in v1.15.22

**The relay Test judges a relay the way chat uses it** — up to the configured rotations,
following the relay's own "address used up, rotate" answer. A request you cancel (Stop,
closed tab) is no longer recorded against the relay, and a timed-out model call reads
*Untested* instead of *Error*.

## What's new in v1.15.21

**Fixed: one Vercel region could never deploy.** `tpe1` (Taipei), which Vercel does not
have, is replaced by `yul1` (Canada — Montreal), and unknown region codes are refused
before anything is uploaded.

## What's new in v1.15.20

**The Relays page is a dashboard now**, with health KPI filters, compact rows, a bulk
bar, separate Relay Pool / Routing & Failover / Deploy Relay tabs and a provider-side
delete that removes the deployed project, site or service.

## What's new in v1.15.19 and earlier

Earlier releases added the collective *Test all* run, the real model call in the relay
Test button, bulk relay deletion, the API bridge and harness mode, the About tab, the
provider-then-model picker, the removal of Psiphon and AgentRouter, the removal of
Cloudflare, Render, Zeabur and Leapcell relays, the redesigned Relays dashboard, and the
split Windows / Linux release archives. The complete history is in
[docs/CHANGELOG.md](docs/CHANGELOG.md).

## Quick start

### From a release archive

Download the archive for your platform from
[Releases](https://github.com/TSCSAM-DEV/opencode-chat/releases/latest), extract it and run:

- **Windows:** `opencode-chat-v1.15.25-windows.zip` → double-click `Start OpenCode Chat.cmd`
- **Linux / macOS:** `opencode-chat-v1.15.25-linux.zip` → run `Start-OpenCode-Chat.sh`

The first run installs dependencies inside `app/`, builds the frontend, starts the OpenCode
engine in the background and opens the browser. Later runs only need a double-click. Use
the red **Exit** button in the panel to stop the server and the engine together.

### From source

```bash
cd app
npm install
npm run build
npm run start
# → http://127.0.0.1:5178
```

## Project layout

```text
README.md                 ← GitHub landing page (repository only)
Start OpenCode Chat.cmd   ← double-click launcher (Windows)
Start-OpenCode-Chat.sh    ← double-click launcher (Linux / macOS)
app/                      ← frontend, local server, tests, tools, data and build
docs/                     ← README, CHANGELOG, LICENSE and screenshots (repository only)
.github/                  ← CI and release workflows (repository only)
release/                  ← generated source archives (not shipped)
```

Each release archive contains one launcher (`Start OpenCode Chat.cmd` on Windows or
`Start-OpenCode-Chat.sh` on Linux), `LICENSE` and `app/`; documentation and screenshots stay
in this repository. Caches, `node_modules`, `dist`, logs and local provider data are never
included.

## Documentation

- [Full README and Persian guide](docs/README.md)
- [Changelog](docs/CHANGELOG.md)
- [Third-party notices](app/THIRD_PARTY_NOTICES.md)
- [MIT License](docs/LICENSE) © TSCSAM

---

<div dir="rtl" align="right">

## فارسی

**OpenCode Chat** یک رابط وب دوزبانه (انگلیسی / فارسی) برای موتور OpenCode است. زبان
پیش‌فرض انگلیسی است و با دکمهٔ `EN / فا` در پایین سایدبار یا از مسیر
**تنظیمات → عمومی → زبان** می‌توانید فارسی (RTL) را انتخاب کنید.

### پیش‌نیازها

- Node.js 20 یا بالاتر (برای ابزار SQLite نسخهٔ ۲۲٫۵ یا بالاتر توصیه می‌شود)
- موتور OpenCode نصب‌شده به‌صورت سراسری با دستور
`npm install -g @opencode/cli`
- مرورگر مدرن و اتصال اینترنت برای بار اول جهت نصب وابستگی‌ها و بیلد

### نکات برجسته

- چت تلگرام‌مانند با Markdown، بلوک کد LTR، ویرایش پیام، صف، بازگردانی، فشرده‌سازی و
  خروجی Markdown
- مدیریت چند پروژه، حالت‌های مجوز Plan / Ask / Auto / Full و پیوست هر نوع فایل
- انتخاب مدل با نمایش نخست پرووایدرها، مدیریت ایجنت‌ها، کلیدها و endpointهای سازگار
  با OpenAI / Anthropic / Responses
- هاب محلی ۲۰ گروه ابزار MCP برای فایل، سند، وب، مرورگر، تصویر، داده، SQLite، شل،
  کد، Git، DevOps، نقشه، سئو، پیام‌رسان، حافظه، گردش‌کار و ترجمه
- ویرایشگر تصویر با زوم روی نقطهٔ دلخواه، جابه‌جایی و ذخیره در چت
- استخر مسیر مشترک برای **اتصال مستقیم** و **رله‌های ابری Vercel / Netlify / Railway**؛
  انتخاب مسیر اصلی، چرخش خودکار و جابه‌جایی روی خطای 429/5xx/شبکه، تست تکی و تست گروهی
  با ارسال پیام واقعی به مدل
- پل API برای ابزارهای دیگر در تب API / Connect تنظیمات، با توکن جداگانه و تنها روی
  اتصال محلی
- رابط کامل RTL، امنیت پروکسی محلی و به‌روزرسانی موتور از داخل پنل

### شروع سریع

بستهٔ مربوط به سیستم خود را از صفحهٔ [Releases](https://github.com/TSCSAM-DEV/opencode-chat/releases/latest)
دانلود کنید، از حالت فشرده خارج کنید و فایل استارت را اجرا کنید:

- در ویندوز: بستهٔ ویندوزی و سپس دبل‌کلیک روی `Start OpenCode Chat.cmd`
- در لینوکس / مک: بستهٔ لینوکسی و سپس اجرای `Start-OpenCode-Chat.sh`

فایل استارت لینوکس از قبل مجوز اجرا دارد و نیازی به دستور اضافه ندارد.

اولین اجرا وابستگی‌ها را نصب، برنامه را بیلد و موتور را در پس‌زمینه اجرا می‌کند. برای خاموش‌کردن کامل،
از دکمهٔ **Exit** در پنل استفاده کنید.

از سورس:

```bash
cd app
npm install
npm run build
npm run start
# → http://127.0.0.1:5178
```

### مستندات

- [راهنمای کامل فارسی و انگلیسی](docs/README.md)
- [تاریخچهٔ تغییرات](docs/CHANGELOG.md)
- [مجوز MIT](docs/LICENSE) © TSCSAM

</div>
