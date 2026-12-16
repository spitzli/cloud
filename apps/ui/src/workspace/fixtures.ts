import type { ProjectSummary, SidebarItemProps } from '@spitzli/ui';

export const projects: ProjectSummary[] = [
	{
		name: 'Shop',
		address: 'shop.spitzli.app',
		href: '#shop',
		apps: 2,
		databases: 1,
		status: 'idle',
		lastBuild: 'Built 2h ago'
	},
	{ name: 'Billing API', href: '#billing', apps: 1, databases: 1, status: 'building' },
	{
		name: 'Docs',
		address: 'docs.spitzli.app',
		href: '#docs',
		apps: 1,
		databases: 0,
		status: 'idle',
		lastBuild: 'Deployed from image'
	},
	{
		name: 'Marketing',
		address: 'marketing.spitzli.app',
		href: '#marketing',
		apps: 1,
		databases: 0,
		status: 'failed'
	},
	{
		name: 'Blog',
		address: 'blog.spitzli.app',
		href: '#blog',
		apps: 1,
		databases: 0,
		status: 'idle',
		lastBuild: 'Built 3 days ago'
	},
	{
		name: 'Status',
		address: 'status.spitzli.app',
		href: '#status',
		apps: 1,
		databases: 1,
		status: 'idle',
		lastBuild: 'Built 6 days ago'
	}
];
export const links: SidebarItemProps[] = [
	{ label: 'Overview', icon: 'overview', href: '#overview' },
	{ label: 'Projects', icon: 'projects', href: '#projects' },
	{ label: 'Domains', icon: 'domains', href: '#domains' },
	{ label: 'Integrations', icon: 'integrations', href: '#integrations' },
	{ label: 'Members', icon: 'members', href: '#members' },
	{ label: 'Usage', icon: 'usage', href: '#usage' },
	{ label: 'Settings', icon: 'settings', href: '#settings' }
];
export const workspaces = [
	{ name: 'Acme Studio', role: 'Owner' },
	{ name: 'Blog Collective', role: 'Member' },
	{ name: 'Taylor’s sandbox', role: 'Owner' }
];
