// The caller supplies the 16 × 16 SVG; each mark supplies its own monochrome ink.
export const navigationMarks = {
  settings: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M6.9 1h2.2l.3 1.6c.5.1.9.3 1.3.5l1.4-.9 1.6 1.6-.9 1.4c.2.4.4.8.5 1.3l1.7.4v2.2l-1.7.3c-.1.5-.3.9-.5 1.3l.9 1.4-1.6 1.6-1.4-.9c-.4.2-.8.4-1.3.5L9.1 15H6.9l-.3-1.7c-.5-.1-.9-.3-1.3-.5l-1.4.9-1.6-1.6.9-1.4c-.2-.4-.4-.8-.5-1.3L1 9.1V6.9l1.7-.4c.1-.5.3-.9.5-1.3l-.9-1.4 1.6-1.6 1.4.9c.4-.2.8-.4 1.3-.5ZM8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z" />
  </g>,
  sidebar: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm3 1.5v9H13a.5.5 0 0 0 .5-.5V4a.5.5 0 0 0-.5-.5Z" />
  </g>,
  panelRight: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5H3a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h7Z" />
  </g>,
  shield: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M8 1 2 3v4.3c0 3.5 2.1 6.1 6 7.7 3.9-1.6 6-4.2 6-7.7V3Zm-.8 3v2.7H4.5v1.6h2.7V11h1.6V8.3h2.7V6.7H8.8V4Z" />
  </g>,
  agent: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M4.5 2h7A3.5 3.5 0 0 1 15 5.5v4A2.5 2.5 0 0 1 12.5 12H12v1.1a1.6 1.6 0 0 1-3.2 0V12H7.2v1.1a1.6 1.6 0 0 1-3.2 0V12h-.5A2.5 2.5 0 0 1 1 9.5v-4A3.5 3.5 0 0 1 4.5 2ZM5.4 5A1.2 1.2 0 0 0 4.2 6.2v1.6a1.2 1.2 0 0 0 2.4 0V6.2A1.2 1.2 0 0 0 5.4 5Zm5.2 0a1.2 1.2 0 0 0-1.2 1.2v1.6a1.2 1.2 0 0 0 2.4 0V6.2A1.2 1.2 0 0 0 10.6 5Z" />
  </g>,
  cloudAgent: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M8 1.25c4 0 6.75 2.95 6.75 7.15v4.25c0 1.28-1.38 1.99-2.44 1.28l-1.72-1.13-1.7 1.22a1.53 1.53 0 0 1-1.78 0l-1.7-1.22-1.72 1.13c-1.06.71-2.44 0-2.44-1.28V8.4C1.25 4.2 4 1.25 8 1.25ZM5.6 5.6a1.2 1.2 0 0 0-1.2 1.2v1.9a1.2 1.2 0 0 0 2.4 0V6.8a1.2 1.2 0 0 0-1.2-1.2Zm4.8 0a1.2 1.2 0 0 0-1.2 1.2v1.9a1.2 1.2 0 0 0 2.4 0V6.8a1.2 1.2 0 0 0-1.2-1.2Z" />
  </g>,
  tools: <g fill="currentColor" stroke="none">
    <path d="M10.4 1.2a3.8 3.8 0 0 0-3.8 5L1.5 11.3a2.1 2.1 0 0 0 3 3l5.1-5.1a3.8 3.8 0 0 0 5-4.8l-2.3 2.3-2-2 2.3-2.3a3.8 3.8 0 0 0-2.2-1.2Z" />
    <path d="m2 1 3.2 1.1 1 2-1.1 1.1-2-1L2 1Zm3.5 4.7 1.1-1.1 7.7 7.7a.8.8 0 0 1-1.1 1.1Z" />
  </g>,
  stats: <g fill="currentColor" stroke="none">
    <rect x="1" y="12.5" width="14" height="1.5" rx=".75" />
    <rect x="2" y="8" width="2.5" height="3.5" rx=".8" /><rect x="6.75" y="5" width="2.5" height="6.5" rx=".8" /><rect x="11.5" y="2" width="2.5" height="9.5" rx=".8" />
  </g>,
  globe: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1ZM2.6 7.25h2A11.6 11.6 0 0 1 5.8 3a5.5 5.5 0 0 0-3.2 4.25Zm0 1.5h2A11.6 11.6 0 0 0 5.8 13a5.5 5.5 0 0 1-3.2-4.25Zm3.5 0C6.3 11.6 7.2 13.5 8 13.5s1.7-1.9 1.9-4.75Zm3.8-1.5C9.7 4.4 8.8 2.5 8 2.5S6.3 4.4 6.1 7.25Zm.3-4.25a11.6 11.6 0 0 1 1.2 4.25h2A5.5 5.5 0 0 0 10.2 3Zm1.2 5.75a11.6 11.6 0 0 1-1.2 4.25 5.5 5.5 0 0 0 3.2-4.25Z" />
  </g>,
  git: <g fill="currentColor" stroke="none">
    <path d="M3.2 4h1.6v4.7c.8-.6 1.8-.9 3.1-.9 2 0 3.3-.8 3.3-3h1.6c0 3.1-1.9 4.6-4.9 4.6-2.1 0-3.1.8-3.1 2.6H3.2Z" />
    <circle cx="4" cy="3.3" r="2.3" /><circle cx="12" cy="3.3" r="2.3" /><circle cx="4" cy="12.7" r="2.3" />
  </g>,
  terminal: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm1.4 3L3.3 6.1 5.2 8l-1.9 1.9L4.4 11l3-3ZM8 9.5V11h4V9.5Z" />
  </g>,
  sliders: <g fill="currentColor" stroke="none">
    <path d="M3 1a.8.8 0 0 1 .8.8v2.1a2.2 2.2 0 0 1 0 4.2v6.1a.8.8 0 0 1-1.6 0V8.1a2.2 2.2 0 0 1 0-4.2V1.8A.8.8 0 0 1 3 1Zm5 0a.8.8 0 0 1 .8.8v6.1a2.2 2.2 0 0 1 0 4.2v2.1a.8.8 0 0 1-1.6 0v-2.1a2.2 2.2 0 0 1 0-4.2V1.8A.8.8 0 0 1 8 1Zm5 0a.8.8 0 0 1 .8.8v3.1a2.2 2.2 0 0 1 0 4.2v5.1a.8.8 0 0 1-1.6 0V9.1a2.2 2.2 0 0 1 0-4.2V1.8A.8.8 0 0 1 13 1Z" />
  </g>,
  chat: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3.5 2h9A2.5 2.5 0 0 1 15 4.5v5a2.5 2.5 0 0 1-2.5 2.5H7l-3.7 2.5V12A2.5 2.5 0 0 1 1 9.5v-5A2.5 2.5 0 0 1 3.5 2ZM4 5v1.5h8V5Zm0 3v1.5h5.5V8Z" />
  </g>,
  pencil: <g fill="currentColor" stroke="none">
    <path d="m1 15 1-4 7.9-7.9 3 3L5 14ZM11 2l.4-.4a2.1 2.1 0 0 1 3 3L14 5Z" />
  </g>,
  layers: <g fill="currentColor" stroke="none">
    <path d="M8 1 1 4.5 8 8l7-3.5Zm-6.4 6L8 10.2 14.4 7l.6 1.3L8 11.8 1 8.3Zm0 3.2L8 13.4l6.4-3.2.6 1.3L8 15l-7-3.5Z" />
  </g>,
  mcp: <g fill="currentColor" stroke="none">
    <path d="M10.9 1.5a3.6 3.6 0 0 1 2.5 6.1L8 13a3 3 0 0 1-4.2-4.2l4.8-4.9a1.8 1.8 0 0 1 2.6 2.6L6.6 11l-1.1-1.1L10 5.4a.25.25 0 0 0-.4-.4L4.9 9.9a1.4 1.4 0 0 0 2 2l5.4-5.4a2 2 0 0 0-2.8-2.8L4.2 9 3.1 7.9l5.3-5.3a3.5 3.5 0 0 1 2.5-1.1Z" />
  </g>,
  plugin: <g fill="currentColor" stroke="none">
    <path d="M6 3a2 2 0 1 1 4 0v1h3.5a1 1 0 0 1 1 1v2.1a2 2 0 1 0 0 3.8V13a1 1 0 0 1-1 1H10v-1a2 2 0 1 0-4 0v1H2.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H6Z" />
  </g>,
  sun: <g fill="currentColor" stroke="none">
    <circle cx="8" cy="8" r="3.6" /><path d="M7.2 1h1.6v2H7.2Zm0 12h1.6v2H7.2ZM1 7.2h2v1.6H1Zm12 0h2v1.6h-2ZM2.5 3.6l1.1-1.1L5 3.9 3.9 5Zm8.5 8.5 1.1-1.1 1.4 1.4-1.1 1.1Zm0-8.2 1.4-1.4 1.1 1.1L12.1 5ZM2.5 12.4 3.9 11 5 12.1l-1.4 1.4Z" />
  </g>,
  moon: <g fill="currentColor" stroke="none">
    <path d="M8.8 1.2a6.8 6.8 0 1 0 6 9.7A5.8 5.8 0 0 1 8.8 1.2Z" />
  </g>,
  thinking: <g fill="currentColor" stroke="none">
    <rect x="1.5" y="9" width="3" height="5" rx="1.5" />
    <rect x="6.5" y="5.5" width="3" height="8.5" rx="1.5" />
    <rect x="11.5" y="2" width="3" height="12" rx="1.5" />
  </g>,
  clock: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Zm-.8 3v4.5l3.2 1.9.8-1.3-2.4-1.4V4Z" />
  </g>,
  automation: <g fill="currentColor" stroke="none">
    <path d="M8 1a7 7 0 0 1 5.3 2.4V1.8h1.5v4.3h-4.3V4.6h1.9A5.4 5.4 0 0 0 2.7 7H1.1A7 7 0 0 1 8 1Zm5.3 8h1.6A7 7 0 0 1 2.7 12.6v1.6H1.2V9.9h4.3v1.5H3.6A5.4 5.4 0 0 0 13.3 9Z" /><path d="m8 5 2.5 3L8 11 5.5 8Z" />
  </g>,
  bolt: <g fill="currentColor" stroke="none">
    <path d="M8.4 1 2 9h4.4L5.7 15 14 6.5H9.5L11 1Z" />
  </g>,
  user: <g fill="currentColor" stroke="none">
    <circle cx="8" cy="4.5" r="3.2" /><path d="M2 13a6 6 0 0 1 12 0v.6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" />
  </g>,
  history: <g fill="currentColor" stroke="none">
    <path d="M8 1a7 7 0 1 1-6.4 9.8l1.5-.6A5.4 5.4 0 1 0 4 4.3l1.8 1.8H1V1.3l1.9 1.9A7 7 0 0 1 8 1Zm-.8 3h1.6v3.7l2.4 1.4-.8 1.3-3.2-1.9Z" />
  </g>,
  archive: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M2 1.5h12a1 1 0 0 1 1 1V5a1 1 0 0 1-1 1v6.5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a1 1 0 0 1-1-1V2.5a1 1 0 0 1 1-1ZM5.5 8v1.5h5V8Z" />
  </g>,
  pin: <g fill="currentColor" stroke="none">
    <path d="M4 1.5h8v1.6l-1.2.5v3.2l1.9 1.9v1.5H8.8v3.3L8 15l-.8-1.5v-3.3H3.3V8.7l1.9-1.9V3.6L4 3.1Z" />
  </g>,
  store: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 1.5h10l2 3.7V7a2 2 0 0 1-1 1.7v4.8H2V8.7A2 2 0 0 1 1 7V5.2ZM5.5 13.5h5v-2a2.5 2.5 0 0 0-5 0Z" />
  </g>,
  calendar: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M4 1h1.5v1.5h5V1H12v1.5h1A2 2 0 0 1 15 4.5V13a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2h1ZM2.5 6.5V13a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5V6.5Zm1.5 1h2v2H4Zm3 0h2v2H7Zm3 0h2v2h-2Zm-6 3h2v2H4Zm3 0h2v2H7Z" />
  </g>,
  filter: <g fill="currentColor" stroke="none">
    <path d="M2 2h12a1 1 0 0 1 .7 1.7L10 8.4v4.1L6 15V8.4L1.3 3.7A1 1 0 0 1 2 2Z" />
  </g>,
  layout: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm-.5 4v6a.5.5 0 0 0 .5.5h4V6Zm6 0v6.5H13a.5.5 0 0 0 .5-.5V6Z" />
  </g>,
  bell: <g fill="currentColor" stroke="none">
    <path d="M8 1a1 1 0 0 1 1 1v.6a4.5 4.5 0 0 1 3.5 4.4v2.5l1.7 1.8a.7.7 0 0 1-.5 1.2H2.3a.7.7 0 0 1-.5-1.2l1.7-1.8V7A4.5 4.5 0 0 1 7 2.6V2a1 1 0 0 1 1-1Zm-2 12.2h4a2 2 0 0 1-4 0Z" />
  </g>,
};
