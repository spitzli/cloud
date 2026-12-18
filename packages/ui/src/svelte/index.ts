import type { Component } from 'svelte';
import type { HTMLButtonAttributes } from 'svelte/elements';
import PluginButtonComponent from './PluginButton.svelte';
import ButtonComponent from './Button.svelte';
import FieldComponent from './Field.svelte';
import TabComponent from './Tab.svelte';
import StatusBadgeComponent from './StatusBadge.svelte';
import AvatarComponent from './Avatar.svelte';
import type { ButtonProps, FieldProps, TabProps, StatusBadgeProps, AvatarProps } from './types.js';

import IconComponent from './Icon.svelte';
import SidebarItemComponent from './SidebarItem.svelte';
import UsageMeterComponent from './UsageMeter.svelte';
import AlertRowComponent from './AlertRow.svelte';
import ProjectRowComponent from './ProjectRow.svelte';
import ProjectListComponent from './ProjectList.svelte';
import type {
  IconProps,
  SidebarItemProps,
  UsageMeterProps,
  AlertRowProps,
  ProjectRowProps,
  ProjectListProps,
} from './types.js';
export { consoleIcons } from './types.js';
export type * from './types.js';
export const PluginButton: Component<HTMLButtonAttributes> = PluginButtonComponent;
export const Button: Component<ButtonProps> = ButtonComponent;
export const Field: Component<FieldProps, Record<string, unknown>, 'value'> = FieldComponent;
export const Tab: Component<TabProps> = TabComponent;
export const StatusBadge: Component<StatusBadgeProps> = StatusBadgeComponent;
export const Avatar: Component<AvatarProps> = AvatarComponent;
export const Icon: Component<IconProps> = IconComponent;
export const SidebarItem: Component<SidebarItemProps> = SidebarItemComponent;
export const UsageMeter: Component<UsageMeterProps> = UsageMeterComponent;
export const AlertRow: Component<AlertRowProps> = AlertRowComponent;
export const ProjectRow: Component<ProjectRowProps> = ProjectRowComponent;
export const ProjectList: Component<ProjectListProps, Record<string, unknown>, 'query'> = ProjectListComponent;

import FormDialogComponent from './FormDialog.svelte';
import type { FormDialogProps } from './types.js';
export const FormDialog: Component<FormDialogProps> = FormDialogComponent;
