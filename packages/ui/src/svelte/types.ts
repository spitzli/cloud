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

export const consoleIcons = [
  'app',
  'check',
  'chevron-row',
  'command',
  'create',
  'danger-dot',
  'database',
  'docs',
  'domains',
  'external',
  'flag',
  'github',
  'integrations',
  'logout',
  'mark',
  'members',
  'overview',
  'plus',
  'preferences',
  'profile',
  'projects',
  'search-small',
  'search',
  'security',
  'settings',
  'sort',
  'switch',
  'usage',
  'warning-dot',
  'workspaces',
] as const;

export type IconProps = { name: (typeof consoleIcons)[number] };
export type SidebarItemProps = Pick<HTMLAnchorAttributes, 'onclick'> & {
  href: string;
  icon: IconProps['name'];
  label: string;
  active?: boolean;
};
export type UsageMeterProps = {
  label: string;
  value: number;
  limit: number;
  unit?: string;
  tone?: 'normal' | 'warning' | 'danger';
};
export type AlertRowProps = Pick<HTMLAnchorAttributes, 'onclick'> & {
  href: string;
  title: string;
  detail: string;
  tone: 'warning' | 'danger';
};
export type ProjectSummary = {
  name: string;
  href: string;
  address?: string;
  apps: number;
  databases: number;
} & ({ status: 'failed' | 'building' } | { status: 'idle'; lastBuild: string });
export type ProjectRowProps = Pick<HTMLAnchorAttributes, 'onclick'> & { project: ProjectSummary };
export type ProjectListProps = {
  /** Supply projects with the most recently built first. */
  projects: readonly ProjectSummary[];
  searchable?: boolean;
  query?: string;
  loading?: boolean;
  onselect?: (project: ProjectSummary) => void;
  oncreate?: () => void;
  onguide?: () => void;
};

export type FormDialogProps = {
  title: string;
  mode?: 'drawer' | 'confirm';
  cancelLabel?: string;
  closeLabel?: string;
  children?: import('svelte').Snippet;
};
