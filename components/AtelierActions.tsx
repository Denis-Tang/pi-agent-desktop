// 16×16 action glyphs. The host supplies the SVG; each mark uses only currentColor.
const line = (d: string) => <path d={d} />;
const chevron = line("m6 3.5 4.5 4.5L6 12.5");
const arrow = line("M2.5 8h10.5M9 4l4 4-4 4");
const undo = line("M5.5 3.5 2.5 6.5l3 3M3 6.5h6a4.5 4.5 0 0 1 4.5 4.5v1.5");
const lens = <><circle cx="7" cy="7" r="4.5" /><path d="m10.25 10.25 3.25 3.25" /></>;
const star = "M8 2 9.8 5.7l4.1.6-3 2.9.7 4.1L8 11.4l-3.6 1.9.7-4.1-3-2.9 4.1-.6Z";

// Strokes live on the marks, not the host SVG, and remain round at small sizes.
const rounded = (children: React.ReactNode) => (
  <g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{children}</g>
);
const solid = (d: string) => <path d={d} fill="currentColor" stroke="none" />;

export const actionMarks = {
  plus: rounded(line("M8 3v10M3 8h10")),
  minus: rounded(line("M3 8h10")),
  close: rounded(line("M4 4l8 8M12 4l-8 8")),
  more: <g fill="currentColor" stroke="none"><circle cx="3" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="13" cy="8" r="1" /></g>,
  check: rounded(line("m2.5 8 3.5 3.5 7.5-7.5")),
  left: rounded(<g transform="rotate(180 8 8)">{chevron}</g>),
  right: rounded(chevron),
  up: rounded(<g transform="rotate(-90 8 8)">{chevron}</g>),
  down: rounded(<g transform="rotate(90 8 8)">{chevron}</g>),
  back: rounded(<g transform="rotate(180 8 8)">{arrow}</g>),
  forward: rounded(arrow),
  send: rounded(line("M8 13V3M4.5 6.5 8 3l3.5 3.5")),
  stop: <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" stroke="none" />,
  search: rounded(lens),
  copy: rounded(<><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" /><path d="M10.5 5V3.5A1 1 0 0 0 9.5 2.5h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1H5" /></>),
  edit: rounded(<><path d="m3 10.5 7.5-7.5a1.77 1.77 0 0 1 2.5 2.5L5.5 13 2.5 13.5Z" /><path d="m9.5 4 2.5 2.5" /></>),
  trash: rounded(<><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 8a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1l.5-8M7 7v3.5M9 7v3.5" /></>),
  download: rounded(line("M8 2.5v7M5 6.5l3 3 3-3M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2")),
  upload: rounded(line("M8 10V2.5M5 5.5l3-3 3 3M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2")),
  external: rounded(line("M8.5 3H13v4.5M13 3 7 9M6.5 4H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9.5")),
  refresh: rounded(line("M13 6A5.25 5.25 0 1 0 13 10M13 2.5V6H9.5")),
  expand: rounded(line("M6 2.5H2.5V6M10 2.5h3.5V6M2.5 10v3.5H6M13.5 10v3.5H10")),
  collapse: rounded(line("M2.5 5.5h3v-3M13.5 5.5h-3v-3M2.5 10.5h3v3M13.5 10.5h-3v3")),
  undo: rounded(undo),
  redo: rounded(<g transform="translate(16 0) scale(-1 1)">{undo}</g>),
  link: rounded(line("M6.5 10.5 5.5 11.5a2.5 2.5 0 0 1-3.5-3.5l2.5-2.5A2.5 2.5 0 0 1 8 5.5M9.5 5.5l1-1A2.5 2.5 0 0 1 14 8l-2.5 2.5A2.5 2.5 0 0 1 8 10.5M5.75 10.25l4.5-4.5")),
  warning: rounded(<><path d="M7.1 3.1a1 1 0 0 1 1.8 0l5 8.8a1 1 0 0 1-.9 1.5H3a1 1 0 0 1-.9-1.5Z" /><path d="M8 6v2.5M8 11h.01" /></>),
  error: rounded(<><circle cx="8" cy="8" r="6" /><path d="M8 4.5v4M8 11.5h.01" /></>),
  info: rounded(<><circle cx="8" cy="8" r="6" /><path d="M8 7v4M8 4.5h.01" /></>),
  eye: rounded(<><path d="M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Z" /><circle cx="8" cy="8" r="1.75" /></>),
  eyeOff: rounded(<><path d="M3 3l10 10M6.2 4.3A6.7 6.7 0 0 1 8 4c3.8 0 6 4 6 4a9.5 9.5 0 0 1-1.7 2.1M10 11.7A6.7 6.7 0 0 1 8 12C4.2 12 2 8 2 8a9.5 9.5 0 0 1 1.8-2.2" /></>),
  star: rounded(line(star)),
  starFilled: solid(star),
  list: rounded(line("M6 4h7M6 8h7M6 12h7M3 4h.01M3 8h.01M3 12h.01")),
  wrap: rounded(line("M2.5 3.5h11M2.5 7h8a2.25 2.25 0 0 1 0 4.5H7M9 9.5l-2 2 2 2")),
  reply: rounded(line("M6 3 2.5 6.5 6 10M3 6.5h5.5a5 5 0 0 1 5 5v1")),
  logout: rounded(line("M7 2.5H4a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M6.5 8h7M10.5 5l3 3-3 3")),
  repeat: rounded(line("M12 5H4a2 2 0 0 0-2 2M10 3l2 2-2 2M4 11h8a2 2 0 0 0 2-2M6 9l-2 2 2 2")),
  document: rounded(<><path d="M4 2.5h5l3 3v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" /><path d="M9 2.5v3h3M5.5 8h4.5M5.5 10.5h4.5" /></>),
  code: rounded(line("M5 4.5 2 8l3 3.5M11 4.5 14 8l-3 3.5M9 3 7 13")),
  diagram: rounded(<><rect x="6" y="2" width="4" height="3.5" rx=".7" /><rect x="1.5" y="10.5" width="4" height="3.5" rx=".7" /><rect x="10.5" y="10.5" width="4" height="3.5" rx=".7" /><path d="M8 5.5V8M3.5 10.5V8h9v2.5" /></>),
  browser: rounded(<><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><path d="M2 6h12M4.5 4.25h.01M7 4.25h.01" /></>),
  picture: rounded(<><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><path d="m3 11 3-3 2.5 2.5 1.5-1.5 3 3M10.5 5.5h.01" /></>),
  split: rounded(<><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><path d="M8 2.5v11" /></>),
  play: solid("M5 3.5a1 1 0 0 1 1.5-.86l6 4.5a1 1 0 0 1 0 1.72l-6 4.5A1 1 0 0 1 5 12.5Z"),
  zoom: rounded(<>{lens}<path d="M7 5v4M5 7h4" /></>),
  reset: rounded(<><path d="M3 6A5.25 5.25 0 1 1 3 10M3 2.5V6h3.5" /><path d="M8 5.5v3l2 1" /></>),
  diff: rounded(line("M8 2.5v11M2 8h3.5M10.5 8H14M12.25 6.25v3.5")),
  lock: rounded(<><rect x="3" y="7" width="10" height="6.5" rx="1.5" /><path d="M5 7V5a3 3 0 0 1 6 0v2M8 9.5v1.5" /></>),
  goal: <><g fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="5.75" /><circle cx="8" cy="8" r="2.75" /></g><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" /></>,
};
