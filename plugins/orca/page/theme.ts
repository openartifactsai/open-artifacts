/**
 * The library page's tokens (`--oa-page-*`) in Orca's colours (`--orca-*`, which Orca keeps current): its surfaces, text,
 * lines and font. The accent and the states keep the library's own colours, as Orca's own accent is a grey.
 */
import { PAGE_TOKENS } from '../../../packages/shell/src/home/library/tokens.ts';

const mixed = (token: string, percent: number, into = '--orca-background') => `color-mix(in srgb,var(${token}) ${percent}%,var(${into}))`;

/** The tokens that take an Orca colour. */
export const ORCA_TOKENS: Readonly<Record<string, string>> = Object.freeze({
  '--oa-page-text-primary': 'var(--orca-foreground)',
  '--oa-page-text-secondary': mixed('--orca-foreground', 78),
  '--oa-page-text-tertiary': 'var(--orca-muted-foreground)',
  '--oa-page-text-caption': mixed('--orca-muted-foreground', 82),
  '--oa-page-bg': 'var(--orca-background)',
  '--oa-page-hover-bg': 'var(--orca-muted)',
  '--oa-page-skeleton-bg': 'var(--orca-muted)',
  '--oa-page-danger': 'var(--orca-destructive)',
  '--oa-page-border': 'var(--orca-border)',
  '--oa-page-border-strong': mixed('--orca-foreground', 22),
  '--oa-page-border-floating': mixed('--orca-foreground', 16, '--orca-popover'),
});

const declare = (which: 0 | 1) =>
  Object.entries(PAGE_TOKENS)
    .map(([name, values]) => `${name}:${ORCA_TOKENS[name] ?? values[which]}`)
    .join(';');

export const ORCA_CSS = `
:root{color-scheme:light;${declare(0)}}
:root[data-theme=dark]{color-scheme:dark;${declare(1)}}
html,body,#root{height:100%;margin:0}
body{background:var(--oa-page-bg);color:var(--oa-page-text-primary);font-family:var(--orca-font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif),"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
.oa-orca-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;height:100%;padding:0 32px;text-align:center;box-sizing:border-box}
.oa-orca-state h1{margin:0;font-size:16px;font-weight:600}
.oa-orca-state p{margin:0;max-width:520px;color:var(--oa-page-text-tertiary);font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.oa-orca-state .oa-btn{margin-top:6px}
.oa-orca-spin{width:22px;height:22px;border-radius:50%;border:2px solid var(--oa-page-border-strong);border-top-color:var(--oa-page-accent);animation:oa-orca-spin .8s linear infinite}
@keyframes oa-orca-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.oa-orca-spin{animation-duration:3s}}
`;
