export type Link = { href: string; label: string };
export type NavItem = [href: string, glyph: string, label: string];
export type NavGroup = {
  key: 'account.organization' | 'account.plugins' | 'operator.operations' | 'operator.plugins' | 'operator.iam';
  label: string;
  glyph: string;
  children: NavItem[];
};
export type Navigation = (NavItem | NavGroup)[];

// A controller creates this model only after authorization. Do not copy
// cookies, tokens, arbitrary request fields or provider records into it.
export type PageModel = {
  title: string;
  path: string;
  home: string;
  branded: boolean;
  operator: boolean;
  error: boolean;
  links: Navigation;
  // Both fragments are trusted output from existing server views.
  content: string;
  wordmark: string;
  options: {
    parent?: Link;
    logout?: true | { csrf: string };
    refresh?: number;
    primary?: true;
    action?: Link;
  };
  copy: {
    skip: string;
    headline: string;
    subline: string;
    navigation: string;
    menu: string;
    signOut: string;
    area: string;
  };
};
