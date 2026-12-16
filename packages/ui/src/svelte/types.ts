import type { HTMLAnchorAttributes, HTMLButtonAttributes } from 'svelte/elements';

export type ButtonProps = HTMLButtonAttributes & {
  variant?: 'primary' | 'secondary' | 'ghost';
  loading?: boolean;
};

export type FieldProps = {
  label: string;
  name?: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  error?: string;
  options?: readonly { value: string; label: string }[];
  disabled?: boolean;
  required?: boolean;
  oninput?: (value: string) => void;
};

export type TabProps = HTMLAnchorAttributes & { href: string; active?: boolean };
export type AvatarProps = { initials: string; name: string };
export type StatusBadgeProps = { status: 'live' | 'building' | 'failed' };
