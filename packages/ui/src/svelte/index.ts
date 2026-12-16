import type { Component } from 'svelte';
import type { HTMLButtonAttributes } from 'svelte/elements';
import PluginButtonComponent from './PluginButton.svelte';
import ButtonComponent from './Button.svelte';
import FieldComponent from './Field.svelte';
import TabComponent from './Tab.svelte';
import StatusBadgeComponent from './StatusBadge.svelte';
import AvatarComponent from './Avatar.svelte';
import type { ButtonProps, FieldProps, TabProps, StatusBadgeProps, AvatarProps } from './types';

export type * from './types';
export const PluginButton: Component<HTMLButtonAttributes> = PluginButtonComponent;
export const Button: Component<ButtonProps> = ButtonComponent;
export const Field: Component<FieldProps, {}, 'value'> = FieldComponent;
export const Tab: Component<TabProps> = TabComponent;
export const StatusBadge: Component<StatusBadgeProps> = StatusBadgeComponent;
export const Avatar: Component<AvatarProps> = AvatarComponent;
