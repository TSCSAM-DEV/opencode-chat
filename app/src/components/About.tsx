import type { ReactNode } from "react"
import { useI18n } from "../lib/i18n"

type Link = {
  id: string
  label: string
  value: string
  href: string
  tone: string
  icon: ReactNode
}

// آیکن‌ها inline هستند تا نه درخواست شبکه لازم باشد و نه CSP برای تصویر
// بیرونی باز شود؛ رنگ پس‌زمینه هر آیکن از رنگ رسمی همان سرویس می‌آید.
function TelegramIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M21.94 4.3 18.7 19.42c-.24 1.06-.87 1.32-1.76.82l-4.87-3.59-2.35 2.26c-.26.26-.48.48-.98.48l.35-4.97 9.02-8.15c.39-.35-.09-.54-.6-.19L6.36 12.4 1.56 10.9c-1.04-.33-1.06-1.04.22-1.54L20.56 2.12c.87-.32 1.63.2 1.38 2.18z" />
    </svg>
  )
}

function YouTubeIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M23 12s0-3.4-.43-5.03a2.6 2.6 0 0 0-1.84-1.85C19.1 4.7 12 4.7 12 4.7s-7.1 0-8.73.42a2.6 2.6 0 0 0-1.84 1.85C1 8.6 1 12 1 12s0 3.4.43 5.03a2.6 2.6 0 0 0 1.84 1.85C4.9 19.3 12 19.3 12 19.3s7.1 0 8.73-.42a2.6 2.6 0 0 0 1.84-1.85C23 15.4 23 12 23 12zM9.75 15.5v-7l6 3.5z" />
    </svg>
  )
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 .5C5.37.5 0 5.87 0 12.5c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.11-.78.42-1.31.76-1.61-2.67-.3-5.47-1.34-5.47-5.95 0-1.32.47-2.39 1.24-3.23-.12-.3-.54-1.52.12-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6.01 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.66.24 2.88.12 3.18.77.84 1.24 1.91 1.24 3.23 0 4.62-2.81 5.65-5.49 5.94.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58A12.01 12.01 0 0 0 24 12.5C24 5.87 18.63.5 12 .5z" />
    </svg>
  )
}

function GlobeIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.6 3 2.6 15 0 18M12 3c-2.6 3-2.6 15 0 18" />
    </svg>
  )
}

const LINKS: Link[] = [
  { id: "telegram", label: "Telegram", value: "t.me/tscsam", href: "https://t.me/tscsam", tone: "#2aabee", icon: <TelegramIcon /> },
  { id: "youtube", label: "YouTube", value: "youtube.com/@tscsam", href: "https://youtube.com/@tscsam", tone: "#ff0000", icon: <YouTubeIcon /> },
  { id: "github", label: "GitHub", value: "github.com/TSCSAM-DEV", href: "https://github.com/TSCSAM-DEV", tone: "#24292f", icon: <GitHubIcon /> },
  { id: "website", label: "Website", value: "digitkey.online", href: "https://digitkey.online", tone: "#2563eb", icon: <GlobeIcon /> },
]

export function About({ version }: { version?: string }) {
  const { t } = useI18n()
  return (
    <div className="about">
      <div className="about-head">{t("Developer")}</div>
      <p className="about-lead">{t("Built by tscsam. Reach out any time.")}</p>

      <div className="about-links">
        {LINKS.map((link) => (
          <a
            key={link.id}
            className="about-link"
            href={link.href}
            target="_blank"
            rel="noreferrer noopener"
          >
            <span className="about-icon" style={{ background: link.tone }}>
              {link.icon}
            </span>
            <span className="about-text">
              <span className="about-title">{t(link.label)}</span>
              <span className="about-value" dir="ltr">
                {link.value}
              </span>
            </span>
            <span className="about-chevron" aria-hidden>
              ›
            </span>
          </a>
        ))}
      </div>

      <div className="about-meta">
        <span>{t("Panel v{version}", { version: __APP_VERSION__ })}</span>
        {version && <span>{t("Engine v{version}", { version })}</span>}
      </div>

      <p className="about-license">{t("Released under the MIT licence.")}</p>
    </div>
  )
}
