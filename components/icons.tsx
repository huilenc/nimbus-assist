import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

const base = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export function ShieldCheckIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 1.75 13 3.75v4c0 3.1-2.1 5.65-5 6.5-2.9-.85-5-3.4-5-6.5v-4l5-2Z" />
      <path d="m5.75 8.1 1.5 1.5 3.1-3.2" />
    </svg>
  );
}

export function CardIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.75" />
      <path d="M1.75 6.5h12.5" />
      <path d="M4.5 9.75h2.5" />
    </svg>
  );
}

export function BankIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M2 6h12L8 2.25 2 6Z" />
      <path d="M3.5 6v5.75M6.5 6v5.75M9.5 6v5.75M12.5 6v5.75" />
      <path d="M2 13.25h12" />
    </svg>
  );
}

export function SendIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 12.75V3.25" />
      <path d="M4.25 7 8 3.25 11.75 7" />
    </svg>
  );
}

export function StopSquareIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.25" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 2.25 9.35 6.1 13.25 7.5 9.35 8.9 8 12.75 6.65 8.9 2.75 7.5 6.65 6.1 8 2.25Z" />
    </svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M13 8a5 5 0 1 1-1.35-3.42" />
      <path d="M13 2.75v2.75h-2.75" />
    </svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.75v1.25M8 13v1.25M1.75 8H3M13 8h1.25M3.6 3.6l.9.9M11.5 11.5l.9.9M12.4 3.6l-.9.9M4.5 11.5l-.9.9" />
    </svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M12.75 9.8A5.25 5.25 0 0 1 6.2 3.25a5.5 5.5 0 1 0 6.55 6.55Z" />
    </svg>
  );
}

export function SlackHashIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M6.25 2.5 4.75 13.5M11.25 2.5l-1.5 11M2.75 6h10.5M2.25 10h10.5" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="m4.25 6.25 3.75 3.75 3.75-3.75" />
    </svg>
  );
}

export function CheckCircleIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="m5.6 8.1 1.55 1.55 3.25-3.3" />
    </svg>
  );
}

export function AlertTriangleIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M7.15 2.75a1 1 0 0 1 1.7 0l5 8.75a1 1 0 0 1-.86 1.5H3a1 1 0 0 1-.86-1.5l5-8.75Z" />
      <path d="M8 6.25v2.75" />
      <circle cx="8" cy="11" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

/** Nimbus brand mark: two overlapping rounded capsules (cloud + layered cards). */
export function NimbusMark(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect x="2.5" y="10.5" width="14.5" height="9" rx="4.5" fill="currentColor" fillOpacity="0.28" />
      <rect x="7" y="4.5" width="14.5" height="9" rx="4.5" fill="currentColor" />
    </svg>
  );
}
