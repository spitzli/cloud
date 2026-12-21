export type Link = { href: string; label: string };
export type Navigation = [href: string, glyph: string, label: string];

// A controller creates this model only after authorization. Do not copy
// cookies, tokens, arbitrary request fields or provider records into it.
export type PageModel = {
  title: string;
  path: string;
  home: string;
  branded: boolean;
  operator: boolean;
  error: boolean;
  links: Navigation[];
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
    signOut: string;
    area: string;
  };
};
