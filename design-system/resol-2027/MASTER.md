# RESOL 2027 — Master Design System

> **Direction:** Velvet Stage & Indie Concert Poster Editorial  
> **Brand:** RESOL 2027 · Beyond the Sound (IMRES – CLB Kỹ Năng & Sự Kiện, VNU-IS)  
> **Stack:** Single-file HTML + Tailwind CSS CDN + Embedded Brand Assets + Google Apps Script Backend

---

## 1. Visual Philosophy & Anti-AI-Slop Rules
- **Authentic Brand Anchoring:** Built around RESOL's real poster artwork palette (`#11071b` Velvet Stage, `#fff1bb` Ticket Paper Cream, `#2b1031` Deep Plum Ink, `#f38bce` Stage Rose) rather than generic neon-purple SaaS gradients.
- **Primary CTA Contrast:** Primary actions use **Warm Ticket Paper (`#fff1bb`)** with **Deep Plum Ink (`#2b1031`)** text (>13:1 WCAG AAA contrast) instead of purple-on-purple gradients.
- **Purpose-Driven Layout Variety:**
  - Hero: Concert-bill framing around the embedded RESOL poster & lockup + perforated ticket-stub live countdown + hairline-divided metrics strip.
  - About (`#ve-cuoc-thi`): Asymmetric editorial manifesto + 2×2 numbered stage-spec index.
  - Rules (`#the-le`): Two-Act Festival Program Sheet (Act 01 Online vs Act 02 Live Stage).
  - Timeline (`#lo-trinh`): Filterable milestone grid with accessible `aria-pressed` filter pills and distinct **Sự kiện & Merch** / **Đang mở** accents.
  - Jury (`#ban-giam-khao`): Edge-masked infinite marquee with **WCAG 2.2 AA Pause/Play button**, hover/focus pause, and `prefers-reduced-motion` static fallback.
  - Registration (`#registration-section`): 4-step studio with live completion progress bar, `44px+` touch inputs, inline blur validation, accessible error summary (`role="alert"`), and keyboard-trapped/Escape-closable Success Dialog.

## 2. Three-Layer Token System (`tokens.css`)
- **Primitive Layer:** Raw stage plum neutrals (`--p-stage-950`..`--p-stage-700`), ticket paper (`--p-paper`), rose (`--p-rose`), gold (`--p-gold`), emerald (`--p-emerald`), chalk text (`--p-chalk`).
- **Semantic Layer:** `--bg-canvas`, `--bg-surface`, `--bg-surface-elevated`, `--text-primary` (>14:1 contrast), `--text-secondary` (>10:1 contrast), `--text-muted` (>6.5:1 contrast), `--border-subtle`, `--border-strong`, `--accent-paper`, `--accent-stage`, `--accent-free`, `--focus-ring`.
- **Component Layer:** Differentiated radii (`--radius-poster: 14px`, `--radius-panel: 16px`, `--radius-card: 12px`, `--radius-control: 10px`), motion timings (`--motion-fast: 160ms`, `--motion-base: 280ms`), and focus ring geometry (`2px solid #fff1bb` with `2px` offset).

## 3. Typography System
- **Display & Headings:** `Fraunces` (embedded base64 TTF) — expressive retro-editorial serif, `text-wrap: balance`.
- **Body, Navigation & Form Controls:** `Be Vietnam Pro` (Google Fonts, `display=swap`) — engineered for crisp Vietnamese diacritics, `16px` base body, `line-height: 1.65`, `max-w-[68ch]`.
- **Technical Data & Counters:** `Space Mono` (`font-variant-numeric: tabular-nums`) — countdown digits, timeline dates, round numbers, step progress, and `RESOL-XXX` registration codes.

## 4. Accessibility & Quality Floor (WCAG 2.2 AA)
- Visible `Skip to main content` link for keyboard users.
- Consistent `:focus-visible` high-contrast paper focus rings on every interactive control.
- Minimum `44×44px` touch targets on mobile buttons/inputs; `touch-action: manipulation`.
- `aria-hidden="true"` on decorative icons; `aria-expanded` on mobile drawer toggle; `aria-pressed` on filter chips and marquee pause toggle; `role="dialog" aria-modal="true"` on success modal; `aria-live="polite"` on toast notifications.
- Full `@media (prefers-reduced-motion: reduce)` support.
